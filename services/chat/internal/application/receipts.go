package application

import (
	"context"
	"errors"

	"github.com/google/uuid"
)

var ErrReceiptUnavailable = errors.New("receipt unavailable")

type MemberReceipt struct {
	UserID      uuid.UUID
	DisplayName string
	Read        *bool
	Delivered   bool
}

type ReceiptSync struct {
	UserID, DeviceID, ConversationID uuid.UUID
	Received, Sent                   []uuid.UUID
}

type ReceiptStore interface {
	MessageReceipts(ctx context.Context, author, conversation, message uuid.UUID) ([]MemberReceipt, error)
	SyncReceipts(context.Context, ReceiptSync) ([]uuid.UUID, error)
}
