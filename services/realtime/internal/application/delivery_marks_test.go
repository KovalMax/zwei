package application

import (
	"context"
	"errors"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

type deliveryMarkWriterFunc func(context.Context, []messaging.DeliveryMark) error

func (f deliveryMarkWriterFunc) MarkDeliveredBatch(ctx context.Context, marks []messaging.DeliveryMark) error {
	return f(ctx, marks)
}

func drainLiveDeliveryMarks(t *testing.T, hub *Hub, writer DeliveryMarkWriter) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	hub.RunDeliveryMarks(ctx, writer)
}

func TestLiveFanoutDoesNotWaitForDeliveryBookkeeping(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		delivery := &liveVisibilityDelivery{lookup: func(_ context.Context, _ uuid.UUID, users []uuid.UUID) ([]uuid.UUID, error) {
			return users, nil
		}}
		hub := NewHub(nil, nil, nil, delivery, nil, nil, nil)
		first, second := &recordingClient{}, &recordingClient{}
		for _, client := range []*recordingClient{first, second} {
			client.identity = sharedauth.Identity{UserID: uuid.New(), DeviceID: uuid.NewString()}
			if hub.Register(t.Context(), client) == nil {
				t.Fatal("register recipient socket")
			}
		}
		firstMessage := messaging.Message{ID: uuid.New(), ConversationID: uuid.New(), RecipientID: first.identity.UserID}
		secondMessage := messaging.Message{ID: uuid.New(), ConversationID: uuid.New(), RecipientID: second.identity.UserID}
		release, stopped := make(chan struct{}), make(chan struct{})
		var written []messaging.DeliveryMark
		writer := deliveryMarkWriterFunc(func(ctx context.Context, marks []messaging.DeliveryMark) error {
			written = append(written, marks...)
			if len(written) == 1 {
				select {
				case <-release:
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		})
		ctx, cancel := context.WithCancel(t.Context())
		go func() {
			defer close(stopped)
			hub.RunDeliveryMarks(ctx, writer)
		}()
		defer func() {
			cancel()
			<-stopped
		}()

		hub.DeliverMessageFanout(ctx, firstMessage)
		synctest.Wait()
		if len(first.events) != 1 || len(written) != 1 {
			t.Fatalf("first conversation socket admissions = %d, mark attempts = %v", len(first.events), written)
		}
		hub.DeliverMessageFanout(ctx, secondMessage)
		synctest.Wait()
		if len(second.events) != 1 || len(written) != 1 {
			t.Fatalf("second conversation socket admissions = %d, marks while writer blocked = %v", len(second.events), written)
		}
		close(release)
		synctest.Wait()
		want := []messaging.DeliveryMark{
			{DeviceID: uuid.MustParse(first.identity.DeviceID), MessageID: firstMessage.ID},
			{DeviceID: uuid.MustParse(second.identity.DeviceID), MessageID: secondMessage.ID},
		}
		if !slices.Equal(written, want) {
			t.Fatalf("mark attempts = %v, want %v", written, want)
		}
	})
}

func TestLiveDeliveryBookkeepingBatchesAdmittedDevices(t *testing.T) {
	delivery := &liveVisibilityDelivery{lookup: func(_ context.Context, _ uuid.UUID, users []uuid.UUID) ([]uuid.UUID, error) {
		return users, nil
	}}
	hub := NewHub(nil, nil, nil, delivery, nil, nil, nil)
	userID, firstDevice, secondDevice := uuid.New(), uuid.New(), uuid.New()
	for index, deviceID := range []uuid.UUID{firstDevice, firstDevice, secondDevice, uuid.New()} {
		client := &recordingClient{
			identity:     sharedauth.Identity{UserID: userID, DeviceID: deviceID.String()},
			connectionID: uuid.NewString(),
			sendFailure:  index == 3,
		}
		if hub.Register(t.Context(), client) == nil {
			t.Fatal("register recipient socket")
		}
	}
	messageID := uuid.New()
	hub.DeliverMessageFanout(t.Context(), messaging.Message{ID: messageID, RecipientID: userID})
	var batches [][]messaging.DeliveryMark
	drainLiveDeliveryMarks(t, hub, deliveryMarkWriterFunc(func(_ context.Context, batch []messaging.DeliveryMark) error {
		batches = append(batches, slices.Clone(batch))
		return nil
	}))
	if len(batches) != 1 || len(batches[0]) != 2 ||
		!slices.Contains(batches[0], messaging.DeliveryMark{DeviceID: firstDevice, MessageID: messageID}) ||
		!slices.Contains(batches[0], messaging.DeliveryMark{DeviceID: secondDevice, MessageID: messageID}) {
		t.Fatalf("batches = %v, want one batch with both and only the admitted device/message pairs", batches)
	}
	if len(delivery.markedMessageIDs) != 0 {
		t.Fatalf("live fan-out issued per-device writes for %v", delivery.markedMessageIDs)
	}
}

func TestDeliveryMarkQueueBoundsQueuedAndInFlightMarks(t *testing.T) {
	queue := newDeliveryMarkQueue(2)
	first, second := messaging.DeliveryMark{MessageID: uuid.New()}, messaging.DeliveryMark{MessageID: uuid.New()}
	overflow := messaging.DeliveryMark{MessageID: uuid.New()}
	queue.enqueue([]messaging.DeliveryMark{first, first, second, overflow})
	batch := queue.take()
	if !slices.Equal(batch, []messaging.DeliveryMark{first, second}) {
		t.Fatalf("first batch = %v, want distinct admitted pairs", batch)
	}
	queue.enqueue([]messaging.DeliveryMark{first, overflow})
	if dropped := queue.complete(batch); dropped != 2 {
		t.Fatalf("overflow = %d, want 2", dropped)
	}
	if got := queue.take(); len(got) != 0 {
		t.Fatalf("queued during full in-flight write = %v, want empty", got)
	}
	queue.enqueue([]messaging.DeliveryMark{overflow})
	if got := queue.take(); !slices.Equal(got, []messaging.DeliveryMark{overflow}) {
		t.Fatalf("batch after capacity was released = %v, want %v", got, overflow)
	}
}

func TestDeliveryMarkWorkerCapsBatchAndDrainsOnShutdown(t *testing.T) {
	hub := NewHub(nil, nil, nil, nil, nil, nil, nil)
	deviceID := uuid.New()
	marks := make([]messaging.DeliveryMark, 1001)
	for i := range marks {
		marks[i] = messaging.DeliveryMark{DeviceID: deviceID, MessageID: uuid.New()}
	}
	hub.deliveryMarks.enqueue(marks)
	var written []messaging.DeliveryMark
	var sizes []int
	drainLiveDeliveryMarks(t, hub, deliveryMarkWriterFunc(func(ctx context.Context, batch []messaging.DeliveryMark) error {
		if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 2*time.Second || ctx.Err() != nil {
			t.Errorf("shutdown write deadline = %v, context error = %v", deadline, ctx.Err())
		}
		sizes = append(sizes, len(batch))
		written = append(written, batch...)
		return nil
	}))
	if !slices.Equal(sizes, []int{1000, 1}) || !slices.Equal(written, marks) {
		t.Fatalf("shutdown wrote %d marks in batches %v, want all %d in order and at most 1000 per batch", len(written), sizes, len(marks))
	}
}

func TestDeliveryMarkWorkerBoundsStalledWrite(t *testing.T) {
	for _, test := range []struct {
		name        string
		shutdown    bool
		wantTimeout time.Duration
	}{
		{"running", false, 5 * time.Second},
		{"draining", true, 2 * time.Second},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				hub := NewHub(nil, nil, nil, nil, nil, nil, nil)
				hub.deliveryMarks.enqueue([]messaging.DeliveryMark{{DeviceID: uuid.New(), MessageID: uuid.New()}})
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				if test.shutdown {
					cancel()
				}
				started := time.Now()
				writeExpired, stopped := make(chan struct{}), make(chan struct{})
				writer := deliveryMarkWriterFunc(func(ctx context.Context, _ []messaging.DeliveryMark) error {
					<-ctx.Done()
					if !errors.Is(ctx.Err(), context.DeadlineExceeded) || time.Since(started) != test.wantTimeout {
						t.Errorf("write ended after %s with %v, want deadline at %s", time.Since(started), ctx.Err(), test.wantTimeout)
					}
					close(writeExpired)
					return ctx.Err()
				})
				go func() {
					defer close(stopped)
					hub.RunDeliveryMarks(ctx, writer)
				}()
				<-writeExpired
				cancel()
				<-stopped
			})
		})
	}
}

func TestHubRecipientsFollowReplacementAndRemoval(t *testing.T) {
	hub := NewHub(nil, nil, nil, nil, nil, nil, nil)
	userID, otherID := uuid.New(), uuid.New()
	first := &recordingClient{identity: sharedauth.Identity{UserID: userID}, connectionID: "reused"}
	sibling := &recordingClient{identity: sharedauth.Identity{UserID: userID}, connectionID: "sibling"}
	replacement := &recordingClient{identity: sharedauth.Identity{UserID: otherID}, connectionID: "reused"}
	for _, client := range []*recordingClient{first, sibling, replacement} {
		if hub.Register(t.Context(), client) == nil {
			t.Fatal("register recipient socket")
		}
	}
	hub.Remove(t.Context(), first)
	if got := hub.recipients(userID); !slices.Equal(got, []Client{sibling}) {
		t.Fatalf("initial user's recipients = %v, want surviving sibling", got)
	}
	if got := hub.recipients(otherID); !slices.Equal(got, []Client{replacement}) {
		t.Fatalf("replacement user's recipients = %v, want replacement", got)
	}
	hub.Remove(t.Context(), sibling)
	hub.Remove(t.Context(), replacement)
	if len(hub.recipients(userID)) != 0 || len(hub.recipients(otherID)) != 0 {
		t.Fatal("removed clients remained indexed")
	}
}
