package redis

import (
	"context"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/KovalMax/zwei/services/shared/messagefanout"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

type MessagePublisher struct{ client *redis.Client }

func NewMessagePublisher(url string) (*MessagePublisher, error) {
	options, err := redis.ParseURL(url)
	if err != nil {
		return nil, err
	}
	// Never repeat an ambiguous PUBLISH after a lost response.
	options.MaxRetries = -1
	options.ContextTimeoutEnabled = true
	options.DialTimeout = 200 * time.Millisecond
	return &MessagePublisher{client: redis.NewClient(options)}, nil
}

func (p *MessagePublisher) Publish(ctx context.Context, message messaging.Message) error {
	return messagefanout.Publish(ctx, p.client, message)
}

func (p *MessagePublisher) Close() error { return p.client.Close() }
