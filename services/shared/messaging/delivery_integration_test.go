package messaging

import (
	"context"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestMessageVisibleToUsesCurrentGroupMembershipAndExpiry(t *testing.T) {
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	t.Cleanup(db.Close)

	const key = "message-visibility-test-key"
	request := insertGroupForMembershipSend(t, ctx, db)
	member := request.SenderID
	if err := db.QueryRow(ctx, `SELECT owner_id FROM conversations WHERE id = $1`, request.ConversationID).Scan(&request.SenderID); err != nil {
		t.Fatalf("read group owner: %v", err)
	}
	sender := NewSender(db, key)
	delivery := NewDeliveryRepository(db, key)
	candidates := []uuid.UUID{member, uuid.New()}
	send := func(clientMessageID string) Message {
		t.Helper()
		request.ClientMessageID = clientMessageID
		message, created, err := sender.Send(ctx, request)
		if err != nil || !created || !slices.Contains(message.RecipientIDs, member) {
			t.Fatalf("send %q: created = %t, recipients = %v, error = %v", clientMessageID, created, message.RecipientIDs, err)
		}
		return message
	}
	check := func(messageID uuid.UUID, want ...uuid.UUID) {
		t.Helper()
		visible, err := delivery.MessageVisibleTo(ctx, messageID, candidates)
		if err != nil || !slices.Equal(visible, want) {
			t.Fatalf("visibility of message %s = %v, %v, want %v", messageID, visible, err, want)
		}
	}

	before := send("before-rejoin")
	check(before.ID, member)
	if _, err := db.Exec(ctx, `UPDATE conversation_members SET active = false, left_at = now() WHERE conversation_id = $1 AND user_id = $2`, request.ConversationID, member); err != nil {
		t.Fatalf("leave group: %v", err)
	}
	check(before.ID)
	if _, err := db.Exec(ctx, `UPDATE conversation_members
		SET active = true, left_at = NULL, visible_from_sequence = (SELECT next_sequence FROM conversations WHERE id = $1)
		WHERE conversation_id = $1 AND user_id = $2`, request.ConversationID, member); err != nil {
		t.Fatalf("rejoin group: %v", err)
	}
	check(before.ID)
	after := send("after-rejoin")
	check(after.ID, member)
	if _, err := db.Exec(ctx, `UPDATE messages SET expires_at = now() - interval '1 second' WHERE id = $1`, after.ID); err != nil {
		t.Fatalf("expire message: %v", err)
	}
	check(after.ID)
	check(uuid.New())
}

func TestPendingIDsAdvanceAcrossFilteredRowsInReplayOrder(t *testing.T) {
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)

	const key = "pending-order-test-key"
	request := insertGroupForMembershipSend(t, ctx, db)
	var deviceID uuid.UUID
	if err := db.QueryRow(ctx, `SELECT device.id FROM devices device
		JOIN conversations c ON c.owner_id = device.user_id WHERE c.id = $1`, request.ConversationID).Scan(&deviceID); err != nil {
		t.Fatalf("read recipient device: %v", err)
	}
	sender := NewSender(db, key)
	send := func(body string) Message {
		t.Helper()
		request.ClientMessageID, request.Body = body, body
		message, created, err := sender.Send(ctx, request)
		if err != nil || !created {
			t.Fatalf("send %q: created = %t, error = %v", body, created, err)
		}
		return message
	}
	hidden, expired := send("before visibility boundary"), send("expired")
	first, deleted, last := send("first visible"), send("deleted between pages"), send("last visible")
	if _, err := db.Exec(ctx, `UPDATE conversation_members SET visible_from_sequence = $2
		WHERE conversation_id = $1 AND user_id = (SELECT user_id FROM devices WHERE id = $3)`, request.ConversationID, expired.Sequence, deviceID); err != nil {
		t.Fatalf("set visibility boundary: %v", err)
	}
	if _, err := db.Exec(ctx, `UPDATE messages SET expires_at = now() - interval '1 second' WHERE id = $1`, expired.ID); err != nil {
		t.Fatalf("expire message: %v", err)
	}
	if _, err := db.Exec(ctx, `UPDATE messages SET created_at = $1 WHERE id = $2`, first.CreatedAt.Add(-time.Hour), last.ID); err != nil {
		t.Fatalf("invert message timestamps: %v", err)
	}

	// Replay should read past an invisible row that another transaction locks.
	lock, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback(ctx)
	if _, err := lock.Exec(ctx, `SELECT 1 FROM message_delivery WHERE device_id = $1 AND message_id = $2 FOR UPDATE`, deviceID, hidden.ID); err != nil {
		t.Fatalf("lock hidden delivery: %v", err)
	}
	delivery := NewDeliveryRepository(db, key)
	read := func(after PendingCursor, limit int) PendingPage {
		t.Helper()
		page, err := delivery.PendingIDs(ctx, deviceID, after, limit)
		if err != nil {
			t.Fatal(err)
		}
		return page
	}
	filtered := read(PendingCursor{}, 2)
	if filtered.Done || len(filtered.IDs) != 0 || filtered.Next.MessageID != expired.ID {
		t.Fatalf("filtered page = %+v, want exactly two examined rows ending at %s", filtered, expired.ID)
	}
	var pendingCount int
	if err := db.QueryRow(ctx, `SELECT count(*) FROM message_delivery WHERE device_id = $1 AND delivered_at IS NULL`, deviceID).Scan(&pendingCount); err != nil || pendingCount != 5 {
		t.Fatalf("pending delivery count after load = %d, %v, want 5", pendingCount, err)
	}

	// Retention can delete the cursor row and rows beyond it between reads.
	if _, err := db.Exec(ctx, `DELETE FROM messages WHERE id = ANY($1)`, []uuid.UUID{expired.ID, deleted.ID}); err != nil {
		t.Fatalf("delete messages: %v", err)
	}
	page := read(filtered.Next, 1)
	if page.Done || len(page.IDs) != 1 || page.IDs[0] != first.ID {
		t.Fatalf("first visible page = %+v, want message %s", page, first.ID)
	}
	page = read(page.Next, 2)
	if !page.Done || len(page.IDs) != 1 || page.IDs[0] != last.ID {
		t.Fatalf("final page = %+v, want message %s", page, last.ID)
	}

	if _, err := db.Exec(ctx, `UPDATE devices SET revoked_at = now() WHERE id = $1`, deviceID); err != nil {
		t.Fatalf("revoke device: %v", err)
	}
	page = read(PendingCursor{}, 2)
	if !page.Done || len(page.IDs) != 0 || page.Next != (PendingCursor{}) {
		t.Fatalf("revoked device page = %+v, want no rows examined", page)
	}
}

func TestPendingIDsKeepLateCommitsInConversationOrder(t *testing.T) {
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)

	const key = "pending-late-commit-test-key"
	group := insertGroupForMembershipSend(t, ctx, db)
	var deviceID, recipientID uuid.UUID
	if err := db.QueryRow(ctx, `SELECT device.id, device.user_id FROM devices device
		JOIN conversations c ON c.owner_id = device.user_id WHERE c.id = $1`, group.ConversationID).Scan(&deviceID, &recipientID); err != nil {
		t.Fatalf("read recipient device: %v", err)
	}
	directID := uuid.New()
	insertConversation(t, ctx, db, directID, group.SenderID, recipientID)
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := db.Exec(cleanupCtx, `DELETE FROM conversations WHERE id = $1`, directID); err != nil {
			t.Errorf("delete direct conversation: %v", err)
		}
	})
	sender := NewSender(db, key)
	send := func(conversationID uuid.UUID, clientID string) Message {
		t.Helper()
		request := group
		request.ConversationID, request.ClientMessageID = conversationID, clientID
		message, created, err := sender.Send(ctx, request)
		if err != nil || !created {
			t.Fatalf("send %q: created = %t, error = %v", clientID, created, err)
		}
		return message
	}
	before := send(group.ConversationID, "before late commit")

	// Hold the first message in the direct conversation after its delivery row
	// has a queue key, while a later key in another conversation can commit.
	late, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer late.Rollback(ctx)
	sequence, createdAt, err := AllocateMessageSequence(ctx, late, directID)
	if err != nil {
		t.Fatal(err)
	}
	var lateID uuid.UUID
	if err := late.QueryRow(ctx, `INSERT INTO messages (conversation_id, sender_id, client_message_id, sequence, created_at, ciphertext, nonce, encryption_key_version)
		SELECT $1, sender_id, 'late commit', $2, $3, ciphertext, nonce, encryption_key_version FROM messages WHERE id = $4 RETURNING id`, directID, sequence, createdAt, before.ID).Scan(&lateID); err != nil {
		t.Fatalf("insert late message: %v", err)
	}
	if _, err := late.Exec(ctx, `INSERT INTO message_delivery (message_id, device_id) VALUES ($1, $2)`, lateID, deviceID); err != nil {
		t.Fatalf("queue late message: %v", err)
	}
	after := send(group.ConversationID, "higher committed key")
	delivery := NewDeliveryRepository(db, key)
	first, err := delivery.PendingIDs(ctx, deviceID, PendingCursor{}, 2)
	if err != nil || first.Done || !slices.Equal(first.IDs, []uuid.UUID{before.ID, after.ID}) {
		t.Fatalf("first page = %+v, %v, want %s then %s", first, err, before.ID, after.ID)
	}
	for _, id := range first.IDs {
		done, err := delivery.AdmitPending(ctx, deviceID, id, func(message Message) bool { return message.ID == id })
		if err != nil || !done {
			t.Fatalf("admit %s: done = %t, error = %v", id, done, err)
		}
	}
	if err := late.Commit(ctx); err != nil {
		t.Fatalf("commit late message: %v", err)
	}
	successor := send(directID, "after late commit")

	continued, err := delivery.PendingIDs(ctx, deviceID, first.Next, 2)
	if err != nil || !continued.Done || len(continued.IDs) != 0 {
		t.Fatalf("continuation = %+v, %v, want a finished pass without %s", continued, err, successor.ID)
	}
	catchUp, err := delivery.PendingIDs(ctx, deviceID, PendingCursor{}, 2)
	if err != nil || !slices.Equal(catchUp.IDs, []uuid.UUID{lateID, successor.ID}) {
		t.Fatalf("catch-up = %+v, %v, want %s then %s", catchUp, err, lateID, successor.ID)
	}
}
