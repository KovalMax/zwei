package main

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	postgresinfra "github.com/KovalMax/zwei/services/realtime/internal/infrastructure/postgres"
)

type conversationProjectionFunc func(context.Context, uuid.UUID) error

func (f conversationProjectionFunc) NotifyConversationCreated(ctx context.Context, id uuid.UUID, _ []uuid.UUID) error {
	return f(ctx, id)
}

func (f conversationProjectionFunc) NotifyGroupProjection(ctx context.Context, id uuid.UUID, _ int64, _ bool, _ []uuid.UUID) error {
	return f(ctx, id)
}

type expiringConversationOutbox struct {
	*postgresinfra.OutboxRepository
	db *pgxpool.Pool
}

func (o expiringConversationOutbox) ClaimConversationCreated(ctx context.Context, limit int) ([]postgresinfra.ConversationCreatedEvent, error) {
	events, err := o.OutboxRepository.ClaimConversationCreated(ctx, limit)
	if err != nil || len(events) == 0 {
		return events, err
	}
	// Simulate the original batch lease expiring before its worker resumes.
	_, err = o.db.Exec(ctx, `UPDATE outbox_events SET claim_expires_at = now() - interval '1 second' WHERE claim_token = $1`, events[0].ClaimToken)
	return events, err
}

func TestConversationOutboxRenewsBeforeACompetingWorkerReclaims(t *testing.T) {
	ctx, db, conversations := seedConversationOutbox(t)
	repository := postgresinfra.NewOutboxRepository(db)
	projected := make(map[uuid.UUID]int)
	firstCalls, secondCalls := 0, 0
	second := conversationProjectionFunc(func(_ context.Context, id uuid.UUID) error {
		secondCalls++
		projected[id]++
		return nil
	})
	first := conversationProjectionFunc(func(_ context.Context, id uuid.UUID) error {
		firstCalls++
		projected[id]++
		if firstCalls == 1 {
			// Poll from another replica while the first projection is in flight.
			processConversationEvents(ctx, repository, second)
		}
		return nil
	})
	processConversationEvents(ctx, expiringConversationOutbox{repository, db}, first)
	if firstCalls != 1 || secondCalls != len(conversations)-1 {
		t.Errorf("projection counts by worker = %d and %d, want 1 and %d", firstCalls, secondCalls, len(conversations)-1)
	}
	for _, id := range conversations {
		if projected[id] != 1 {
			t.Errorf("conversation %s projected %d times, want once", id, projected[id])
		}
	}
	var processed int
	if err := db.QueryRow(ctx, `SELECT count(*) FROM outbox_events WHERE processed_at IS NOT NULL AND claim_token IS NULL AND claim_expires_at IS NULL`).Scan(&processed); err != nil || processed != len(conversations) {
		t.Fatalf("acknowledged events = %d, err = %v, want %d", processed, err, len(conversations))
	}
}

func TestConversationOutboxShutdownReleasesRemainingClaims(t *testing.T) {
	ctx, db, conversations := seedConversationOutbox(t)
	repository := postgresinfra.NewOutboxRepository(db)
	workerCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	var completed uuid.UUID
	project := conversationProjectionFunc(func(ctx context.Context, id uuid.UUID) error {
		if completed == uuid.Nil {
			completed = id
			return nil
		}
		cancel()
		return ctx.Err()
	})
	processConversationEvents(workerCtx, repository, project)
	reclaimed, err := repository.ClaimConversationCreated(ctx, len(conversations))
	if err != nil || len(reclaimed) != len(conversations)-1 {
		t.Fatalf("immediately reclaimed %d events, err = %v, want %d", len(reclaimed), err, len(conversations)-1)
	}
	for _, event := range reclaimed {
		if event.ConversationID == completed {
			t.Fatalf("reclaimed acknowledged conversation %s", completed)
		}
	}
}

func seedConversationOutbox(t *testing.T) (context.Context, *pgxpool.Pool, []uuid.UUID) {
	t.Helper()
	dsn := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	t.Cleanup(cancel)
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	schema := "conversation_outbox_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		if _, err := admin.Exec(cleanup, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Errorf("drop isolated schema: %v", err)
		}
	})
	config := admin.Config()
	config.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if _, err := db.Exec(ctx, `CREATE TABLE outbox_events (LIKE public.outbox_events INCLUDING ALL)`); err != nil {
		t.Fatal(err)
	}
	conversations := []uuid.UUID{uuid.New(), uuid.New(), uuid.New()}
	if _, err := db.Exec(ctx, `INSERT INTO outbox_events (event_type, payload)
		SELECT 'conversation.created', jsonb_build_object('conversation_id', id) FROM unnest($1::uuid[]) AS u(id)`, conversations); err != nil {
		t.Fatal(err)
	}
	return ctx, db, conversations
}
