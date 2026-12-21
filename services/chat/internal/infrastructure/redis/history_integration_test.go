package redis

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/KovalMax/zwei/services/chat/internal/domain/callhistory"
	"github.com/KovalMax/zwei/services/chat/internal/domain/conversation"
	"github.com/KovalMax/zwei/services/chat/internal/persistence/postgres"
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

type projectionAttempt struct {
	id  uuid.UUID
	err error
}

type observingHistoryStore struct {
	repository *postgres.Repository
	lockedCall uuid.UUID
	attempts   chan projectionAttempt
}

func (s *observingHistoryStore) RecordCall(ctx context.Context, call callhistory.FinalCall) error {
	attempt := ctx
	if call.ID == s.lockedCall {
		var cancel context.CancelFunc
		attempt, cancel = context.WithTimeout(ctx, 500*time.Millisecond)
		defer cancel()
	}
	err := s.repository.RecordCall(attempt, call)
	select {
	case s.attempts <- projectionAttempt{id: call.ID, err: err}:
	case <-ctx.Done():
	}
	return err
}

func (*observingHistoryStore) PurgeExpiredCalls(context.Context, time.Time) (int64, error) {
	return 0, nil
}

func TestCallJournalAcknowledgesDeletedConversationAndRetriesWriteFailure(t *testing.T) {
	databaseURL, redisURL := os.Getenv("ZWEI_TEST_DATABASE_URL"), os.Getenv("ZWEI_TEST_REDIS_URL")
	if databaseURL == "" || redisURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL and ZWEI_TEST_REDIS_URL for projection integration")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := pgxpool.New(ctx, databaseURL)
	check(err)
	defer db.Close()
	repository := postgres.NewConversationRepository(db, "call-journal-integration")
	owner, peer := uuid.New(), uuid.New()
	var groupIDs []string
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 3*time.Second)
		defer stop()
		for _, query := range []struct {
			sql string
			arg any
		}{
			{`DELETE FROM conversations WHERE owner_id=$1`, owner},
			{`DELETE FROM outbox_events WHERE payload->>'conversation_id'=ANY($1)`, groupIDs},
			{`DELETE FROM users WHERE id=ANY($1)`, []uuid.UUID{owner, peer}},
		} {
			if _, err := db.Exec(cleanup, query.sql, query.arg); err != nil {
				t.Errorf("clean up fixture: %v", err)
			}
		}
	}()
	for _, id := range []uuid.UUID{owner, peer} {
		_, err := db.Exec(ctx, `INSERT INTO users (id,email,password_hash,display_name,kyc_status,email_verified_at)
			VALUES ($1,$2,'test fixture','Journal test',1,now())`, id, id.String()+"@integration.test")
		check(err)
	}
	createGroup := func(name string) conversation.Group {
		t.Helper()
		group, err := repository.CreateGroup(ctx, owner, name, []uuid.UUID{peer})
		check(err)
		groupIDs = append(groupIDs, group.ID.String())
		return group
	}
	deletedGroup, liveGroup := createGroup("Deleted journal group"), createGroup("Live journal group")
	check(repository.DeleteGroup(ctx, owner, deletedGroup.ID))

	writer, err := NewCallJournal(redisURL)
	check(err)
	defer writer.client.Close()
	stream := historyStream + ":test:" + uuid.NewString()
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 3*time.Second)
		defer stop()
		if err := writer.client.Del(cleanup, stream).Err(); err != nil {
			t.Errorf("clean up fixture stream: %v", err)
		}
	}()
	appendTerminal := func(group conversation.Group, id, missingUser uuid.UUID) string {
		t.Helper()
		joined := make(map[uuid.UUID]time.Time)
		for _, member := range group.Members {
			joined[member.UserID] = member.JoinedAt
		}
		if missingUser != uuid.Nil {
			joined[missingUser] = group.CreatedAt
		}
		started := group.CreatedAt.Add(time.Second)
		facts, err := json.Marshal(map[string]any{
			"ID": id, "Conversation": group.ID, "Starter": owner,
			"Started": started.UnixMilli(), "Ended": started.Add(time.Second).UnixMilli(),
			"Retention": "forever", "Outcome": callhistory.Cancelled, "Joined": joined,
			"Duration": map[uuid.UUID]int64{owner: 1000},
		})
		check(err)
		entry, err := writer.client.XAdd(ctx, &redis.XAddArgs{Stream: stream, Values: map[string]any{"facts": string(facts)}}).Result()
		check(err)
		return entry
	}
	deletedCall, liveCall, invalidCall := uuid.New(), uuid.New(), uuid.New()
	appendTerminal(deletedGroup, deletedCall, uuid.Nil)
	appendTerminal(liveGroup, liveCall, uuid.Nil)
	invalidEntry := appendTerminal(liveGroup, invalidCall, uuid.New())

	// Hold the parent lock until the live projection times out. The same journal
	// entry must succeed on retry once PostgreSQL can grant the row lock.
	lock, err := db.Begin(ctx)
	check(err)
	defer lock.Rollback(ctx)
	_, err = lock.Exec(ctx, `SELECT id FROM conversations WHERE id=$1 FOR UPDATE`, liveGroup.ID)
	check(err)

	reader, err := NewCallJournal(redisURL)
	check(err)
	reader.stream = stream
	store := &observingHistoryStore{repository: repository, lockedCall: liveCall, attempts: make(chan projectionAttempt, 8)}
	run, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		reader.Run(run, store)
	}()
	defer func() {
		stop()
		<-done
	}()

	var deleted, retried, projected, foreignKey bool
	for !deleted || !projected || !foreignKey {
		select {
		case <-ctx.Done():
			t.Fatalf("journal did not settle: deleted=%t retried=%t projected=%t foreign key=%t", deleted, retried, projected, foreignKey)
		case attempt := <-store.attempts:
			switch attempt.id {
			case deletedCall:
				check(attempt.err)
				deleted = true
			case liveCall:
				if !retried {
					if !errors.Is(attempt.err, context.DeadlineExceeded) {
						t.Fatalf("locked projection: %v, want deadline exceeded", attempt.err)
					}
					check(lock.Rollback(ctx))
					retried = true
					continue
				}
				check(attempt.err)
				projected = true
			case invalidCall:
				var constraint *pgconn.PgError
				if !errors.As(attempt.err, &constraint) || constraint.Code != "23503" {
					t.Fatalf("invalid audience projection: %v, want foreign key violation", attempt.err)
				}
				foreignKey = true
			}
		}
	}
	var members, otherCalls int
	check(db.QueryRow(ctx, `SELECT count(*) FROM call_history_users WHERE call_id=$1`, liveCall).Scan(&members))
	check(db.QueryRow(ctx, `SELECT count(*) FROM call_history WHERE call_id=ANY($1)`, []uuid.UUID{deletedCall, invalidCall}).Scan(&otherCalls))
	if members != 2 || otherCalls != 0 {
		t.Fatalf("live call audience=%d other projected calls=%d, want 2 and 0", members, otherCalls)
	}
	for {
		pending, err := writer.client.XRange(ctx, stream, "-", "+").Result()
		check(err)
		if len(pending) == 1 && pending[0].ID == invalidEntry {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatal("journal did not acknowledge only the deleted and projected calls")
		case <-time.After(20 * time.Millisecond):
		}
	}
}
