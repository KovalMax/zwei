package messaging

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestMarkDeliveredBatchMarksOnlyNamedPendingRows(t *testing.T) {
	ctx, delivery, first, second := newDeliveryMarkPairs(t)
	if err := delivery.MarkDeliveredBatch(ctx, nil); err != nil {
		t.Fatalf("empty batch: %v", err)
	}

	marks := []DeliveryMark{
		first, second, first,
		{DeviceID: first.DeviceID, MessageID: uuid.New()},
	}
	if err := delivery.MarkDeliveredBatch(ctx, marks); err != nil {
		t.Fatalf("mark deliveries: %v", err)
	}
	firstAt := readDeliveryMarkTime(t, ctx, delivery.db, first)
	if firstAt == nil || readDeliveryMarkTime(t, ctx, delivery.db, second) == nil {
		t.Fatal("both named deliveries should be marked")
	}
	for _, pending := range []DeliveryMark{
		{DeviceID: first.DeviceID, MessageID: second.MessageID},
		{DeviceID: second.DeviceID, MessageID: first.MessageID},
	} {
		if got := readDeliveryMarkTime(t, ctx, delivery.db, pending); got != nil {
			t.Errorf("unmatched delivery %+v was marked at %v", pending, got)
		}
	}

	if err := delivery.MarkDeliveredBatch(ctx, marks); err != nil {
		t.Fatalf("repeat marks: %v", err)
	}
	if got := readDeliveryMarkTime(t, ctx, delivery.db, first); got == nil || !got.Equal(*firstAt) {
		t.Fatalf("repeated mark changed delivery time from %v to %v", firstAt, got)
	}
}

func TestMarkDeliveredBatchRechecksAdmission(t *testing.T) {
	tests := []struct {
		name       string
		change     string
		purged     bool
		lostMember bool
	}{
		{name: "edited", change: `UPDATE messages m SET revision = 2, edited_at = clock_timestamp()
			FROM admitted a WHERE m.id = a.message_id`},
		{name: "tombstone", change: `UPDATE messages m SET revision = 2, deleted_at = clock_timestamp()
			FROM admitted a WHERE m.id = a.message_id`},
		{name: "purged", purged: true, change: `DELETE FROM messages m USING admitted a WHERE m.id = a.message_id`},
		{name: "expired", change: `UPDATE messages m SET expires_at = clock_timestamp() - interval '1 second'
			FROM admitted a WHERE m.id = a.message_id`},
		{name: "revoked device", change: `UPDATE devices device SET revoked_at = clock_timestamp()
			FROM admitted a WHERE device.id = a.device_id`},
		{name: "inactive member", lostMember: true, change: `UPDATE conversation_members member SET active = false, left_at = clock_timestamp()
			FROM admitted a JOIN messages m ON m.id = a.message_id JOIN devices device ON device.id = a.device_id
			WHERE member.conversation_id = m.conversation_id AND member.user_id = device.user_id`},
		{name: "history boundary advanced", change: `UPDATE conversation_members member SET visible_from_sequence = m.sequence + 1
			FROM admitted a JOIN messages m ON m.id = a.message_id JOIN devices device ON device.id = a.device_id
			WHERE member.conversation_id = m.conversation_id AND member.user_id = device.user_id`},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			ctx, delivery, stale, other := newDeliveryMarkPairs(t)
			var recipient uuid.UUID
			if err := delivery.db.QueryRow(ctx, `SELECT user_id FROM devices WHERE id = $1`, stale.DeviceID).Scan(&recipient); err != nil {
				t.Fatalf("read fixture recipient: %v", err)
			}
			visible, err := delivery.MessageVisibleTo(ctx, stale.MessageID, []uuid.UUID{recipient})
			if err != nil || len(visible) != 1 || visible[0] != recipient {
				t.Fatalf("visibility before socket admission = %v, %v", visible, err)
			}
			tag, err := delivery.db.Exec(ctx, `WITH admitted(message_id, device_id) AS (VALUES ($1::uuid, $2::uuid)) `+
				test.change, stale.MessageID, stale.DeviceID)
			if err != nil || tag.RowsAffected() != 1 {
				t.Fatalf("change state after admission: rows = %d, error = %v", tag.RowsAffected(), err)
			}
			if err := delivery.MarkDeliveredBatch(ctx, []DeliveryMark{stale, other}); err != nil {
				t.Fatalf("mark deliveries: %v", err)
			}
			if test.purged {
				var exists bool
				err := delivery.db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM message_delivery WHERE device_id = $1 AND message_id = $2)`,
					stale.DeviceID, stale.MessageID).Scan(&exists)
				if err != nil || exists {
					t.Fatalf("purged delivery exists = %t, error = %v", exists, err)
				}
			} else if got := readDeliveryMarkTime(t, ctx, delivery.db, stale); got != nil {
				t.Fatalf("stale admission marked delivery at %v", got)
			}
			wantOtherMarked := !test.lostMember
			if got := readDeliveryMarkTime(t, ctx, delivery.db, other); (got != nil) != wantOtherMarked {
				t.Fatalf("other delivery marked at %v, want marked = %t", got, wantOtherMarked)
			}
		})
	}
}

func TestMarkDeliveredBatchSkipsLockedRows(t *testing.T) {
	const lockDelivery = `SELECT 1 FROM message_delivery d
		JOIN devices device ON device.id = d.device_id
		JOIN messages m ON m.id = d.message_id
		JOIN conversation_members member ON member.conversation_id = m.conversation_id AND member.user_id = device.user_id
		WHERE d.device_id = $1 AND d.message_id = $2 FOR UPDATE OF `
	tests := []struct {
		name   string
		target string
		shared bool
	}{
		{name: "delivery", target: "d"},
		{name: "device", target: "device"},
		{name: "message", target: "m"},
		{name: "membership", target: "member", shared: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			ctx, delivery, locked, other := newIsolatedDeliveryMarkPairs(t)
			tx, err := delivery.db.Begin(ctx)
			if err != nil {
				t.Fatalf("begin competing writer: %v", err)
			}
			defer tx.Rollback(ctx)
			var row int
			if err := tx.QueryRow(ctx, lockDelivery+test.target, locked.DeviceID, locked.MessageID).Scan(&row); err != nil {
				t.Fatalf("lock %s: %v", test.name, err)
			}

			markCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			marks := []DeliveryMark{locked, other}
			if err := delivery.MarkDeliveredBatch(markCtx, marks); err != nil {
				t.Fatalf("mark with a competing writer: %v", err)
			}
			if got := readDeliveryMarkTime(t, ctx, delivery.db, locked); got != nil {
				t.Fatalf("contended delivery marked at %v", got)
			}
			wantOtherMarked := !test.shared
			if got := readDeliveryMarkTime(t, ctx, delivery.db, other); (got != nil) != wantOtherMarked {
				t.Fatalf("other delivery marked at %v, want marked = %t", got, wantOtherMarked)
			}

			if err := tx.Rollback(ctx); err != nil {
				t.Fatalf("release competing lock: %v", err)
			}
			if err := delivery.MarkDeliveredBatch(ctx, marks); err != nil {
				t.Fatalf("retry skipped deliveries: %v", err)
			}
			if readDeliveryMarkTime(t, ctx, delivery.db, locked) == nil || readDeliveryMarkTime(t, ctx, delivery.db, other) == nil {
				t.Fatal("both deliveries should be marked after the lock is released")
			}
		})
	}
}

// Keep row contention independent of relation locks on the public schema.
func newIsolatedDeliveryMarkPairs(t *testing.T) (context.Context, *DeliveryRepository, DeliveryMark, DeliveryMark) {
	t.Helper()
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	t.Cleanup(cancel)
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parse database configuration: %v", err)
	}
	schema := "delivery_mark_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	config.ConnConfig.RuntimeParams["search_path"] = schema
	config.MaxConns = max(config.MaxConns, 2)
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatalf("open isolated database: %v", err)
	}
	t.Cleanup(db.Close)
	if _, err := db.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatalf("create delivery lock test schema: %v", err)
	}
	t.Cleanup(func() {
		cleanupCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		if _, err := db.Exec(cleanupCtx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Errorf("drop delivery lock test schema: %v", err)
		}
	})
	if _, err := db.Exec(ctx, `
		CREATE TABLE devices (id uuid PRIMARY KEY, user_id uuid NOT NULL, revoked_at timestamptz);
		CREATE TABLE messages (id uuid PRIMARY KEY, conversation_id uuid NOT NULL, sequence bigint NOT NULL,
			revision bigint NOT NULL, expires_at timestamptz);
		CREATE TABLE conversation_members (conversation_id uuid NOT NULL, user_id uuid NOT NULL, active boolean NOT NULL,
			visible_from_sequence bigint NOT NULL, PRIMARY KEY (conversation_id, user_id));
		CREATE TABLE message_delivery (message_id uuid REFERENCES messages, device_id uuid REFERENCES devices,
			delivered_at timestamptz, PRIMARY KEY (message_id, device_id))`); err != nil {
		t.Fatalf("create delivery lock test tables: %v", err)
	}

	conversationID, recipientID := uuid.New(), uuid.New()
	first := DeliveryMark{DeviceID: uuid.New(), MessageID: uuid.New()}
	second := DeliveryMark{DeviceID: uuid.New(), MessageID: uuid.New()}
	var seed pgx.Batch
	seed.Queue(`INSERT INTO devices (id, user_id) VALUES ($1, $3), ($2, $3)`, first.DeviceID, second.DeviceID, recipientID)
	seed.Queue(`INSERT INTO messages (id, conversation_id, sequence, revision) VALUES ($1, $3, 1, 1), ($2, $3, 2, 1)`,
		first.MessageID, second.MessageID, conversationID)
	seed.Queue(`INSERT INTO conversation_members (conversation_id, user_id, active, visible_from_sequence) VALUES ($1, $2, true, 1)`,
		conversationID, recipientID)
	seed.Queue(`INSERT INTO message_delivery (message_id, device_id) VALUES ($1, $2), ($3, $4)`,
		first.MessageID, first.DeviceID, second.MessageID, second.DeviceID)
	if err := db.SendBatch(ctx, &seed).Close(); err != nil {
		t.Fatalf("seed delivery lock test rows: %v", err)
	}
	return ctx, NewDeliveryRepository(db, "batch-delivery-lock-test-key"), first, second
}

func newDeliveryMarkPairs(t *testing.T) (context.Context, *DeliveryRepository, DeliveryMark, DeliveryMark) {
	t.Helper()
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	t.Cleanup(cancel)
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	t.Cleanup(db.Close)

	request := insertGroupForMembershipSend(t, ctx, db)
	var first, second DeliveryMark
	if err := db.QueryRow(ctx, `SELECT d.id FROM conversations c JOIN devices d ON d.user_id = c.owner_id WHERE c.id = $1`, request.ConversationID).Scan(&first.DeviceID); err != nil {
		t.Fatalf("read fixture recipient device: %v", err)
	}
	if err := db.QueryRow(ctx, `INSERT INTO devices (user_id, client_device_id)
		SELECT owner_id, 'batch-delivery-test' FROM conversations WHERE id = $1 RETURNING id`, request.ConversationID).Scan(&second.DeviceID); err != nil {
		t.Fatalf("insert second recipient device: %v", err)
	}

	const key = "batch-delivery-test-key"
	sender := NewSender(db, key)
	send := func(clientMessageID string) uuid.UUID {
		t.Helper()
		request.ClientMessageID = clientMessageID
		message, created, err := sender.Send(ctx, request)
		if err != nil || !created {
			t.Fatalf("send %q: created = %t, error = %v", clientMessageID, created, err)
		}
		return message.ID
	}
	first.MessageID = send("first")
	second.MessageID = send("second")
	return ctx, NewDeliveryRepository(db, key), first, second
}

func readDeliveryMarkTime(t *testing.T, ctx context.Context, db *pgxpool.Pool, mark DeliveryMark) *time.Time {
	t.Helper()
	var deliveredAt *time.Time
	if err := db.QueryRow(ctx, `SELECT delivered_at FROM message_delivery WHERE device_id = $1 AND message_id = $2`, mark.DeviceID, mark.MessageID).Scan(&deliveredAt); err != nil {
		t.Fatalf("read delivery %+v: %v", mark, err)
	}
	return deliveredAt
}
