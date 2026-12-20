package httptransport

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/chat/internal/domain/conversation"
	"github.com/KovalMax/zwei/services/chat/internal/persistence/postgres"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

func TestMessageReceiptsIntegration(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL")
	}
	ctx := t.Context()
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	users := []uuid.UUID{a, b, c}
	defer exec(`DELETE FROM users WHERE id=ANY($1)`, users)
	for _, user := range users {
		exec(`INSERT INTO users(id,email,password_hash,display_name,kyc_status,email_verified_at)
		      VALUES ($1,$2,'x','Member',1,now())`, user, user.String()+"@test.invalid")
	}
	repo := postgres.NewConversationRepository(db, "receipt-test")
	group, err := repo.CreateGroup(ctx, a, "Group", users[1:])
	if err != nil {
		t.Fatal(err)
	}
	defer exec(`DELETE FROM conversations WHERE id=$1`, group.ID)
	da, dbOld, dbNew := uuid.New(), uuid.New(), uuid.New()
	exec(`INSERT INTO devices(id,user_id,client_device_id) VALUES ($1,$2,'a'),($3,$4,'old')`, da, a, dbOld, b)
	message, _, err := messaging.NewSender(db, "receipt-test").Send(ctx, messaging.SendRequest{
		SenderID: a, ConversationID: group.ID, ClientMessageID: "original", Body: "body", ContentType: "text",
	})
	if err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE message_delivery SET delivered_at=now() WHERE message_id=$1`, message.ID)
	exec(`INSERT INTO devices(id,user_id,client_device_id) VALUES ($1,$2,'new')`, dbNew, b)
	exec(`DELETE FROM user_read_cursors WHERE user_id=$1 AND conversation_id=$2`, c, group.ID)
	const secret = "0123456789abcdef0123456789abcdef"
	h := &Handler{receipts: repo, limiter: &testRequestLimiter{allowed: true}, sessions: sharedauth.NewSessionValidator(rateLimitSessionReader{}, []byte(secret))}
	mux := http.NewServeMux()
	h.Register(mux)
	base := "/api/chat/conversations/" + group.ID.String()
	request := func(user, device uuid.UUID, body string, status int) string {
		t.Helper()
		token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{
			BrowserID: uuid.NewString(), BrowserGeneration: uuid.NewString(), DeviceID: device.String(), SessionVersion: 7,
			RegisteredClaims: jwt.RegisteredClaims{Subject: user.String(), ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute))},
		}).SignedString([]byte(secret))
		if err != nil {
			t.Fatal(err)
		}
		method, path := "POST", base+"/receipts"
		if body == "" {
			method, path = "GET", base+"/messages/"+message.ID.String()+"/receipts"
		}
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
		return strings.TrimSpace(w.Body.String())
	}
	id := `"` + message.ID.String() + `"`
	batch := `{"received":[` + id + `,` + id + `],"sent":[` + id + `]}`
	empty := `{"delivered":[]}`
	request(b, dbNew, "", 404)
	request(b, da, batch, 404)
	request(b, dbNew, batch+`{}`, 400)
	request(b, dbNew, `{"received":[`+strings.Repeat(id+",", 100)+id+`],"sent":[]}`, 400)
	if got := request(a, da, batch, 200); got != empty {
		t.Fatal(got)
	}
	check := func(read, delivered bool) {
		t.Helper()
		raw := request(a, da, "", 200)
		var details struct {
			Members []memberReceipt `json:"members"`
		}
		if json.Unmarshal([]byte(raw), &details) != nil || len(details.Members) != 2 || strings.Contains(raw, "device") {
			t.Fatal(raw)
		}
		byID := map[uuid.UUID]memberReceipt{}
		for _, member := range details.Members {
			byID[member.UserID] = member
		}
		if byID[b].Read == nil || *byID[b].Read != read || byID[b].Delivered != delivered ||
			byID[c].UserID != c || byID[c].Read != nil || byID[c].Delivered {
			t.Fatal(raw)
		}
	}
	check(false, false)
	for range 2 {
		if got := request(b, dbNew, batch, 200); got != empty {
			t.Fatal(got)
		}
	}
	check(false, true)
	// A tombstone is not proof of receipt of the original. Existing
	// confirmations survive deletion, but a new recipient cannot confirm it.
	if _, err := repo.MutateMessage(ctx, a, group.ID, message.ID, conversation.Mutation{Revision: 1, Delete: true}); err != nil {
		t.Fatal(err)
	}
	dc := uuid.New()
	exec(`INSERT INTO devices(id,user_id,client_device_id) VALUES ($1,$2,'late')`, dc, c)
	for range 2 {
		request(c, dc, batch, 200)
		request(b, dbNew, batch, 200)
		check(false, true)
	}
	exec(`UPDATE devices SET revoked_at=now() WHERE id=$1`, dbNew)
	request(b, dbNew, batch, 404)
	exec(`UPDATE user_read_cursors SET last_read_sequence=$1 WHERE user_id=$2 AND conversation_id=$3`, message.Sequence, b, group.ID)
	check(true, true)
	if got := request(a, da, batch, 200); got != `{"delivered":[`+id+`]}` {
		t.Fatal(got)
	}
	exec(`UPDATE conversation_members SET active=false,left_at=now() WHERE conversation_id=$1 AND user_id=$2`, group.ID, b)
	request(b, dbOld, batch, 404)
	if got := request(a, da, batch, 200); got != empty {
		t.Fatal(got)
	}
	exec(`UPDATE conversation_members SET active=true,left_at=NULL,visible_from_sequence=$3 WHERE conversation_id=$1 AND user_id=$2`, group.ID, b, message.Sequence+1)
	if got := request(a, da, "", 200); strings.Contains(got, b.String()) {
		t.Fatal(got)
	}
	if got := request(a, da, batch, 200); got != empty {
		t.Fatal(got)
	}
	exec(`UPDATE messages SET expires_at=now()-interval '1 second' WHERE id=$1`, message.ID)
	request(a, da, "", 404)
}
