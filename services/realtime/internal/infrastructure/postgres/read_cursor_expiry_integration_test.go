package postgres

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/shared/messaging"
)

const cursorExpiryTestKey = "cursor-expiry-integration-test"

func TestAdvanceReachesHighWatermarkAfterExpiredTailWasPurged(t *testing.T) {
	f := newReadCursorExpiryFixture(t)
	surviving := f.send(t)
	tail := f.send(t)
	f.expire(t, tail.ID)
	// Model cleanup of the fixture tail and its durable unread entry atomically.
	f.exec(t, `WITH removed AS (
		DELETE FROM messages WHERE id = $3 AND conversation_id = $2 RETURNING 1
	)
	UPDATE user_read_cursors SET unread_count = unread_count - (SELECT count(*) FROM removed)
	WHERE user_id = $1 AND conversation_id = $2`, f.readerID, f.conversationID, tail.ID)
	state, err := NewReconciliationRepository(f.db, cursorExpiryTestKey).Reconcile(f.ctx, f.readerID, f.conversationID, 0, 10)
	if err != nil || len(state.Messages) != 1 || state.HighWatermark != tail.Sequence {
		t.Fatalf("reconcile = %+v, %v; want one surviving message and watermark %d", state, err, tail.Sequence)
	}

	f.assertAdvance(t, state.HighWatermark, tail.Sequence, 0)
	f.assertAdvance(t, state.HighWatermark+100, tail.Sequence, 0)
	next := f.send(t)
	if next.Sequence != tail.Sequence+1 {
		t.Fatalf("new sequence = %d, want %d", next.Sequence, tail.Sequence+1)
	}
	f.assertAdvance(t, surviving.Sequence, tail.Sequence, 1)
}

func TestAdvanceCountsExpiredRowsUntilTheyAreRead(t *testing.T) {
	f := newReadCursorExpiryFixture(t)
	first := f.send(t)
	expired := f.send(t)
	f.send(t)
	f.expire(t, expired.ID)

	f.assertAdvance(t, first.Sequence, first.Sequence, 2)
	f.assertAdvance(t, first.Sequence-1, first.Sequence, 2)
	f.assertAdvance(t, expired.Sequence, expired.Sequence, 1)
	f.send(t)
	f.assertAdvance(t, first.Sequence, expired.Sequence, 2)
}

func TestAdvanceFallsBackToPersistedSequenceForLegacyRows(t *testing.T) {
	f := newReadCursorExpiryFixture(t)
	f.send(t)
	last := f.send(t)
	// Legacy rows can exist above the recorded allocator watermark.
	f.exec(t, `UPDATE conversations SET next_sequence = 1 WHERE id = $1`, f.conversationID)
	f.assertAdvance(t, last.Sequence+100, last.Sequence, 0)
}

type readCursorExpiryFixture struct {
	ctx                context.Context
	db                 *pgxpool.Pool
	sender             *messaging.Sender
	senderID, readerID uuid.UUID
	conversationID     uuid.UUID
}

func newReadCursorExpiryFixture(t *testing.T) readCursorExpiryFixture {
	t.Helper()
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	t.Cleanup(cancel)
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	f := readCursorExpiryFixture{
		ctx: ctx, db: db, sender: messaging.NewSender(db, cursorExpiryTestKey),
		senderID: uuid.New(), readerID: uuid.New(), conversationID: uuid.New(),
	}
	users := []uuid.UUID{f.senderID, f.readerID}
	low, high := orderedIDs(f.senderID, f.readerID)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := db.Exec(ctx, `DELETE FROM conversations WHERE id = $1`, f.conversationID); err != nil {
			t.Errorf("clean up cursor expiry conversation: %v", err)
		}
		if _, err := db.Exec(ctx, `DELETE FROM users WHERE id = ANY($1)`, users); err != nil {
			t.Errorf("clean up cursor expiry users: %v", err)
		}
	})
	f.exec(t, `INSERT INTO users (id, email, password_hash, display_name, retention_period)
		SELECT id, id::text || '@cursor-expiry.test.invalid', 'integration', 'Cursor test', '30d'
		FROM unnest($1::uuid[]) AS u(id)`, users)
	f.exec(t, `INSERT INTO conversations (id, user_low_id, user_high_id) VALUES ($1, $2, $3)`, f.conversationID, low, high)
	f.exec(t, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3)`, f.conversationID, f.senderID, f.readerID)
	return f
}

func (f readCursorExpiryFixture) exec(t *testing.T, query string, args ...any) {
	t.Helper()
	if _, err := f.db.Exec(f.ctx, query, args...); err != nil {
		t.Fatal(err)
	}
}

func (f readCursorExpiryFixture) send(t *testing.T) messaging.Message {
	t.Helper()
	message, created, err := f.sender.Send(f.ctx, messaging.SendRequest{
		SenderID: f.senderID, ConversationID: f.conversationID, ClientMessageID: uuid.NewString(),
		Body: "cursor test message", ContentType: "text",
	})
	if err != nil || !created {
		t.Fatalf("send fixture: created=%t, err=%v", created, err)
	}
	return message
}

func (f readCursorExpiryFixture) expire(t *testing.T, messageID uuid.UUID) {
	t.Helper()
	f.exec(t, `UPDATE messages SET expires_at = now() - interval '1 second' WHERE id = $1`, messageID)
}

func (f readCursorExpiryFixture) assertAdvance(t *testing.T, requested, wantSequence, wantUnread int64) {
	t.Helper()
	advance, err := NewReadCursorRepository(f.db).Advance(f.ctx, f.readerID, f.conversationID, requested)
	if err != nil || advance.Cursor.Sequence != wantSequence {
		t.Errorf("advance to %d = %+v, %v; want sequence %d", requested, advance, err, wantSequence)
	}
	var unread int64
	if err := f.db.QueryRow(f.ctx, `SELECT unread_count FROM user_read_cursors WHERE user_id = $1 AND conversation_id = $2`,
		f.readerID, f.conversationID).Scan(&unread); err != nil || unread != wantUnread {
		t.Errorf("stored unread after advance to %d = %d, %v; want %d", requested, unread, err, wantUnread)
	}
}
