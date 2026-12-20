package postgres

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/chat/internal/domain/conversation"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

func TestMessageActivityFollowsSequenceWhenTransactionsStartOutOfOrder(t *testing.T) {
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	db, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	defer db.Close()

	const secret = "message-ordering-integration-key"
	repository := NewConversationRepository(db, secret)
	history := NewHistoryRepository(db, secret)

	for _, test := range []struct {
		name      string
		delaySend bool
	}{
		{name: "send begins before role change", delaySend: true},
		{name: "role change begins before send"},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			ownerID, memberID := uuid.New(), uuid.New()
			userIDs := []uuid.UUID{ownerID, memberID}
			var groupID uuid.UUID
			t.Cleanup(func() {
				cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				if _, err := db.Exec(cleanupCtx, `DELETE FROM outbox_events WHERE payload->>'conversation_id' = $1`, groupID.String()); err != nil {
					t.Errorf("delete group outbox events: %v", err)
				}
				if _, err := db.Exec(cleanupCtx, `DELETE FROM conversations WHERE owner_id = $1`, ownerID); err != nil {
					t.Errorf("delete test group: %v", err)
				}
				if _, err := db.Exec(cleanupCtx, `DELETE FROM users WHERE id = ANY($1)`, userIDs); err != nil {
					t.Errorf("delete test users: %v", err)
				}
			})
			if _, err := db.Exec(ctx, `INSERT INTO users (id, email, password_hash, display_name, kyc_status, email_verified_at)
				SELECT id, id::text || '@ordering.integration.test', 'integration', 'Activity order', 1, now()
				FROM unnest($1::uuid[]) AS u(id)`, userIDs); err != nil {
				t.Fatalf("insert verified users: %v", err)
			}
			group, err := repository.CreateGroup(ctx, ownerID, "Activity order", []uuid.UUID{memberID})
			if err != nil {
				t.Fatalf("create group: %v", err)
			}
			groupID = group.ID

			var sent messaging.Message
			send := func(pool *pgxpool.Pool) error {
				request := messaging.SendRequest{SenderID: memberID, ConversationID: group.ID, ClientMessageID: "activity-order", Body: "hello", ContentType: "text"}
				message, created, err := messaging.NewSender(pool, secret).Send(ctx, request)
				if err != nil || !created {
					return fmt.Errorf("send user message: created = %t, error = %v", created, err)
				}
				sent = message
				return nil
			}
			changeRole := func(pool *pgxpool.Pool) error {
				_, err := NewConversationRepository(pool, secret).ChangeRole(ctx, ownerID, group.ID, memberID, conversation.RoleAdmin)
				return err
			}
			writeFirst, writeSecond := send, changeRole
			firstKind, secondKind := "user", "system"
			if test.delaySend {
				writeFirst, writeSecond = changeRole, send
				firstKind, secondKind = "system", "user"
			}

			// Pause the older transaction after PostgreSQL acknowledges BEGIN
			// so the newer transaction can acquire the conversation row first.
			gate := &messageBeginGate{began: make(chan struct{}), resume: make(chan struct{})}
			config := db.Config()
			config.ConnConfig.Tracer = gate
			delayedDB, err := pgxpool.NewWithConfig(ctx, config)
			if err != nil {
				t.Fatalf("open delayed writer pool: %v", err)
			}
			t.Cleanup(delayedDB.Close)
			done := make(chan error, 1)
			go func() { done <- writeSecond(delayedDB) }()
			select {
			case <-gate.began:
			case err := <-done:
				t.Fatalf("delayed writer finished before reaching BEGIN: %v", err)
			case <-ctx.Done():
				t.Fatalf("wait for delayed writer transaction: %v", ctx.Err())
			}
			if err := writeFirst(db); err != nil {
				t.Fatalf("write %s message first: %v", firstKind, err)
			}
			close(gate.resume)
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("write %s message second: %v", secondKind, err)
				}
			case <-ctx.Done():
				t.Fatalf("wait for delayed writer: %v", ctx.Err())
			}

			messages, _, err := history.List(ctx, ownerID, group.ID, 0, 3)
			if err != nil {
				t.Fatalf("list group history: %v", err)
			}
			if len(messages) != 2 || messages[0].Sequence != 2 || messages[1].Sequence != 1 || messages[0].Kind != secondKind || messages[1].Kind != firstKind {
				t.Fatalf("history = %+v, want sequence 2 %s and sequence 1 %s", messages, secondKind, firstKind)
			}
			latest, previous := messages[0], messages[1]
			if !latest.CreatedAt.After(previous.CreatedAt) {
				t.Fatalf("sequence 2 (%s) created_at = %s, want strictly after sequence 1 (%s) at %s", latest.Kind, latest.CreatedAt, previous.Kind, previous.CreatedAt)
			}
			userMessage := previous
			if latest.Kind == "user" {
				userMessage = latest
			}
			if userMessage.ID != sent.ID || userMessage.Sequence != sent.Sequence || !userMessage.CreatedAt.Equal(sent.CreatedAt) {
				t.Fatalf("send returned %s sequence %d at %s, want stored user message %s sequence %d at %s",
					sent.ID, sent.Sequence, sent.CreatedAt, userMessage.ID, userMessage.Sequence, userMessage.CreatedAt)
			}
			group, err = repository.GetGroup(ctx, ownerID, group.ID)
			if err != nil {
				t.Fatalf("get group: %v", err)
			}
			if !group.LastMessageAt.Equal(latest.CreatedAt) {
				t.Fatalf("group activity = %s, want latest message timestamp %s", group.LastMessageAt, latest.CreatedAt)
			}
		})
	}
}

// messageBeginGate traces only the dedicated pool for the delayed writer.
type messageBeginGate struct {
	began  chan struct{}
	resume chan struct{}
}

func (*messageBeginGate) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return ctx
}

func (g *messageBeginGate) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	if data.Err != nil || data.CommandTag.String() != "BEGIN" {
		return
	}
	close(g.began)
	select {
	case <-g.resume:
	case <-ctx.Done():
	}
}
