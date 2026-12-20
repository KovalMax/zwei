package redis

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"

	"github.com/KovalMax/zwei/services/chat/internal/domain/callhistory"
)

type interruptedStore struct {
	cancel context.CancelFunc
	ids    []uuid.UUID
}

func (s *interruptedStore) RecordCall(_ context.Context, call callhistory.FinalCall) error {
	if _, err := call.Project(); err != nil {
		return err
	}
	s.ids = append(s.ids, call.ID)
	s.cancel() // stop after commit, before acknowledgement
	return nil
}

func (*interruptedStore) PurgeExpiredCalls(context.Context, time.Time) (int64, error) {
	return 0, nil
}

func TestHistoryReplayAfterInterruptedAcknowledgement(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_REDIS_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL for Redis integration")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	id, starter := uuid.New(), uuid.New()
	stream := historyStream + ":test:" + id.String()
	writer, err := NewCallJournal(url)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.client.Close()
	defer writer.client.Del(ctx, stream)
	raw := fmt.Sprintf(`{"ID":"%s","Conversation":"%s","Starter":"%s","Started":1000,"Ended":3000,
		"Joined":{"%s":"1970-01-01T00:00:00Z","%s":"1970-01-01T00:00:00Z"},
		"Duration":{},"Outcome":"unanswered","Retention":"forever"}`, id, uuid.New(), starter, starter, uuid.New())
	if err := writer.client.XAdd(ctx, &redis.XAddArgs{Stream: stream, Values: map[string]any{"facts": raw}}).Err(); err != nil {
		t.Fatal(err)
	}
	store := &interruptedStore{}
	for range 2 {
		reader, err := NewCallJournal(url)
		if err != nil {
			t.Fatal(err)
		}
		reader.stream = stream
		run, stop := context.WithCancel(ctx)
		store.cancel = stop
		reader.Run(run, store)
		stop()
	}
	if len(store.ids) != 2 || store.ids[0] != id || store.ids[1] != id {
		t.Fatalf("want same call on restart, got %v", store.ids)
	}
}
