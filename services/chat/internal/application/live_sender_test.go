package application

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/shared/messaging"
)

type sendResult struct {
	message messaging.Message
	created bool
	err     error
}

func (s sendResult) Send(context.Context, messaging.SendRequest) (messaging.Message, bool, error) {
	return s.message, s.created, s.err
}

func TestLiveSenderPublishesOnlyNewCommits(t *testing.T) {
	id := uuid.New()
	for _, result := range []sendResult{
		{message: messaging.Message{ID: id}, created: true},
		{message: messaging.Message{ID: id}},
		{err: messaging.ErrPersistence},
	} {
		published := 0
		sender := NewLiveSender(result, func(ctx context.Context, msg messaging.Message) error {
			published++
			if _, bounded := ctx.Deadline(); !bounded || ctx.Err() != nil || msg.ID != id {
				t.Fatal("expected a bounded publication of the committed message")
			}
			return errors.New("publication unavailable")
		})
		msg, created, err := sender.Send(t.Context(), messaging.SendRequest{})
		if msg.ID != result.message.ID || created != result.created || err != result.err {
			t.Fatal("publication changed the durable result")
		}
		if (result.created && published != 1) || (!result.created && published != 0) {
			t.Fatalf("created=%t, publications=%d", result.created, published)
		}
	}
}
