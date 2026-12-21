package postgres

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/chat/internal/domain/conversation"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

func TestChangePagesAndMutationPolicy(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL")
	}
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := pgxpool.New(ctx, url)
	check(err)
	defer db.Close()
	exec := func(query string, args ...any) { t.Helper(); _, err := db.Exec(ctx, query, args...); check(err) }
	author, peer := uuid.New(), uuid.New()
	users := []uuid.UUID{author, peer}
	defer exec(`DELETE FROM users WHERE id=ANY($1)`, users)
	for _, id := range users {
		exec(`INSERT INTO users(id,email,password_hash,display_name,kyc_status,email_verified_at)
			VALUES ($1,$2,'x','Member',1,now())`, id, id.String()+"@test.invalid")
	}
	const key = "pages"
	repo := NewConversationRepository(db, key)
	direct, err := repo.Create(ctx, author, peer)
	check(err)
	defer exec(`DELETE FROM conversations WHERE id=$1`, direct.ID)
	sender := messaging.NewSender(db, key)
	send := func() uuid.UUID {
		t.Helper()
		message, _, err := sender.Send(ctx, messaging.SendRequest{SenderID: author, ConversationID: direct.ID, ClientMessageID: uuid.NewString(), Body: "first", ContentType: "text"})
		check(err)
		return message.ID
	}
	change := func(id uuid.UUID, revision int64, remove bool) error {
		_, err := repo.MutateMessage(ctx, author, direct.ID, id, conversation.Mutation{Revision: revision, Delete: remove, Body: "edited"})
		return err
	}
	id := send()
	exec(`UPDATE messages SET created_at=now()-interval '15 minutes' WHERE id=$1`, id)
	if !errors.Is(change(id, 1, false), conversation.ErrMutationClosed) {
		t.Fatal("late edit allowed")
	}
	exec(`UPDATE messages SET created_at=now()-interval '24 hours' WHERE id=$1`, id)
	if !errors.Is(change(id, 1, true), conversation.ErrMutationClosed) {
		t.Fatal("late delete allowed")
	}
	exec(`UPDATE messages SET created_at=now(),content_type='sticker' WHERE id=$1`, id)
	if !errors.Is(change(id, 1, false), conversation.ErrMessageUnavailable) {
		t.Fatal("sticker allowed")
	}
	exec(`UPDATE messages SET kind='system',content_type='text' WHERE id=$1`, id)
	if !errors.Is(change(id, 1, true), conversation.ErrMessageUnavailable) {
		t.Fatal("system allowed")
	}
	ids := make([]uuid.UUID, changePageSize+1)
	exec(`UPDATE user_read_cursors SET last_read_sequence=1 WHERE user_id=$1 AND conversation_id=$2`, peer, direct.ID)
	snapshot, err := repo.HistorySnapshot(ctx, author, direct.ID)
	check(err)
	if snapshot.Watermark != 0 || !strings.Contains(string(snapshot.Cursors), peer.String()) || strings.Contains(string(snapshot.Cursors), author.String()) {
		t.Fatalf("invalid initial history snapshot: %+v", snapshot)
	}
	if _, err := repo.HistorySnapshot(ctx, uuid.New(), direct.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unauthorized snapshot: %v", err)
	}
	for i := range ids {
		ids[i] = send()
		check(change(ids[i], 1, false))
	}
	latest, err := repo.HistorySnapshot(ctx, peer, direct.ID)
	check(err)
	if latest.Watermark != int64(len(ids)) {
		t.Fatalf("unexpected watermark: %d", latest.Watermark)
	}
	first, err := repo.Changes(ctx, peer, direct.ID, snapshot.Watermark)
	check(err)
	if len(first.Messages) != changePageSize || first.Next != changePageSize || !first.More {
		t.Fatal("invalid first page")
	}
	// A row updated after its first page has been consumed must reappear.
	check(change(ids[0], 2, true))
	second, err := repo.Changes(ctx, peer, direct.ID, first.Next)
	check(err)
	if len(second.Messages) != 2 || second.Messages[0].ID != ids[changePageSize] ||
		second.Messages[1].ID != ids[0] || second.Messages[1].Revision != 3 || second.More || second.Next != changePageSize+2 {
		t.Fatal("invalid continuation")
	}
	end, err := repo.Changes(ctx, peer, direct.ID, second.Next)
	check(err)
	if end.Messages == nil || len(end.Messages) != 0 || end.Next != second.Next || end.More {
		t.Fatal("empty page lost cursor")
	}
}
