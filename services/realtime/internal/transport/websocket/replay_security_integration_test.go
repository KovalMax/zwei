package websockettransport

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	sharedmessage "github.com/KovalMax/zwei/services/shared/message"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

type observedReplay struct {
	*messaging.DeliveryRepository
	blocked chan uuid.UUID
}

func (r *observedReplay) AdmitPending(ctx context.Context, device, id uuid.UUID, try func(messaging.Message) bool) (bool, error) {
	done, err := r.DeliveryRepository.AdmitPending(ctx, device, id, try)
	if !done && err == nil {
		select {
		case r.blocked <- id:
		case <-ctx.Done():
		}
	}
	return done, err
}

func TestReplayReauthorizesAfterBackpressure(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL")
	}
	db, err := pgxpool.New(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, scenario := range []string{"deleted", "removed", "expired", "revoked"} {
		t.Run(scenario, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			exec := func(query string, args ...any) { t.Helper(); _, err := db.Exec(ctx, query, args...); check(err) }
			author, peer, device, conv := uuid.New(), uuid.New(), uuid.New(), uuid.New()
			defer func() {
				if _, err := db.Exec(t.Context(), `DELETE FROM conversations WHERE id=$1`, conv); err != nil {
					t.Error(err)
				}
				_, err := db.Exec(t.Context(), `DELETE FROM users WHERE id=ANY($1)`, []uuid.UUID{author, peer})
				check(err)
			}()
			for _, id := range []uuid.UUID{author, peer} {
				exec(`INSERT INTO users(id,email,password_hash,display_name) VALUES($1,$2,'x','Member')`, id, id.String()+"@test.invalid")
			}
			exec(`INSERT INTO devices(id,user_id,client_device_id) VALUES($1,$2,'replay')`, device, peer)
			exec(`INSERT INTO conversations(id,user_low_id,user_high_id) VALUES($1,least($2::uuid,$3::uuid),greatest($2::uuid,$3::uuid))`, conv, author, peer)
			exec(`INSERT INTO conversation_members(conversation_id,user_id) VALUES($1,$2),($1,$3)`, conv, author, peer)
			const key = "replay-test"
			sender := messaging.NewSender(db, key)
			send := func(text string) uuid.UUID {
				m, _, err := sender.Send(ctx, messaging.SendRequest{SenderID: author, ConversationID: conv, ClientMessageID: uuid.NewString(), Body: text, ContentType: "text"})
				check(err)
				return m.ID
			}
			send("first")
			later := send("original")
			delivery := &observedReplay{messaging.NewDeliveryRepository(db, key), make(chan uuid.UUID, 1)}
			hub := application.NewHub(nil, nil, nil, delivery, nil, nil, nil)
			socket := &client{identity: sharedauth.Identity{UserID: peer, DeviceID: device.String()}, connectionID: uuid.NewString(),
				send: make(chan []byte, 2), sendAvailable: make(chan struct{}, 1), done: make(chan struct{}), protocol: application.ProtocolVersion}
			registration := hub.Register(ctx, socket)
			if registration == nil {
				t.Fatal("registration rejected")
			}
			done := make(chan struct{})
			go func() { defer close(done); registration.Replay(ctx) }()
			defer func() { cancel(); <-done }()
			select {
			case id := <-delivery.blocked:
				if id != later {
					t.Fatal("wrong blocked row")
				}
			case <-ctx.Done():
				t.Fatal("replay never reached backpressure")
			}
			// The first row fills the replay budget. The second row's failed
			// admission must have released its locks and discarded its plaintext.
			switch scenario {
			case "deleted":
				hash := sha256.Sum256([]byte(key))
				ciphertext, nonce, err := sharedmessage.Encrypt(hash[:], []byte("Message deleted"))
				check(err)
				exec(`UPDATE messages SET revision=2,deleted_at=now(),ciphertext=$2,nonce=$3 WHERE id=$1`, later, ciphertext, nonce)
			case "removed":
				exec(`UPDATE conversation_members SET active=false,left_at=now() WHERE conversation_id=$1 AND user_id=$2`, conv, peer)
			case "expired":
				exec(`UPDATE messages SET expires_at=now() WHERE id=$1`, later)
			case "revoked":
				exec(`UPDATE devices SET revoked_at=now() WHERE id=$1`, device)
			}
			check(delivery.MarkDelivered(ctx, device, []uuid.UUID{later}))
			<-socket.send
			socket.sendAvailable <- struct{}{}
			select {
			case <-done:
			case <-ctx.Done():
				t.Fatal("replay did not resume")
			}
			var marked bool
			check(db.QueryRow(ctx, `SELECT delivered_at IS NOT NULL FROM message_delivery WHERE device_id=$1 AND message_id=$2`, device, later).Scan(&marked))
			if scenario != "deleted" {
				if len(socket.send) != 0 || marked {
					t.Fatal("ineligible row queued or marked")
				}
				return
			}
			if len(socket.send) != 1 || !marked {
				t.Fatal("current tombstone skipped")
			}
			var event struct {
				Payload messaging.Message `json:"payload"`
			}
			check(json.Unmarshal(<-socket.send, &event))
			if event.Payload.ID != later || event.Payload.Revision != 2 || event.Payload.Body != "Message deleted" || event.Payload.DeletedAt == nil {
				t.Fatal("stale revision admitted")
			}
		})
	}
}
