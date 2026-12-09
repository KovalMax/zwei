package websockettransport

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	redisclient "github.com/redis/go-redis/v9"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
	redisadapter "github.com/KovalMax/zwei/services/realtime/internal/infrastructure/redis"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

type gatedRedisPresence struct {
	*redisadapter.PresenceCoordinator
	entered           chan struct{}
	release           chan struct{}
	started           chan application.Call
	admissionReleased chan struct{}
}

type timeoutStripeRedis struct {
	*redisadapter.PresenceCoordinator
	blocker       uuid.UUID
	target        uuid.UUID
	entered       chan struct{}
	release       chan struct{}
	connected     chan struct{}
	published     chan bool
	onlineEntered chan struct{}
	onlineRelease chan struct{}
}

func (c *timeoutStripeRedis) Connect(ctx context.Context, userID uuid.UUID, connection string) (bool, error) {
	online, err := c.PresenceCoordinator.Connect(ctx, userID, connection)
	if userID == c.target && err == nil {
		close(c.connected)
	}
	return online, err
}

func (c *timeoutStripeRedis) PublishPresenceIfCurrent(ctx context.Context, userID uuid.UUID, online bool) (bool, error) {
	if userID == c.blocker && online {
		close(c.entered)
		<-c.release
	}
	published, err := c.PresenceCoordinator.PublishPresenceIfCurrent(ctx, userID, online)
	if userID == c.target && err == nil && published {
		c.published <- online
		if online && c.onlineEntered != nil {
			close(c.onlineEntered)
			select {
			case <-c.onlineRelease:
			case <-ctx.Done():
				return false, ctx.Err()
			}
		}
	}
	return published, err
}

type integrationPresenceClient struct {
	identity sharedauth.Identity
	id       string
	events   chan any
}

func (c *integrationPresenceClient) Identity() sharedauth.Identity { return c.identity }
func (c *integrationPresenceClient) ConnectionID() string          { return c.id }
func (c *integrationPresenceClient) SendJSON(event any) bool {
	if c.events != nil {
		c.events <- event
	}
	return true
}
func (*integrationPresenceClient) Close() {}

type integrationPresencePeers struct{ peer uuid.UUID }

func (p integrationPresencePeers) PeerIDs(context.Context, uuid.UUID) ([]uuid.UUID, error) {
	return []uuid.UUID{p.peer}, nil
}

type bilateralPresence struct {
	reader, peer uuid.UUID
	peerLookup   chan struct{}
}

func (p bilateralPresence) PeerIDs(_ context.Context, userID uuid.UUID) ([]uuid.UUID, error) {
	if userID == p.reader {
		return []uuid.UUID{p.peer}, nil
	}
	if userID == p.peer {
		if p.peerLookup != nil {
			close(p.peerLookup)
		}
		return []uuid.UUID{p.reader}, nil
	}
	return nil, nil
}
func (bilateralPresence) RecipientID(context.Context, uuid.UUID, uuid.UUID) (uuid.UUID, error) {
	return uuid.Nil, nil
}

type pausedSnapshotRedis struct {
	*redisadapter.PresenceCoordinator
	peer      uuid.UUID
	read      chan struct{}
	release   chan struct{}
	readCount atomic.Int32
}

func (c *pausedSnapshotRedis) Online(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]bool, error) {
	online, err := c.PresenceCoordinator.Online(ctx, ids)
	if err != nil || len(ids) != 1 || ids[0] != c.peer {
		return online, err
	}
	switch c.readCount.Add(1) {
	case 1:
		close(c.read)
		select {
		case <-c.release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return online, nil
}

func TestPresenceSnapshotOrdersConcurrentRedisTransitions(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL to run Redis integration tests")
	}
	for _, connect := range []bool{true, false} {
		name := "disconnect"
		if connect {
			name = "connect"
		}
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			local, err := redisadapter.NewPresenceCoordinator(rawURL)
			if err != nil {
				t.Fatal(err)
			}
			defer local.Close()
			remote, err := redisadapter.NewPresenceCoordinator(rawURL)
			if err != nil {
				t.Fatal(err)
			}
			defer remote.Close()
			readerID, peerID := uuid.New(), uuid.New()
			if !connect {
				if _, err := remote.Connect(ctx, peerID, "peer"); err != nil {
					t.Fatal(err)
				}
			}
			coord := &pausedSnapshotRedis{PresenceCoordinator: local, peer: peerID, read: make(chan struct{}), release: make(chan struct{})}
			var once sync.Once
			release := func() { once.Do(func() { close(coord.release) }) }
			defer release()
			peerLookup := make(chan struct{})
			hub := application.NewHub(nil, bilateralPresence{reader: readerID, peer: peerID, peerLookup: peerLookup}, coord, nil, nil, nil, nil)
			reader := &integrationPresenceClient{identity: sharedauth.Identity{UserID: readerID, DeviceID: uuid.NewString()}, id: "reader", events: make(chan any, 4)}
			addDone := make(chan struct{})
			go func() { hub.Add(ctx, reader); close(addDone) }()
			select {
			case <-coord.read:
			case <-ctx.Done():
				t.Fatal("snapshot did not read Redis")
			}
			if connect {
				_, err = remote.Connect(ctx, peerID, "peer")
			} else {
				_, err = remote.Disconnect(ctx, peerID, "peer")
			}
			if err != nil {
				t.Fatal(err)
			}
			if published, err := remote.PublishPresenceIfCurrent(ctx, peerID, connect); err != nil || !published {
				t.Fatalf("transition publication = %t, error %v", published, err)
			}
			notifyDone := make(chan struct{})
			go func() { hub.NotifyPresenceChanged(ctx, peerID, connect); close(notifyDone) }()
			select {
			case <-peerLookup:
			case <-ctx.Done():
				t.Fatal("transition did not resolve its authorized peer")
			}
			select {
			case event := <-reader.events:
				t.Fatalf("transition overtook paused snapshot: %#v", event)
			case <-notifyDone:
				t.Fatal("transition completed before snapshot enqueue")
			case <-time.After(25 * time.Millisecond):
			}
			release()
			<-addDone
			<-notifyDone
			type presenceEvent struct {
				Type    string `json:"type"`
				Payload struct {
					UserIDs []uuid.UUID `json:"user_ids"`
					UserID  uuid.UUID   `json:"user_id"`
					Online  bool        `json:"online"`
				} `json:"payload"`
			}
			readEvent := func() presenceEvent {
				select {
				case event := <-reader.events:
					data, err := json.Marshal(event)
					var got presenceEvent
					if err != nil || json.Unmarshal(data, &got) != nil {
						t.Fatalf("invalid event = %s, error %v", data, err)
					}
					return got
				case <-ctx.Done():
					t.Fatal("presence event missing")
					return presenceEvent{}
				}
			}
			snapshot, change := readEvent(), readEvent()
			if snapshot.Type != "presence.snapshot" || change.Type != "presence.changed" || change.Payload.UserID != peerID || change.Payload.Online != connect {
				t.Fatalf("events = %+v then %+v", snapshot, change)
			}
			initiallyOnline := len(snapshot.Payload.UserIDs) == 1 && snapshot.Payload.UserIDs[0] == peerID
			if initiallyOnline == connect {
				t.Fatalf("snapshot did not contain pre-transition state: %+v", snapshot)
			}
			view := make(map[uuid.UUID]bool)
			for _, id := range snapshot.Payload.UserIDs {
				view[id] = true
			}
			if change.Payload.Online {
				view[change.Payload.UserID] = true
			} else {
				delete(view, change.Payload.UserID)
			}
			if view[peerID] != connect {
				t.Fatalf("final client view = %v, want peer online %t", view, connect)
			}
			hub.Remove(ctx, reader)
			if connect {
				_, _ = remote.Disconnect(ctx, peerID, "peer")
			}
		})
	}
}

func TestStreamedSnapshotOrdersConcurrentRedisTransitions(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL to run Redis integration tests")
	}
	for _, connect := range []bool{true, false} {
		name := "disconnect"
		if connect {
			name = "connect"
		}
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			local, err := redisadapter.NewPresenceCoordinator(rawURL)
			if err != nil {
				t.Fatal(err)
			}
			defer local.Close()
			remote, err := redisadapter.NewPresenceCoordinator(rawURL)
			if err != nil {
				t.Fatal(err)
			}
			defer remote.Close()
			readerID, peerID := uuid.New(), uuid.New()
			if !connect {
				if _, err := remote.Connect(ctx, peerID, "peer"); err != nil {
					t.Fatal(err)
				}
			}
			coord := &pausedSnapshotRedis{PresenceCoordinator: local, peer: peerID, read: make(chan struct{}), release: make(chan struct{})}
			var once sync.Once
			release := func() { once.Do(func() { close(coord.release) }) }
			defer release()
			peerLookup := make(chan struct{})
			hub := application.NewHub(nil, bilateralPresence{reader: readerID, peer: peerID, peerLookup: peerLookup}, coord, nil, nil, nil, nil)
			secret := []byte("01234567890123456789012345678901")
			handler := NewHandler(ctx, hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &trackedSocketBudget{released: make(chan string, 1)}, map[string]struct{}{"https://chat.localhost": {}})
			server := httptest.NewServer(handler)
			defer server.Close()
			ticket, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{
				BrowserID: uuid.NewString(), BrowserGeneration: uuid.NewString(), SessionVersion: 3,
				DeviceID: uuid.NewString(), Purpose: "websocket",
				RegisteredClaims: jwt.RegisteredClaims{Subject: readerID.String(), ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute))},
			}).SignedString(secret)
			if err != nil {
				t.Fatal(err)
			}
			conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, ticket), http.Header{"Origin": []string{"https://chat.localhost"}})
			if err != nil {
				if response != nil {
					response.Body.Close()
				}
				t.Fatal(err)
			}
			defer func() {
				_ = conn.Close()
				release()
				done := make(chan struct{})
				go func() { handler.Wait(); close(done) }()
				select {
				case <-done:
				case <-time.After(2 * time.Second):
					t.Error("socket pumps did not terminate")
				}
			}()
			select {
			case <-coord.read:
			case <-ctx.Done():
				t.Fatal("snapshot did not read Redis")
			}
			if connect {
				_, err = remote.Connect(ctx, peerID, "peer")
			} else {
				_, err = remote.Disconnect(ctx, peerID, "peer")
			}
			if err != nil {
				t.Fatal(err)
			}
			if published, err := remote.PublishPresenceIfCurrent(ctx, peerID, connect); err != nil || !published {
				t.Fatalf("transition publication = %t, error %v", published, err)
			}
			notifyDone := make(chan struct{})
			go func() { hub.NotifyPresenceChanged(ctx, peerID, connect); close(notifyDone) }()
			select {
			case <-peerLookup:
			case <-ctx.Done():
				t.Fatal("transition did not resolve its authorized peer")
			}
			select {
			case <-notifyDone:
				t.Fatal("transition completed before the streamed snapshot")
			case <-time.After(25 * time.Millisecond):
			}
			release()
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			type presenceEvent struct {
				Type    string `json:"type"`
				Payload struct {
					UserIDs []uuid.UUID `json:"user_ids"`
					UserID  uuid.UUID   `json:"user_id"`
					Online  bool        `json:"online"`
				} `json:"payload"`
			}
			var snapshot, change presenceEvent
			if err := conn.ReadJSON(&snapshot); err != nil {
				t.Fatalf("read snapshot: %v", err)
			}
			if err := conn.ReadJSON(&change); err != nil {
				t.Fatalf("read change: %v", err)
			}
			<-notifyDone
			if snapshot.Type != "presence.snapshot" || change.Type != "presence.changed" || change.Payload.UserID != peerID || change.Payload.Online != connect {
				t.Fatalf("events = %+v then %+v", snapshot, change)
			}
			view := make(map[uuid.UUID]bool)
			for _, id := range snapshot.Payload.UserIDs {
				view[id] = true
			}
			if change.Payload.Online {
				view[change.Payload.UserID] = true
			} else {
				delete(view, change.Payload.UserID)
			}
			if view[peerID] != connect {
				t.Fatalf("final client view = %v, want peer online %t", view, connect)
			}
			if connect {
				_, _ = remote.Disconnect(ctx, peerID, "peer")
			}
		})
	}
}

func TestSocketStreamsLargePresenceSnapshotFromRedis(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL to run Redis integration tests")
	}
	const count = 7000
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	options, err := redisclient.ParseURL(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	seed := redisclient.NewClient(options)
	defer seed.Close()
	coord, err := redisadapter.NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer coord.Close()
	peers := make([]uuid.UUID, count)
	prefix := uuid.New()
	for i := range peers {
		peers[i] = prefix
		binary.BigEndian.PutUint64(peers[i][8:], uint64(i+1))
	}
	const batch = 512
	defer func() {
		cleanupCtx, cancelCleanup := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancelCleanup()
		for start := 0; start < len(peers); start += batch {
			end := min(start+batch, len(peers))
			pipe := seed.Pipeline()
			for _, id := range peers[start:end] {
				key := "zwei:presence:" + id.String()
				pipe.Del(cleanupCtx, key, key+":snapshot-test")
			}
			_, _ = pipe.Exec(cleanupCtx)
		}
	}()
	for start := 0; start < len(peers); start += batch {
		end := min(start+batch, len(peers))
		pipe := seed.Pipeline()
		for _, id := range peers[start:end] {
			key := "zwei:presence:" + id.String()
			pipe.Set(ctx, key+":snapshot-test", "1", time.Minute)
			pipe.SAdd(ctx, key, "snapshot-test")
			pipe.Expire(ctx, key, time.Minute)
		}
		if _, err := pipe.Exec(ctx); err != nil {
			t.Fatal(err)
		}
	}
	secret := []byte("01234567890123456789012345678901")
	hub := application.NewHub(nil, largeSnapshotPresence{peers: peers}, coord, nil, nil, nil, nil)
	handler := NewHandler(ctx, hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &trackedSocketBudget{released: make(chan string, 1)}, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer func() {
		_ = conn.Close()
		done := make(chan struct{})
		go func() { handler.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("socket pumps did not terminate")
		}
	}()
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	_, encoded, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("Redis snapshot did not arrive: %v", err)
	}
	if len(encoded) <= 256*1024 {
		t.Fatalf("snapshot size = %d, want greater than old 256 KiB cap", len(encoded))
	}
	var event struct {
		Version int    `json:"version"`
		Type    string `json:"type"`
		Payload struct {
			UserIDs []uuid.UUID `json:"user_ids"`
		} `json:"payload"`
	}
	if err := json.Unmarshal(encoded, &event); err != nil || event.Version != 4 || event.Type != "presence.snapshot" || len(event.Payload.UserIDs) != count {
		t.Fatalf("Redis snapshot metadata: version=%d type=%q count=%d error=%v", event.Version, event.Type, len(event.Payload.UserIDs), err)
	}
	for i, id := range event.Payload.UserIDs {
		if id != peers[i] {
			t.Fatalf("Redis snapshot peer mismatch at %d", i)
		}
	}
}
func (integrationPresencePeers) RecipientID(context.Context, uuid.UUID, uuid.UUID) (uuid.UUID, error) {
	return uuid.Nil, nil
}

func TestTimedOutPresenceTransitionReconcilesRemoteRedisSibling(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL to run Redis integration tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	local, err := redisadapter.NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer local.Close()
	remote, err := redisadapter.NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer remote.Close()
	userID, peerID, blockerID := uuid.New(), uuid.New(), uuid.New()
	blockerID[0] = userID[0] // Both local users contend for the same fixed stripe.
	coord := &timeoutStripeRedis{PresenceCoordinator: local, blocker: blockerID, target: userID, entered: make(chan struct{}), release: make(chan struct{}), connected: make(chan struct{}), published: make(chan bool, 4)}
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(coord.release) }) }
	defer release()
	firstHub := application.NewHub(nil, integrationPresencePeers{peer: peerID}, coord, nil, nil, nil, nil)
	secondHub := application.NewHub(nil, nil, remote, nil, nil, nil, nil)
	peer := &integrationPresenceClient{identity: sharedauth.Identity{UserID: peerID, DeviceID: "peer"}, id: "peer", events: make(chan any, 8)}
	if firstHub.Register(ctx, peer) == nil {
		t.Fatal("could not register peer")
	}
	first := &integrationPresenceClient{identity: sharedauth.Identity{UserID: userID, DeviceID: uuid.NewString()}, id: "first"}
	registration := firstHub.Register(ctx, first)
	if registration == nil {
		t.Fatal("could not register first connection")
	}
	blocker := &integrationPresenceClient{identity: sharedauth.Identity{UserID: blockerID, DeviceID: uuid.NewString()}, id: "blocker"}
	blockerDone := make(chan struct{})
	go func() { firstHub.Add(ctx, blocker); close(blockerDone) }()
	select {
	case <-coord.entered:
	case <-ctx.Done():
		t.Fatal("blocker did not acquire the stripe")
	}
	lifetimeCtx, cancelLifetime := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancelLifetime()
	prepareDone := make(chan bool, 1)
	go func() { prepareDone <- registration.Prepare(ctx, lifetimeCtx) }()
	select {
	case <-coord.connected:
	case <-ctx.Done():
		t.Fatal("first Redis connection did not register")
	}
	sibling := &integrationPresenceClient{identity: sharedauth.Identity{UserID: userID, DeviceID: uuid.NewString()}, id: "remote"}
	secondHub.Add(ctx, sibling)
	select {
	case prepared := <-prepareDone:
		if prepared || !errors.Is(lifetimeCtx.Err(), context.DeadlineExceeded) {
			t.Fatalf("prepare = %t, lifetime error = %v", prepared, lifetimeCtx.Err())
		}
	case <-ctx.Done():
		t.Fatal("prepare did not time out")
	}
	select {
	case online := <-coord.published:
		if !online {
			t.Fatal("reconciliation published offline despite remote sibling")
		}
	case <-ctx.Done():
		t.Fatal("remote sibling online state was not published")
	}
	select {
	case event := <-peer.events:
		var wire struct {
			Type    string `json:"type"`
			Payload struct {
				UserID uuid.UUID `json:"user_id"`
				Online bool      `json:"online"`
			} `json:"payload"`
		}
		data, err := json.Marshal(event)
		if err != nil || json.Unmarshal(data, &wire) != nil || wire.Type != "presence.changed" || wire.Payload.UserID != userID || !wire.Payload.Online {
			t.Fatalf("peer event = %s, error %v", data, err)
		}
	case <-ctx.Done():
		t.Fatal("local peer missed remote sibling online state")
	}
	removeCtx, cancelRemove := context.WithTimeout(ctx, 20*time.Millisecond)
	firstHub.Remove(removeCtx, first)
	cancelRemove()
	release()
	<-blockerDone
	firstHub.Remove(ctx, blocker)
	secondHub.Remove(ctx, sibling)
	online, err := remote.Online(ctx, []uuid.UUID{userID})
	if err != nil || online[userID] {
		t.Fatalf("presence after final removal = %v, error %v", online[userID], err)
	}
}

func TestDelayedFallbackOnlineDoesNotFollowNewerRedisOffline(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL to run Redis integration tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	local, err := redisadapter.NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer local.Close()
	remote, err := redisadapter.NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer remote.Close()
	options, err := redisclient.ParseURL(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	observer := redisclient.NewClient(options)
	defer observer.Close()
	subscription := observer.Subscribe(ctx, "zwei:presence")
	defer subscription.Close()
	if _, err := subscription.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	userID, peerID, blockerID := uuid.New(), uuid.New(), uuid.New()
	blockerID[0] = userID[0]
	coord := &timeoutStripeRedis{PresenceCoordinator: local, blocker: blockerID, target: userID, entered: make(chan struct{}), release: make(chan struct{}), connected: make(chan struct{}), published: make(chan bool, 4)}
	var stripeOnce, onlineOnce sync.Once
	releaseStripe := func() { stripeOnce.Do(func() { close(coord.release) }) }
	defer releaseStripe()
	firstHub := application.NewHub(nil, integrationPresencePeers{peer: peerID}, coord, nil, nil, nil, nil)
	secondHub := application.NewHub(nil, nil, remote, nil, nil, nil, nil)
	peer := &integrationPresenceClient{identity: sharedauth.Identity{UserID: peerID, DeviceID: "peer"}, id: "peer", events: make(chan any, 8)}
	firstHub.Register(ctx, peer)
	first := &integrationPresenceClient{identity: sharedauth.Identity{UserID: userID, DeviceID: uuid.NewString()}, id: "first"}
	sibling := &integrationPresenceClient{identity: sharedauth.Identity{UserID: userID, DeviceID: uuid.NewString()}, id: "remote"}
	firstHub.Add(ctx, first)
	secondHub.Add(ctx, sibling)
	select {
	case <-peer.events: // Discard the initial, successfully delivered online transition.
	case <-ctx.Done():
		t.Fatal("initial online transition missing")
	}
	// Consume the initial Redis online event before starting the controlled race.
	for {
		message, err := subscription.ReceiveMessage(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var change redisadapter.Change
		if json.Unmarshal([]byte(message.Payload), &change) == nil && change.UserID == userID && change.Online {
			break
		}
	}
	coord.onlineEntered = make(chan struct{})
	coord.onlineRelease = make(chan struct{})
	releaseOnline := func() { onlineOnce.Do(func() { close(coord.onlineRelease) }) }
	defer releaseOnline()
	blocker := &integrationPresenceClient{identity: sharedauth.Identity{UserID: blockerID, DeviceID: uuid.NewString()}, id: "blocker"}
	blockerDone := make(chan struct{})
	go func() { firstHub.Add(ctx, blocker); close(blockerDone) }()
	select {
	case <-coord.entered:
	case <-ctx.Done():
		t.Fatal("blocker did not acquire the stripe")
	}
	removeCtx, cancelRemove := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancelRemove()
	removeDone := make(chan struct{})
	go func() { firstHub.Remove(removeCtx, first); close(removeDone) }()
	select {
	case <-coord.onlineEntered: // Redis online was published; local delivery has not run.
	case <-ctx.Done():
		t.Fatal("fallback online publication did not start")
	}
	secondHub.Remove(ctx, sibling)
	for _, want := range []bool{true, false} {
		for {
			message, err := subscription.ReceiveMessage(ctx)
			if err != nil {
				t.Fatal(err)
			}
			var change redisadapter.Change
			if json.Unmarshal([]byte(message.Payload), &change) != nil || change.UserID != userID {
				continue
			}
			if change.Online != want {
				t.Fatalf("Redis presence event = %+v, want online %t", change, want)
			}
			if !want {
				firstHub.NotifyPresenceChanged(ctx, change.UserID, change.Online)
			}
			break
		}
	}
	releaseOnline()
	select {
	case <-removeDone:
	case <-ctx.Done():
		t.Fatal("fallback removal did not finish")
	}
	select {
	case event := <-peer.events:
		data, err := json.Marshal(event)
		var wire struct {
			Type    string `json:"type"`
			Payload struct {
				UserID uuid.UUID `json:"user_id"`
				Online bool      `json:"online"`
			} `json:"payload"`
		}
		if err != nil || json.Unmarshal(data, &wire) != nil || wire.Type != "presence.changed" || wire.Payload.UserID != userID || wire.Payload.Online {
			t.Fatalf("local transition = %s, error %v; want offline", data, err)
		}
	case <-ctx.Done():
		t.Fatal("local peer missed offline transition")
	}
	select {
	case event := <-peer.events:
		t.Fatalf("stale local event after offline: %#v", event)
	default:
	}
	releaseStripe()
	<-blockerDone
	firstHub.Remove(ctx, blocker)
}

func (c *gatedRedisPresence) Connect(ctx context.Context, userID uuid.UUID, connection string) (bool, error) {
	close(c.entered)
	select {
	case <-c.release:
		return c.PresenceCoordinator.Connect(ctx, userID, connection)
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

func (c *gatedRedisPresence) Start(ctx context.Context, call application.Call, token string) (application.Call, error) {
	started, err := c.PresenceCoordinator.Start(ctx, call, token)
	if err == nil {
		c.started <- started
	}
	return started, err
}

func (c *gatedRedisPresence) ReleaseCallAdmission(ctx context.Context, users []uuid.UUID, token string) {
	c.PresenceCoordinator.ReleaseCallAdmission(ctx, users, token)
	close(c.admissionReleased)
}

func TestEarlyCallWaitsForRedisPresenceBeforeCompetingReservation(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL to run Redis integration tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	base, err := redisadapter.NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer base.Close()
	remote, err := redisadapter.NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer remote.Close()
	coord := &gatedRedisPresence{PresenceCoordinator: base, entered: make(chan struct{}), release: make(chan struct{}), started: make(chan application.Call, 1), admissionReleased: make(chan struct{})}
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(coord.release) }) }
	defer release()
	caller, recipient := uuid.New(), uuid.New()
	deviceID := uuid.NewString()
	secret := []byte("01234567890123456789012345678901")
	hub := application.NewHub(nil, earlyCallPresence{recipient: recipient}, coord, nil, nil, coord, nil)
	handler := NewHandler(ctx, hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &trackedSocketBudget{released: make(chan string, 1)}, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
	defer server.Close()
	ticket, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{
		BrowserID: uuid.NewString(), BrowserGeneration: uuid.NewString(), SessionVersion: 3,
		DeviceID: deviceID, Purpose: "websocket",
		RegisteredClaims: jwt.RegisteredClaims{Subject: caller.String(), ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute))},
	}).SignedString(secret)
	if err != nil {
		t.Fatal(err)
	}
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, ticket), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer func() {
		_ = conn.Close()
		release()
		done := make(chan struct{})
		go func() { handler.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("connection did not terminate")
		}
	}()
	<-coord.entered
	command := `{"version":4,"type":"call.start","request_id":"early","payload":{"conversation_id":"` + uuid.NewString() + `"}}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(command)); err != nil {
		t.Fatal(err)
	}
	pong := make(chan struct{}, 1)
	conn.SetPongHandler(func(string) error { pong <- struct{}{}; return nil })
	if err := conn.WriteControl(websocket.PingMessage, []byte("ready"), time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	ringing := make(chan error, 1)
	go func() {
		for {
			var event struct {
				Type string `json:"type"`
			}
			if err := conn.ReadJSON(&event); err != nil {
				ringing <- err
				return
			}
			if event.Type == "call.ringing" {
				ringing <- nil
				return
			}
		}
	}()
	select {
	case <-pong:
	case <-time.After(time.Second):
		t.Fatal("reader did not process ping while presence registration was blocked")
	}
	select {
	case <-coord.started:
		t.Fatal("call started before the Redis presence lease existed")
	default:
	}
	release()
	var started application.Call
	select {
	case started = <-coord.started:
	case <-time.After(time.Second):
		t.Fatal("call did not start after Redis presence was registered")
	}
	select {
	case err := <-ringing:
		if err != nil {
			t.Fatalf("caller did not receive ringing: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("caller did not receive ringing")
	}
	select {
	case <-coord.admissionReleased:
	case <-time.After(time.Second):
		t.Fatal("first call did not release its admission lease")
	}
	competitor := uuid.New()
	ids := []uuid.UUID{competitor, caller}
	token, err := remote.AcquireCallAdmission(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	defer remote.ReleaseCallAdmission(context.Background(), ids, token)
	_, err = remote.Start(ctx, application.Call{ID: uuid.New(), SupportRef: uuid.New(), ConversationID: uuid.New(), CallerID: competitor, RecipientID: caller, CallerDeviceID: uuid.NewString(), CallerConnectionID: uuid.NewString()}, token)
	if !errors.Is(err, application.ErrCallBusy) {
		t.Fatalf("competing reservation error = %v, want busy", err)
	}
	fromRedis, err := remote.Get(ctx, started.ID)
	if err != nil || fromRedis.Status != application.CallRinging || fromRedis.CallerConnectionID != started.CallerConnectionID {
		t.Fatalf("original call after competition = %+v, error %v", fromRedis, err)
	}
}
