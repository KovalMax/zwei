// Package messagefanout defines the internal Redis envelope shared by Chat and Realtime.
package messagefanout

import (
	"context"
	"encoding/json"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"

	"github.com/KovalMax/zwei/services/shared/messaging"
)

const Channel = "zwei:message"

type Change struct {
	Message      messaging.Message `json:"message"`
	RecipientID  uuid.UUID         `json:"recipient_id"`
	RecipientIDs []uuid.UUID       `json:"recipient_ids"`
}

func Publish(ctx context.Context, client *redis.Client, message messaging.Message) error {
	payload, err := json.Marshal(Change{Message: message, RecipientID: message.RecipientID, RecipientIDs: message.RecipientIDs})
	if err != nil {
		return err
	}
	return client.Publish(ctx, Channel, payload).Err()
}
