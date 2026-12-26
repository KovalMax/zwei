package postgres

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/chat/internal/application"
	"github.com/KovalMax/zwei/services/chat/internal/domain/conversation"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

const unreadTestKey = "unread-integration-test"

func TestDirectUnreadProjectionWhenSoleMessageExpires(t *testing.T) {
	ctx, db, users := newUnreadTestUsers(t, 2)
	author, reader := users[0], users[1]
	repo := NewConversationRepository(db, unreadTestKey)
	direct, err := repo.Create(ctx, author, reader)
	if err != nil {
		t.Fatal(err)
	}
	sender := messaging.NewSender(db, unreadTestKey)
	message := sendUnreadTestMessage(t, ctx, sender, author, direct.ID)
	assertDirectUnread(t, ctx, repo, reader, direct.ID, false, 1)
	expireUnreadTestMessages(t, ctx, db, message.ID)
	assertDirectUnread(t, ctx, repo, reader, direct.ID, false, 0)
	history, _, err := NewHistoryRepository(db, unreadTestKey).List(ctx, reader, direct.ID, 0, 10)
	if err != nil || len(history) != 0 {
		t.Fatalf("expired-only history count=%d, err=%v; want zero", len(history), err)
	}

	if err := repo.SetArchived(ctx, reader, direct.ID, true); err != nil {
		t.Fatal(err)
	}
	assertDirectUnread(t, ctx, repo, reader, direct.ID, true, 0)
	assertStoredUnread(t, ctx, db, reader, direct.ID, 1)
}

func TestDirectUnreadProjectionOnlyDeductsEligibleExpiredRows(t *testing.T) {
	ctx, db, users := newUnreadTestUsers(t, 2)
	author, reader := users[0], users[1]
	repo := NewConversationRepository(db, unreadTestKey)
	direct, err := repo.Create(ctx, author, reader)
	if err != nil {
		t.Fatal(err)
	}
	sender := messaging.NewSender(db, unreadTestKey)
	read := sendUnreadTestMessage(t, ctx, sender, author, direct.ID)
	expired := sendUnreadTestMessage(t, ctx, sender, author, direct.ID)
	tombstone := sendUnreadTestMessage(t, ctx, sender, author, direct.ID)
	permanent := sendUnreadTestMessage(t, ctx, sender, author, direct.ID)
	own := sendUnreadTestMessage(t, ctx, sender, reader, direct.ID)
	if _, err := repo.MutateMessage(ctx, author, direct.ID, tombstone.ID, conversation.Mutation{
		Revision: tombstone.Revision, Delete: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `UPDATE messages SET expires_at = NULL WHERE id = $1`, permanent.ID); err != nil {
		t.Fatal(err)
	}
	// Realtime has already advanced past the first incoming message.
	if _, err := db.Exec(ctx, `UPDATE user_read_cursors SET last_read_sequence = $3, unread_count = 3
		WHERE user_id = $1 AND conversation_id = $2`, reader, direct.ID, read.Sequence); err != nil {
		t.Fatal(err)
	}
	assertDirectUnread(t, ctx, repo, reader, direct.ID, false, 3)

	expireUnreadTestMessages(t, ctx, db, read.ID, expired.ID, own.ID)
	assertDirectUnread(t, ctx, repo, reader, direct.ID, false, 2)
	assertStoredUnread(t, ctx, db, reader, direct.ID, 3)
	if err := repo.SetArchived(ctx, reader, direct.ID, true); err != nil {
		t.Fatal(err)
	}
	assertDirectUnread(t, ctx, repo, reader, direct.ID, true, 2)

	// Model a later cleanup accounting for the deleted row in the same statement.
	if _, err := db.Exec(ctx, `WITH removed AS (
		DELETE FROM messages WHERE id = $3 AND conversation_id = $2 RETURNING 1
	)
	UPDATE user_read_cursors SET unread_count = unread_count - (SELECT count(*) FROM removed)
	WHERE user_id = $1 AND conversation_id = $2`, reader, direct.ID, expired.ID); err != nil {
		t.Fatal(err)
	}
	assertDirectUnread(t, ctx, repo, reader, direct.ID, true, 2)
	assertStoredUnread(t, ctx, db, reader, direct.ID, 2)
}

func TestGroupUnreadProjectionAcrossMembershipAndArchive(t *testing.T) {
	ctx, db, users := newUnreadTestUsers(t, 3)
	owner, founding, returning := users[0], users[1], users[2]
	repo := NewConversationRepository(db, unreadTestKey)
	group, err := repo.CreateGroup(ctx, owner, "Unread group", []uuid.UUID{founding})
	if err != nil {
		t.Fatal(err)
	}
	sender := messaging.NewSender(db, unreadTestKey)
	beforeJoin := sendUnreadTestMessage(t, ctx, sender, owner, group.ID)
	foundersOwn := sendUnreadTestMessage(t, ctx, sender, founding, group.ID)
	if _, err := repo.AddMember(ctx, owner, group.ID, returning); err != nil {
		t.Fatal(err)
	}
	beforeLeave := sendUnreadTestMessage(t, ctx, sender, owner, group.ID)
	assertGroupUnread(t, ctx, repo, founding, group.ID, false, 3)
	assertGroupUnread(t, ctx, repo, returning, group.ID, false, 2)

	expireUnreadTestMessages(t, ctx, db, beforeJoin.ID, foundersOwn.ID)
	assertGroupUnread(t, ctx, repo, founding, group.ID, false, 2)
	assertGroupUnread(t, ctx, repo, returning, group.ID, false, 2)
	if _, err := repo.RemoveMember(ctx, owner, group.ID, returning); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.GetGroup(ctx, returning, group.ID); !errors.Is(err, application.ErrNotFound) {
		t.Fatalf("get group as inactive member: %v; want not found", err)
	}
	page, err := repo.ListGroupsPage(ctx, returning, 1, false, nil)
	if err != nil || len(page.Items) != 0 {
		t.Fatalf("group page as inactive member = %+v, %v; want empty", page, err)
	}
	whileAway := sendUnreadTestMessage(t, ctx, sender, owner, group.ID)
	if _, err := repo.AddMember(ctx, owner, group.ID, returning); err != nil {
		t.Fatal(err)
	}
	assertGroupUnread(t, ctx, repo, returning, group.ID, false, 1)

	afterReturn := sendUnreadTestMessage(t, ctx, sender, owner, group.ID)
	returningOwn := sendUnreadTestMessage(t, ctx, sender, returning, group.ID)
	if err := repo.SetArchived(ctx, returning, group.ID, true); err != nil {
		t.Fatal(err)
	}
	expireUnreadTestMessages(t, ctx, db, beforeLeave.ID, whileAway.ID, afterReturn.ID, returningOwn.ID)
	// The join event is the only currently visible incoming row after rejoining.
	assertGroupUnread(t, ctx, repo, returning, group.ID, true, 1)
	assertStoredUnread(t, ctx, db, returning, group.ID, 2)
	// The founding member sees all three membership events.
	assertGroupUnread(t, ctx, repo, founding, group.ID, false, 3)
	assertStoredUnread(t, ctx, db, founding, group.ID, 8)
}

func assertDirectUnread(t *testing.T, ctx context.Context, repo *Repository, reader, conversationID uuid.UUID, archived bool, want int64) {
	t.Helper()
	items, err := repo.ListDirect(ctx, reader, archived)
	if err != nil || len(items) != 1 || items[0].ID != conversationID || items[0].UnreadCount != want {
		t.Errorf("direct list (archived=%v) = %+v, %v; want one conversation with %d unread", archived, items, err, want)
	}
}

func assertGroupUnread(t *testing.T, ctx context.Context, repo *Repository, reader, groupID uuid.UUID, archived bool, want int64) {
	t.Helper()
	group, err := repo.GetGroup(ctx, reader, groupID)
	if err != nil || group.ID != groupID || group.UnreadCount != want || len(group.Members) != 3 {
		t.Errorf("group details = %+v, %v; want %d unread and three members", group, err, want)
	}
	page, err := repo.ListGroupsPage(ctx, reader, 1, archived, nil)
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != groupID || page.Items[0].UnreadCount != want ||
		len(page.Items[0].Members) != 3 || page.NextCursor != nil {
		t.Errorf("group page (archived=%v) = %+v, %v; want %d unread and three members", archived, page, err, want)
	}
}

func assertStoredUnread(t *testing.T, ctx context.Context, db *pgxpool.Pool, reader, conversationID uuid.UUID, want int64) {
	t.Helper()
	var stored int64
	if err := db.QueryRow(ctx, `SELECT unread_count FROM user_read_cursors WHERE user_id = $1 AND conversation_id = $2`,
		reader, conversationID).Scan(&stored); err != nil || stored != want {
		t.Errorf("stored unread = %d, %v; want %d", stored, err, want)
	}
}

func newUnreadTestUsers(t *testing.T, count int) (context.Context, *pgxpool.Pool, []uuid.UUID) {
	t.Helper()
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	t.Cleanup(cancel)
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)

	users := make([]uuid.UUID, count)
	for i := range users {
		users[i] = uuid.New()
	}
	if _, err := db.Exec(ctx, `INSERT INTO users (id, email, password_hash, display_name, kyc_status, email_verified_at, retention_period)
		SELECT id, id::text || '@unread.test.invalid', 'integration', 'Unread test', 1, now(), '30d'
		FROM unnest($1::uuid[]) AS u(id)`, users); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		const fixtureConversations = ` FROM conversations WHERE user_low_id = ANY($1) OR user_high_id = ANY($1) OR owner_id = ANY($1)`
		for _, query := range []string{
			`DELETE FROM outbox_events WHERE payload->>'conversation_id' IN (SELECT id::text` + fixtureConversations + `)`,
			`DELETE` + fixtureConversations,
			`DELETE FROM users WHERE id = ANY($1)`,
		} {
			if _, err := db.Exec(ctx, query, users); err != nil {
				t.Errorf("clean up unread fixture: %v", err)
			}
		}
	})
	return ctx, db, users
}

func sendUnreadTestMessage(t *testing.T, ctx context.Context, sender *messaging.Sender, userID, conversationID uuid.UUID) messaging.Message {
	t.Helper()
	message, created, err := sender.Send(ctx, messaging.SendRequest{
		SenderID: userID, ConversationID: conversationID, ClientMessageID: uuid.NewString(),
		Body: "unread test message", ContentType: "text",
	})
	if err != nil || !created {
		t.Fatalf("send fixture: created=%t, err=%v", created, err)
	}
	return message
}

func expireUnreadTestMessages(t *testing.T, ctx context.Context, db *pgxpool.Pool, ids ...uuid.UUID) {
	t.Helper()
	if _, err := db.Exec(ctx, `UPDATE messages SET expires_at = now() - interval '1 second' WHERE id = ANY($1)`, ids); err != nil {
		t.Fatalf("expire messages: %v", err)
	}
}
