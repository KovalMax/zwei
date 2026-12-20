package redis

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"

	"github.com/KovalMax/zwei/services/chat/internal/domain/callhistory"
)

const historyStream = "zwei:history:v1"

type CallJournal struct {
	client *redis.Client
	stream string
}

func NewCallJournal(url string) (*CallJournal, error) {
	options, err := redis.ParseURL(url)
	if err != nil {
		return nil, err
	}
	return &CallJournal{client: redis.NewClient(options), stream: historyStream}, nil
}

type HistoryStore interface {
	RecordCall(context.Context, callhistory.FinalCall) error
	PurgeExpiredCalls(context.Context, time.Time) (int64, error)
}

// Replicas may read the same entry. The call primary key arbitrates delivery,
// so deleting after commit is safe even if a replica exits mid-batch.
func (j *CallJournal) Run(ctx context.Context, store HistoryStore) {
	defer j.client.Close()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	var purgeAt time.Time
	cursor := "-"
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-tick.C:
			if now.After(purgeAt) {
				if _, err := store.PurgeExpiredCalls(ctx, now); err != nil {
					slog.Warn("call history cleanup unavailable")
				}
				purgeAt = now.Add(time.Minute)
			}
			batch, err := j.client.XRangeN(ctx, j.stream, cursor, "+", 100).Result()
			if err != nil {
				slog.Warn("call history journal unavailable")
				continue
			}
			for _, event := range batch {
				if ctx.Err() != nil {
					return
				}
				cursor = "(" + event.ID
				raw, _ := event.Values["facts"].(string)
				call, err := decodeCall(raw)
				if err != nil || store.RecordCall(ctx, call) != nil {
					slog.Warn("call history projection deferred")
					continue
				}
				if j.client.XDel(ctx, j.stream, event.ID).Err() != nil {
					slog.Warn("call history acknowledgement deferred")
				}
			}
			if len(batch) < 100 {
				cursor = "-"
			}
		}
	}
}

func decodeCall(raw string) (callhistory.FinalCall, error) {
	var event struct {
		ID, Conversation, Starter uuid.UUID
		Started, Ended            int64
		Retention                 string
		Outcome                   callhistory.Outcome
		Joined                    map[uuid.UUID]time.Time
		Duration                  map[uuid.UUID]int64
	}
	if err := json.Unmarshal([]byte(raw), &event); err != nil {
		return callhistory.FinalCall{}, err
	}
	call := callhistory.FinalCall{
		ID: event.ID, ConversationID: event.Conversation, StarterID: event.Starter,
		StartedAt: time.UnixMilli(event.Started), EndedAt: time.UnixMilli(event.Ended),
		Outcome: event.Outcome, Retention: event.Retention, Members: make(map[uuid.UUID]callhistory.Member),
	}
	for id, joined := range event.Joined {
		member := callhistory.Member{JoinedAt: joined, Invited: id != event.Starter}
		if ms, ok := event.Duration[id]; ok {
			duration := time.Duration(ms) * time.Millisecond
			member.Duration = &duration
		}
		call.Members[id] = member
	}
	return call, nil
}
