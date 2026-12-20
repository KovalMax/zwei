package httptransport

import (
	"encoding/json"
	"errors"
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

func TestMutationInput(t *testing.T) {
	for _, body := range []string{
		`{"revision":1,"body":"","mentions":[]}`,
		`{"revision":0,"body":"valid","mentions":[]}`,
		`{"revision":1,"body":"valid","mentions":[],"body_format":"html"}`,
		`{"revision":1,"body":"valid","mentions":[],"reply_to_message_id":null}`,
		`{"revision":1,"body":"valid","mentions":[]} {}`,
		`{"revision":1,"body":"valid","mentions":[{"user_id":"` + uuid.NewString() + `","start":0,"end":5}]}`,
	} {
		if _, ok := decodeMutation(strings.NewReader(body), false); ok {
			t.Fatalf("accepted %s", body)
		}
	}
	if _, ok := decodeMutation(strings.NewReader(`{"revision":1,"body":"replacement"}`), true); ok {
		t.Fatal("delete accepted replacement")
	}
}

func TestMessageChangesIntegration(t *testing.T) {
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
	author, peer, device := uuid.New(), uuid.New(), uuid.New()
	users := []uuid.UUID{author, peer}
	defer exec(`DELETE FROM users WHERE id=ANY($1)`, users)
	for _, id := range users {
		exec(`INSERT INTO users(id,email,password_hash,display_name,kyc_status,email_verified_at,retention_period)
			VALUES ($1,$2,'x','Member',1,now(),'30d')`, id, id.String()+"@test.invalid")
	}
	exec(`INSERT INTO devices(id,user_id,client_device_id) VALUES ($1,$2,'peer')`, device, peer)
	const key = "message-change-test"
	repo := postgres.NewConversationRepository(db, key)
	group, err := repo.CreateGroup(ctx, author, "Group", []uuid.UUID{peer})
	check(err)
	defer exec(`DELETE FROM conversations WHERE id=$1`, group.ID)
	sender := messaging.NewSender(db, key)
	req := messaging.SendRequest{SenderID: author, ConversationID: group.ID, ClientMessageID: "first", Body: "first", ContentType: "text"}
	first, _, err := sender.Send(ctx, req)
	check(err)
	req.ReplyToMessageID = &first.ID
	req.ClientMessageID = "second"
	req.Body = "original"
	original, _, err := sender.Send(ctx, req)
	check(err)
	if original.Revision != 1 || original.ExpiresAt == nil {
		t.Fatal("missing initial metadata")
	}
	const secret = "0123456789abcdef0123456789abcdef"
	history := postgres.NewHistoryRepository(db, key)
	h := &Handler{history: history, changes: repo, limiter: &testRequestLimiter{allowed: true}, sessions: sharedauth.NewSessionValidator(rateLimitSessionReader{}, []byte(secret))}
	mux := http.NewServeMux()
	h.Register(mux)
	base := "/api/chat/conversations/" + group.ID.String()
	path := "/messages/" + original.ID.String()
	request := func(user uuid.UUID, suffix, body string, status int) string {
		t.Helper()
		token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{
			BrowserID: uuid.NewString(), BrowserGeneration: uuid.NewString(), SessionVersion: 7,
			RegisteredClaims: jwt.RegisteredClaims{Subject: user.String(), ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute))},
		}).SignedString([]byte(secret))
		check(err)
		method := "POST"
		if body == "" {
			method = "GET"
		}
		r := httptest.NewRequest(method, base+suffix, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
		return w.Body.String()
	}
	request(peer, "/changes?after=-1", "", 400)
	request(peer, "/changes?after=0&after=1", "", 400)
	if raw := request(peer, "/changes?after=0", "", 200); !strings.Contains(raw, `"changes":[]`) {
		t.Fatal(raw)
	}
	edit := `{"revision":1,"body":"  @peer edited ","body_format":"basic_v1","mentions":[{"user_id":"` + peer.String() + `","start":2,"end":7}]}`
	request(peer, path+"/edit", edit, 404)
	request(author, path+"/edit", strings.Replace(edit, peer.String(), uuid.NewString(), 1), 400)
	var edited conversation.Message
	check(json.Unmarshal([]byte(request(author, path+"/edit", edit, 200)), &edited))
	if edited.Revision != 2 || edited.EditedAt == nil || edited.Body != "@peer edited" || edited.BodyFormat != "basic_v1" ||
		edited.ReplyToMessageID == nil || *edited.ReplyToMessageID != first.ID || !edited.CreatedAt.Equal(original.CreatedAt) ||
		edited.ExpiresAt == nil || !edited.ExpiresAt.Equal(*original.ExpiresAt) || len(edited.Mentions) != 1 || edited.Mentions[0].Start != 0 {
		t.Fatal("invalid edit")
	}
	request(author, path+"/edit", edit, 409)
	retry, created, err := sender.Send(ctx, req)
	check(err)
	if created || retry.Revision != 2 || retry.Body != edited.Body || len(retry.Mentions) != 1 {
		t.Fatal("retry lost edit")
	}
	request(author, path+"/delete", `{"revision":1}`, 409)
	request(author, path+"/delete", `{"revision":2}`, 200)
	request(author, path+"/delete", `{"revision":3}`, 403)
	request(author, path+"/edit", strings.Replace(edit, `"revision":1`, `"revision":3`, 1), 403)
	for _, suffix := range []string{path, "/messages", "/changes?after=0"} {
		raw := request(peer, suffix, "", 200)
		if !strings.Contains(raw, `"body":"Message deleted"`) || strings.Contains(raw, "original") || strings.Contains(raw, "@peer") ||
			strings.Contains(raw, `"mentions"`) || strings.Contains(raw, `"body_format"`) || !strings.Contains(raw, `"revision":3`) {
			t.Fatal(raw)
		}
	}
	page, err := repo.Changes(ctx, peer, group.ID, 0)
	check(err)
	if len(page.Messages) != 1 || page.Next != 2 || page.More || page.Messages[0].DeletedAt == nil {
		t.Fatal("changes did not coalesce")
	}
	retry, created, err = sender.Send(ctx, req)
	check(err)
	if created || retry.Revision != 3 || retry.Body != "Message deleted" || len(retry.Mentions) != 0 || retry.DeletedAt == nil {
		t.Fatal("retry exposed deleted message")
	}
	delivery := messaging.NewDeliveryRepository(db, key)
	visible, err := delivery.MessageVisibleTo(ctx, original.ID, []uuid.UUID{peer})
	check(err)
	if len(visible) != 0 {
		t.Fatal("delayed creation exposed original")
	}
	check(delivery.MarkDelivered(ctx, device, []uuid.UUID{original.ID}))
	pending, err := delivery.Pending(ctx, device, 10)
	check(err)
	if len(pending) != 2 || pending[1].Body != "Message deleted" || pending[1].Revision != 3 || pending[1].DeletedAt == nil {
		t.Fatal("invalid replay")
	}
	req.ReplyToMessageID = &original.ID
	req.ClientMessageID = "third"
	if _, _, err := sender.Send(ctx, req); !errors.Is(err, messaging.ErrInvalidReply) {
		t.Fatalf("reply to deleted: %v", err)
	}
	var intents int
	check(db.QueryRow(ctx, `SELECT count(*) FROM message_push_outbox WHERE conversation_id=$1`, group.ID).Scan(&intents))
	if intents != 2 {
		t.Fatalf("%d push intents", intents)
	}

	// Competing requests with one expected revision must have exactly one winner.
	outcomes := make(chan error, 2)
	for _, remove := range []bool{false, true} {
		go func() {
			_, err := repo.MutateMessage(ctx, author, group.ID, first.ID, conversation.Mutation{Revision: 1, Delete: remove, Body: "race"})
			outcomes <- err
		}()
	}
	a, b := <-outcomes, <-outcomes
	if !(a == nil && errors.Is(b, conversation.ErrStaleMessage) || b == nil && errors.Is(a, conversation.ErrStaleMessage)) {
		t.Fatalf("race: %v, %v", a, b)
	}
	page, err = repo.Changes(ctx, peer, group.ID, 2)
	check(err)
	if len(page.Messages) != 1 || page.Messages[0].ID != first.ID || page.Next != 3 {
		t.Fatal("lost change")
	}
	// Authorization must be based on current visibility, even for the author.
	exec(`UPDATE conversation_members SET visible_from_sequence=$3 WHERE conversation_id=$1 AND user_id=$2`, group.ID, author, original.Sequence+1)
	request(author, path+"/delete", `{"revision":3}`, 404)
	if _, _, err := sender.Send(ctx, messaging.SendRequest{SenderID: author, ConversationID: group.ID, ClientMessageID: "second", Body: "original", ContentType: "text", ReplyToMessageID: &first.ID}); !errors.Is(err, messaging.ErrMessageExpired) {
		t.Fatalf("hidden duplicate: %v", err)
	}
	exec(`UPDATE conversation_members SET visible_from_sequence=1 WHERE conversation_id=$1 AND user_id=$2`, group.ID, author)
	exec(`UPDATE messages SET expires_at=now() WHERE id=$1`, original.ID)
	request(author, path+"/delete", `{"revision":3}`, 404)
	exec(`UPDATE conversation_members SET visible_from_sequence=$3 WHERE conversation_id=$1 AND user_id=$2`, group.ID, peer, original.Sequence)
	if raw := request(peer, "/changes?after=0", "", 200); !strings.Contains(raw, `"changes":[]`) {
		t.Fatal(raw)
	}
	exec(`UPDATE conversation_members SET active=false,left_at=now() WHERE conversation_id=$1 AND user_id=$2`, group.ID, peer)
	request(peer, "/changes?after=0", "", 404)
}
