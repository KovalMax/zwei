package application

import (
	"context"
	"log/slog"
	"time"

	"github.com/KovalMax/zwei/services/shared/messaging"
)

type MessageSender interface {
	Send(context.Context, messaging.SendRequest) (messaging.Message, bool, error)
}

type LiveSender struct {
	store   MessageSender
	publish func(context.Context, messaging.Message) error
}

func NewLiveSender(store MessageSender, publish func(context.Context, messaging.Message) error) *LiveSender {
	return &LiveSender{store: store, publish: publish}
}

func (s *LiveSender) Send(ctx context.Context, req messaging.SendRequest) (messaging.Message, bool, error) {
	msg, created, err := s.store.Send(ctx, req)
	if err != nil || !created {
		return msg, created, err
	}
	// A disconnect after commit must not suppress live delivery. Keep this
	// attempt bounded; pending device rows remain available for replay.
	live, cancel := context.WithTimeout(context.WithoutCancel(ctx), 250*time.Millisecond)
	defer cancel()
	if err := s.publish(live, msg); err != nil {
		slog.WarnContext(live, "committed message publication failed")
	}
	return msg, true, nil
}
