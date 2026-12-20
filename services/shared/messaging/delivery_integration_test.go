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
