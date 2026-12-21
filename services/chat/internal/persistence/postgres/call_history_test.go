package postgres

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/chat/internal/domain/callhistory"
)

func TestCallProjectionReplayAndLateMiss(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL for PostgreSQL integration")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	a, b := uuid.New(), uuid.New()
	defer db.Exec(ctx, `DELETE FROM users WHERE id = ANY($1)`, []uuid.UUID{a, b})
	for _, id := range []uuid.UUID{a, b} {
		if _, err := db.Exec(ctx, `INSERT INTO users (id,email,password_hash,display_name,kyc_status,email_verified_at)
			VALUES ($1,$2,'integration','Calls',1,now())`, id, id.String()+"@integration.test"); err != nil {
			t.Fatal(err)
		}
	}
	repo := NewConversationRepository(db, "integration")
	conversation, err := repo.Create(ctx, a, b)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Exec(ctx, `DELETE FROM conversations WHERE id = $1`, conversation.ID)
	call := callhistory.FinalCall{
		ID: uuid.New(), ConversationID: conversation.ID, StarterID: a, Retention: "30d",
		Outcome: callhistory.Unanswered, Members: make(map[uuid.UUID]callhistory.Member),
	}
	for _, id := range []uuid.UUID{a, b} {
		var joined time.Time
		if err := db.QueryRow(ctx, `SELECT joined_at, now() FROM conversation_members WHERE conversation_id=$1 AND user_id=$2`,
			conversation.ID, id).Scan(&joined, &call.StartedAt); err != nil {
			t.Fatal(err)
		}
		call.Members[id] = callhistory.Member{JoinedAt: joined, Invited: id == b}
	}
	call.EndedAt = call.StartedAt.Add(30 * time.Second)
	record := func() {
		t.Helper()
		if err := repo.RecordCall(ctx, call); err != nil {
			t.Fatal(err)
		}
	}
	empty, err := repo.PrepareCallAcknowledgement(ctx, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	record()
	if err := repo.AcknowledgeCalls(ctx, b, nil, empty); err != nil {
		t.Fatal(err)
	}
	if n, err := repo.PendingCalls(ctx, b); err != nil || n != 1 {
		t.Fatalf("empty retry: %d %v", n, err)
	}
	op, err := repo.PrepareCallAcknowledgement(ctx, b, &conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	global, err := repo.PrepareCallAcknowledgement(ctx, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	// No ACK reached the server before this second projection.
	call.ID = uuid.New()
	record()
	results := make(chan error, 6)
	for range cap(results) {
		go func() { results <- repo.AcknowledgeCalls(ctx, b, &conversation.ID, op) }()
	}
	for range cap(results) {
		if err := <-results; err != nil {
			t.Error(err)
		}
	}
	record()
	if err := repo.AcknowledgeCalls(ctx, b, nil, global); err != nil {
		t.Fatal(err)
	}
	if err := repo.AcknowledgeCalls(ctx, b, &conversation.ID, op); err != nil {
		t.Fatal(err)
	}
	if err := repo.AcknowledgeCalls(ctx, b, nil, op); err != callhistory.ErrInvalidOperation {
		t.Fatalf("scope: %v", err)
	}
	if err := repo.AcknowledgeCalls(ctx, a, nil, global); err != callhistory.ErrInvalidOperation {
		t.Fatalf("account: %v", err)
	}
	var total, pending int
	items, err := repo.ListCalls(ctx, b, &conversation.ID, callhistory.Cursor{})
	if err != nil || len(items) != 2 || !items[0].Missed {
		t.Fatalf("history: %v %v", items, err)
	}
	older, err := repo.ListCalls(ctx, b, nil, callhistory.Cursor{StartedAt: items[0].StartedAt, ID: items[0].ID})
	if err != nil || len(older) != 1 || older[0].ID != items[1].ID {
		t.Fatalf("keyset: %v %v", older, err)
	}
	if n, err := repo.PendingCalls(ctx, b); err != nil || n != 1 {
		t.Fatalf("badge: %d %v", n, err)
	}
	if err := db.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE acknowledged_at IS NULL)
		FROM call_history_users WHERE user_id=$1 AND missed`, b).Scan(&total, &pending); err != nil || total != 2 || pending != 1 {
		t.Fatalf("total=%d pending=%d err=%v", total, pending, err)
	}
	call.ID = uuid.New()
	call.StartedAt = call.StartedAt.Add(time.Minute)
	call.EndedAt = call.EndedAt.Add(time.Minute)
	record()
	if err := repo.AcknowledgeCalls(ctx, b, &conversation.ID, op); err != nil {
		t.Fatal(err)
	}
	if n, err := repo.PendingCalls(ctx, b); err != nil || n != 2 {
		t.Fatalf("lost response retry: %d %v", n, err)
	}
	if _, err := db.Exec(ctx, `UPDATE conversation_members SET joined_at=joined_at+interval '1 second' WHERE user_id=$1 AND conversation_id=$2`, b, conversation.ID); err != nil {
		t.Fatal(err)
	}
	if visible, err := repo.ListCalls(ctx, b, nil, callhistory.Cursor{}); err != nil || len(visible) != 0 {
		t.Fatalf("rejoined account saw earlier epoch: %v %v", visible, err)
	}
	if n, err := repo.PendingCalls(ctx, b); err != nil || n != 0 {
		t.Fatalf("rejoined account badge: %d %v", n, err)
	}
	if _, err := db.Exec(ctx, `DELETE FROM call_history WHERE conversation_id=$1`, conversation.ID); err != nil {
		t.Fatal(err)
	}
	call.StartedAt = call.StartedAt.Add(-31 * 24 * time.Hour)
	call.EndedAt = call.StartedAt.Add(30 * time.Second)
	for id, member := range call.Members {
		member.JoinedAt = call.StartedAt
		call.Members[id] = member
	}
	record()
	if err := db.QueryRow(ctx, `SELECT count(*) FROM call_history WHERE conversation_id=$1`, conversation.ID).Scan(&total); err != nil || total != 0 {
		t.Fatalf("expired replay inserted %d rows: %v", total, err)
	}
}
