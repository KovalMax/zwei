package redis

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

func (c *PresenceCoordinator) Activity(ctx context.Context, id uuid.UUID) error {
	return c.client.Set(ctx, "zwei:activity:"+id.String(), "1", 5*time.Minute).Err()
}

func (c *PresenceCoordinator) ActiveUsers(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]bool, error) {
	result := make(map[uuid.UUID]bool, len(ids))
	for batch := 0; batch < len(ids); batch += presenceLookupBatch {
		pipe := c.client.Pipeline()
		cmds := map[uuid.UUID]*redis.IntCmd{}
		for _, id := range ids[batch:min(batch+presenceLookupBatch, len(ids))] {
			cmds[id] = pipe.Exists(ctx, "zwei:activity:"+id.String(), callUserKey(id), groupRoomUserKey(id))
		}
		if _, err := pipe.Exec(ctx); err != nil {
			return nil, err
		}
		for id, cmd := range cmds {
			result[id] = cmd.Val() > 0
		}
	}
	return result, nil
}
