package application

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/google/uuid"

	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

type sendFunc func(context.Context, messaging.SendRequest) (messaging.Message, bool, error)

func (f sendFunc) Send(ctx context.Context, req messaging.SendRequest) (messaging.Message, bool, error) {
	return f(ctx, req)
}

type sendRates struct {
	CommandRates
}

func (sendRates) AllowMessage(context.Context, uuid.UUID) (bool, error) {
	return true, nil
}

type publishingCoordinator struct {
	EventPublishers
	publish func(messaging.Message) error
}

func (c publishingCoordinator) PublishMessage(_ context.Context, message messaging.Message) error {
	return c.publish(message)
}

func TestHubMessageSendOutcomes(t *testing.T) {
	for _, tc := range []struct {
		name       string
		created    bool
		sendErr    error
		publishErr error
		localOnly  bool
		want       []string
	}{
		{name: "duplicate", want: []string{"send", "sender:message.accepted"}},
		{name: "created", created: true, want: []string{"send", "sender:message.accepted", "publish"}},
		{name: "failed", sendErr: messaging.ErrInvalidMessage, want: []string{"send"}},
		{name: "publish failed", created: true, publishErr: errors.New("unavailable"), want: []string{"send", "sender:message.accepted", "publish", "visible", "peer:message.created"}},
		{name: "no publisher", created: true, localOnly: true, want: []string{"send", "sender:message.accepted", "visible", "peer:message.created"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var order []string
			message := messaging.Message{ID: uuid.New(), ConversationID: uuid.New(), SenderID: uuid.New(), RecipientID: uuid.New()}
			sender := sendFunc(func(ctx context.Context, req messaging.SendRequest) (messaging.Message, bool, error) {
				order = append(order, "send")
				if ctx.Err() != nil || req.SenderID != message.SenderID || req.ConversationID != message.ConversationID || req.ClientMessageID != "client-1" || req.Body != "hello" || req.ContentType != "text" {
					t.Fatal("unexpected send request")
				}
				return message, tc.created, tc.sendErr
			})
			publisher := publishingCoordinator{publish: func(got messaging.Message) error {
				order = append(order, "publish")
				if got.ID != message.ID {
					t.Fatal("published wrong message")
				}
				return tc.publishErr
			}}
			delivery := &liveVisibilityDelivery{lookup: func(_ context.Context, id uuid.UUID, users []uuid.UUID) ([]uuid.UUID, error) {
				order = append(order, "visible")
				if id != message.ID || !slices.Equal(users, []uuid.UUID{message.RecipientID}) {
					t.Fatal("unexpected visibility lookup")
				}
				return users, nil
			}}
			var hub *Hub
			if tc.localOnly {
				hub = NewHub(sender, nil, messageRateCoordinator{}, delivery, nil, nil, nil)
			} else {
				hub = NewDistributedHub(sender, nil, nil, nil, sendRates{}, publisher, delivery, nil, nil, nil, nil, nil)
			}
			client := &orderedRecordingClient{name: "sender", delivered: &order}
			client.identity = sharedauth.Identity{UserID: message.SenderID}
			peer := &orderedRecordingClient{name: "peer", delivered: &order}
			peer.identity = sharedauth.Identity{UserID: message.RecipientID, DeviceID: uuid.NewString()}
			if hub.Register(t.Context(), peer) == nil {
				t.Fatal("register peer")
			}
			err := hub.Handle(t.Context(), client, []byte(`{"version":4,"type":"message.send","request_id":"request-1","payload":{"conversation_id":"`+message.ConversationID.String()+`","client_message_id":"client-1","body":"hello","content_type":"text"}}`))
			if !slices.Equal(order, tc.want) {
				t.Fatalf("order = %v, want %v", order, tc.want)
			}
			if tc.sendErr != nil {
				var rejection *RequestError
				if !errors.As(err, &rejection) || rejection.RequestID != "request-1" || !errors.Is(err, tc.sendErr) {
					t.Fatalf("unexpected rejection: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			ack := client.events[0].(serverEvent)
			if ack.Version != ProtocolVersion || ack.RequestID != "request-1" || ack.Payload.(messaging.Message).ID != message.ID {
				t.Fatal("uncorrelated acknowledgement")
			}
		})
	}
}
