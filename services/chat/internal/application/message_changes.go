package application

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/chat/internal/domain/conversation"
)

var ErrInvalidMention = errors.New("invalid mention")

type MessageChanges struct {
	Messages []conversation.Message
	Next     int64
	More     bool
}

type MessageChangeStore interface {
	MutateMessage(ctx context.Context, author, conversationID, messageID uuid.UUID, change conversation.Mutation) (conversation.Message, error)
	Changes(ctx context.Context, user, conversationID uuid.UUID, after int64) (MessageChanges, error)
}
