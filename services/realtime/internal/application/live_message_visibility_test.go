package application

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

type liveVisibilityDelivery struct {
	lookup           func(context.Context, uuid.UUID, []uuid.UUID) ([]uuid.UUID, error)
	markedDeviceIDs  []uuid.UUID
	markedMessageIDs []uuid.UUID
}

func (d *liveVisibilityDelivery) MessageVisibleTo(ctx context.Context, messageID uuid.UUID, userIDs []uuid.UUID) ([]uuid.UUID, error) {
	return d.lookup(ctx, messageID, userIDs)
}

func (*liveVisibilityDelivery) AdmitPending(context.Context, uuid.UUID, uuid.UUID, func(messaging.Message) bool) (bool, error) {
	panic("no pending rows")
}
func (*liveVisibilityDelivery) PendingIDs(context.Context, uuid.UUID, messaging.PendingCursor, int) (messaging.PendingPage, error) {
	return messaging.PendingPage{Done: true}, nil
}

func (d *liveVisibilityDelivery) MarkDelivered(_ context.Context, deviceID uuid.UUID, ids []uuid.UUID) error {
	d.markedDeviceIDs = append(d.markedDeviceIDs, deviceID)
	d.markedMessageIDs = append(d.markedMessageIDs, ids...)
	return nil
}

func (d *liveVisibilityDelivery) MarkDeliveredBatch(_ context.Context, marks []messaging.DeliveryMark) error {
	for _, mark := range marks {
		d.markedDeviceIDs = append(d.markedDeviceIDs, mark.DeviceID)
		d.markedMessageIDs = append(d.markedMessageIDs, mark.MessageID)
	}
	return nil
}

func TestHubChecksCurrentVisibilityBeforeLiveDelivery(t *testing.T) {
	stayed, rejoined, remote := uuid.New(), uuid.New(), uuid.New()
	message := messaging.Message{ID: uuid.New(), RecipientIDs: []uuid.UUID{stayed, rejoined, remote}}
	lookups := 0
	delivery := &liveVisibilityDelivery{lookup: func(ctx context.Context, id uuid.UUID, candidates []uuid.UUID) ([]uuid.UUID, error) {
		lookups++
		if id != message.ID || len(candidates) != 2 || !slices.Contains(candidates, stayed) || !slices.Contains(candidates, rejoined) {
			t.Errorf("visibility lookup = message %s, candidates %v, want persisted message %s and both local recipients", id, candidates, message.ID)
		}
		if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 2*time.Second {
			t.Errorf("visibility lookup deadline = %v, want a deadline within two seconds", deadline)
		}
		return []uuid.UUID{stayed}, nil
	}}
	hub := NewHub(nil, nil, nil, delivery, nil, nil, nil)
	deviceID := uuid.New()
	eligible := &recordingClient{identity: sharedauth.Identity{UserID: stayed, DeviceID: deviceID.String()}}
	excluded := &recordingClient{identity: sharedauth.Identity{UserID: rejoined, DeviceID: uuid.NewString()}}
	for _, client := range []*recordingClient{eligible, excluded} {
		if hub.Register(t.Context(), client) == nil {
			t.Fatal("register recipient socket")
		}
	}

	hub.DeliverMessageCreated(message)
	drainLiveDeliveryMarks(t, hub, delivery)

	if len(excluded.events) != 0 {
		t.Fatalf("socket outside the current history boundary received %d events", len(excluded.events))
	}
	if len(eligible.events) != 1 || eligible.events[0].(serverEvent).Type != "message.created" {
		t.Fatalf("eligible socket events = %#v, want one message.created", eligible.events)
	}
	if eligible.events[0].(serverEvent).Payload.(messaging.Message).Revision != 1 {
		t.Fatal("creation from an older publisher must default to revision 1")
	}
	if lookups != 1 {
		t.Fatalf("visibility lookups = %d, want one", lookups)
	}
	if !slices.Equal(delivery.markedDeviceIDs, []uuid.UUID{deviceID}) || !slices.Equal(delivery.markedMessageIDs, []uuid.UUID{message.ID}) {
		t.Fatalf("marked devices %v, messages %v, want only the admitted socket's delivery", delivery.markedDeviceIDs, delivery.markedMessageIDs)
	}
}

func TestHubRetainsLiveDeliveryOnVisibilityError(t *testing.T) {
	recipientID := uuid.New()
	delivery := &liveVisibilityDelivery{lookup: func(context.Context, uuid.UUID, []uuid.UUID) ([]uuid.UUID, error) {
		return []uuid.UUID{recipientID}, errors.New("visibility unavailable")
	}}
	hub := NewHub(nil, nil, nil, delivery, nil, nil, nil)
	client := &reconnectingPresenceClient{recordingClient: recordingClient{identity: sharedauth.Identity{UserID: recipientID, DeviceID: uuid.NewString()}}}
	if hub.Register(t.Context(), client) == nil {
		t.Fatal("register recipient socket")
	}

	hub.DeliverMessageCreated(messaging.Message{ID: uuid.New(), RecipientID: recipientID})
	drainLiveDeliveryMarks(t, hub, delivery)

	if len(client.events) != 0 || client.closeRequests != 0 || len(delivery.markedMessageIDs) != 0 {
		t.Fatalf("failed lookup produced %d events, %d close requests and %d marks, want zero of each", len(client.events), client.closeRequests, len(delivery.markedMessageIDs))
	}
}

func TestHubSkipsLiveVisibilityLookupWithoutLocalRecipients(t *testing.T) {
	delivery := &liveVisibilityDelivery{lookup: func(context.Context, uuid.UUID, []uuid.UUID) ([]uuid.UUID, error) {
		t.Fatal("looked up a message with no local recipient sockets")
		return nil, nil
	}}
	hub := NewHub(nil, nil, nil, delivery, nil, nil, nil)
	client := &recordingClient{identity: sharedauth.Identity{UserID: uuid.New(), DeviceID: uuid.NewString()}}
	if hub.Register(t.Context(), client) == nil {
		t.Fatal("register unrelated socket")
	}
	hub.DeliverMessageCreated(messaging.Message{ID: uuid.New(), RecipientID: uuid.New()})
}

func TestHubRejectsLaterRevisionsOnLiveCreation(t *testing.T) {
	recipientID := uuid.New()
	delivery := &liveVisibilityDelivery{lookup: func(context.Context, uuid.UUID, []uuid.UUID) ([]uuid.UUID, error) {
		t.Error("attempted visibility lookup for a later revision on the live creation channel")
		return []uuid.UUID{recipientID}, nil
	}}
	hub := NewHub(nil, nil, nil, delivery, nil, nil, nil)
	client := &recordingClient{identity: sharedauth.Identity{UserID: recipientID, DeviceID: uuid.NewString()}}
	if hub.Register(t.Context(), client) == nil {
		t.Fatal("register recipient socket")
	}

	hub.DeliverMessageFanout(t.Context(), messaging.Message{ID: uuid.New(), RecipientID: recipientID, Revision: 2})
	drainLiveDeliveryMarks(t, hub, delivery)

	if len(client.events) != 0 || len(delivery.markedMessageIDs) != 0 {
		t.Fatalf("later revision produced %d events and %d marks, want zero", len(client.events), len(delivery.markedMessageIDs))
	}
}
