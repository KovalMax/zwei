package redis

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
	"github.com/google/uuid"
	redis "github.com/redis/go-redis/v9"
)

type heartbeatGate struct {
	script          string
	entered, resume chan struct{}
}

func (*heartbeatGate) DialHook(next redis.DialHook) redis.DialHook          { return next }
func (*heartbeatGate) ProcessHook(next redis.ProcessHook) redis.ProcessHook { return next }
func (g *heartbeatGate) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		if len(cmds) > 0 && cmds[0].Name() == "eval" && cmds[0].Args()[1] == g.script {
			close(g.entered)
			select {
			case <-g.resume:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return next(ctx, cmds)
	}
}

func TestHeartbeatConcurrentReleaseDuringRenewal(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("requires Redis")
	}
	for name, script := range map[string]string{"renewal": renewSocketScript, "delayed room": renewOwnedGroupRoomScript} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			c, err := NewPresenceCoordinator(rawURL)
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			gate := &heartbeatGate{script, make(chan struct{}), make(chan struct{})}
			c.client.AddHook(gate)
			user := uuid.New()
			lease := application.SocketLease{UserID: user, DeviceID: uuid.NewString(), ConnectionID: uuid.NewString(), Lost: make(chan struct{})}
			if ok, err := c.AllowConnection(ctx, lease); !ok || err != nil {
				t.Fatal(err)
			}
			if _, err := c.Connect(ctx, user, lease.PresenceID()); err != nil {
				t.Fatal(err)
			}
			key := presenceConnectionKey(user, c.member(lease.PresenceID()))
			if err := c.client.Expire(ctx, key, 10*time.Second).Err(); err != nil {
				t.Fatal(err)
			}
			if err := c.client.ZIncrBy(ctx, connectionBudgetKey(user), -60, lease.ConnectionID).Err(); err != nil {
				t.Fatal(err)
			}
			done := make(chan struct{})
			go func() { defer close(done); c.runHeartbeatTick(ctx, time.Now()) }()
			defer func() { cancel(); <-done }()
			select {
			case <-gate.entered:
			case <-ctx.Done():
				t.Fatal("missing renewal")
			}
			if script == renewOwnedGroupRoomScript {
				if ttl, err := c.client.TTL(ctx, key).Result(); err != nil || ttl <= 10*time.Second {
					t.Fatal("room blocked presence", err)
				}
				if score, err := c.client.ZScore(ctx, connectionBudgetKey(user), lease.ConnectionID).Result(); err != nil || int64(score) <= time.Now().Unix()+40 {
					t.Fatal("room blocked budget", err)
				}
			}
			if _, err := c.Disconnect(ctx, user, lease.PresenceID()); err != nil {
				t.Fatal(err)
			}
			if err := c.ReleaseConnection(ctx, user, lease.ConnectionID); err != nil {
				t.Fatal(err)
			}
			close(gate.resume)
			<-done
			if n, err := c.client.Exists(ctx, key, connectionBudgetKey(user)).Result(); err != nil || n != 0 {
				t.Fatal("resurrection", n, err)
			}
			select {
			case <-lease.Lost:
				t.Fatal("signaled released socket")
			default:
			}
		})
	}
}

func TestHeartbeatIsolatesRedisCommandFailure(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("requires Redis")
	}
	ctx := t.Context()
	c, err := NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	register := func() application.SocketLease {
		t.Helper()
		lease := application.SocketLease{UserID: uuid.New(), DeviceID: uuid.NewString(), ConnectionID: uuid.NewString(), Lost: make(chan struct{})}
		if ok, err := c.AllowConnection(ctx, lease); !ok || err != nil {
			t.Fatal("budget", err)
		}
		return lease
	}
	bad, good := register(), register()
	defer c.client.Del(ctx, connectionBudgetKey(bad.UserID), connectionBudgetKey(good.UserID))
	if err := c.client.Set(ctx, connectionBudgetKey(bad.UserID), "wrong-type", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	c.runHeartbeatTick(ctx, time.Now())
	select {
	case <-bad.Lost:
	default:
		t.Fatal("failed command retained its socket")
	}
	select {
	case <-good.Lost:
		t.Fatal("unrelated healthy socket disconnected")
	default:
	}
}

func TestHeartbeatLeaseLoss(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("requires Redis")
	}
	for _, kind := range []string{"budget", "presence", "outage", "canceled", "released"} {
		t.Run(kind, func(t *testing.T) {
			ctx := t.Context()
			c, err := NewPresenceCoordinator(rawURL)
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			user := uuid.New()
			lease := application.SocketLease{UserID: user, DeviceID: uuid.NewString(), ConnectionID: uuid.NewString(), Lost: make(chan struct{})}
			if ok, err := c.AllowConnection(ctx, lease); !ok || err != nil {
				t.Fatal(err)
			}
			if _, err := c.Connect(ctx, user, lease.PresenceID()); err != nil {
				t.Fatal(err)
			}
			key := presenceConnectionKey(user, c.member(lease.PresenceID()))
			defer c.client.Del(ctx, key, presenceSetKey(user), connectionBudgetKey(user))
			c.runHeartbeatTick(ctx, time.Now())
			select {
			case <-lease.Lost:
				t.Fatal("healthy lease lost")
			default:
			}
			tick := ctx
			live := c.client
			switch kind {
			case "budget":
				err = c.client.ZIncrBy(ctx, connectionBudgetKey(user), -100, lease.ConnectionID).Err()
			case "presence":
				err = c.client.Del(ctx, key).Err()
			case "outage":
				// Fail the actual pipeline, then restore the client after
				// simulating expiry of both Redis leases.
				c.client = redis.NewClient(&redis.Options{Addr: live.Options().Addr})
				err = c.client.Close()
			case "canceled":
				var cancel context.CancelFunc
				tick, cancel = context.WithCancel(ctx)
				cancel()
			case "released":
				if _, err = c.Disconnect(ctx, user, lease.PresenceID()); err == nil {
					err = c.ReleaseConnection(ctx, user, lease.ConnectionID)
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			c.runHeartbeatTick(tick, time.Now())
			c.client = live
			select {
			case <-lease.Lost:
				if kind == "released" {
					t.Fatal("signaled released socket")
				}
			default:
				if kind != "released" {
					t.Fatal("lost lease still serving")
				}
			}
			if err := c.client.Del(ctx, key, connectionBudgetKey(user)).Err(); err != nil {
				t.Fatal(err)
			}
			c.runHeartbeatTick(ctx, time.Now())
			if n, err := c.client.Exists(ctx, key, connectionBudgetKey(user)).Result(); err != nil || n != 0 {
				t.Fatal("resurrection", n, err)
			}
			if kind == "outage" {
				replacement := application.SocketLease{UserID: user, DeviceID: lease.DeviceID, ConnectionID: uuid.NewString(), Lost: make(chan struct{})}
				if ok, err := c.AllowConnection(ctx, replacement); !ok || err != nil {
					t.Fatal("fresh admission failed", err)
				}
				defer c.ReleaseConnection(ctx, user, replacement.ConnectionID)
				if _, err := c.Connect(ctx, user, replacement.PresenceID()); err != nil {
					t.Fatal(err)
				}
				defer c.Disconnect(ctx, user, replacement.PresenceID())
				if err := c.ReleaseConnection(ctx, user, lease.ConnectionID); err != nil {
					t.Fatal(err)
				}
				c.runHeartbeatTick(ctx, time.Now())
				select {
				case <-replacement.Lost:
					t.Fatal("late release closed replacement")
				default:
				}
			}
		})
	}
}

func TestConnectionBudgetIntegration(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL to run Redis integration tests")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	coordinator, err := NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatalf("create coordinator: %v", err)
	}
	defer coordinator.Close()
	userID := uuid.New()
	connections := make([]string, 0, connectionBudgetLimit+1)
	for index := 0; index < connectionBudgetLimit; index++ {
		connection := uuid.NewString()
		allowed, err := coordinator.AllowConnection(ctx, application.SocketLease{UserID: userID, ConnectionID: connection, Lost: make(chan struct{})})
		if err != nil || !allowed {
			t.Fatalf("connection %d allowed=%t err=%v", index, allowed, err)
		}
		connections = append(connections, connection)
	}
	denied, err := coordinator.AllowConnection(ctx, application.SocketLease{UserID: userID, ConnectionID: uuid.NewString(), Lost: make(chan struct{})})
	if err != nil {
		t.Fatalf("overflow admission: %v", err)
	}
	if denied {
		t.Fatal("connection budget allowed an overflow connection")
	}
	if err := coordinator.ReleaseConnection(ctx, userID, connections[0]); err != nil {
		t.Fatalf("release connection: %v", err)
	}
	allowed, err := coordinator.AllowConnection(ctx, application.SocketLease{UserID: userID, ConnectionID: uuid.NewString(), Lost: make(chan struct{})})
	if err != nil || !allowed {
		t.Fatalf("connection after release allowed=%t err=%v", allowed, err)
	}
	_ = coordinator.client.Del(ctx, connectionBudgetKey(userID)).Err()
}
