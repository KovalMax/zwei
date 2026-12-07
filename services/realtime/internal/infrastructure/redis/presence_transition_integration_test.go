package redis

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPresencePublicationFencesStaleCrossReplicaTransitions(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL to run Redis integration tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	first, err := NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	second, err := NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	subscription := first.client.Subscribe(ctx, presenceChannel)
	defer subscription.Close()
	if _, err := subscription.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	userID := uuid.New()
	if _, err := first.Connect(ctx, userID, "first"); err != nil {
		t.Fatal(err)
	}
	if _, err := second.Connect(ctx, userID, "second"); err != nil {
		t.Fatal(err)
	}
	if _, err := first.Disconnect(ctx, userID, "first"); err != nil {
		t.Fatal(err)
	}
	if published, err := first.PublishPresenceIfCurrent(ctx, userID, false); err != nil || published {
		t.Fatalf("stale offline publication = %t, error %v", published, err)
	}
	if published, err := first.PublishPresenceIfCurrent(ctx, userID, true); err != nil || !published {
		t.Fatalf("live sibling online publication = %t, error %v", published, err)
	}
	if _, err := second.Disconnect(ctx, userID, "second"); err != nil {
		t.Fatal(err)
	}
	if published, err := first.PublishPresenceIfCurrent(ctx, userID, true); err != nil || published {
		t.Fatalf("stale online publication = %t, error %v", published, err)
	}
	if published, err := second.PublishPresenceIfCurrent(ctx, userID, false); err != nil || !published {
		t.Fatalf("final offline publication = %t, error %v", published, err)
	}
	for _, want := range []bool{true, false} {
		for {
			message, err := subscription.ReceiveMessage(ctx)
			if err != nil {
				t.Fatal(err)
			}
			var change Change
			if err := json.Unmarshal([]byte(message.Payload), &change); err != nil {
				t.Fatal(err)
			}
			if change.UserID != userID {
				continue
			}
			if change.Online != want {
				t.Fatalf("presence event = %+v, want online %t", change, want)
			}
			break
		}
	}
}

func TestPresenceOnlineAcrossLookupBatchBoundaries(t *testing.T) {
	rawURL := os.Getenv("ZWEI_TEST_REDIS_URL")
	if rawURL == "" {
		t.Skip("set ZWEI_TEST_REDIS_URL to run Redis integration tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	coord, err := NewPresenceCoordinator(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer coord.Close()
	ids := make([]uuid.UUID, 2*presenceLookupBatch+1)
	for i := range ids {
		ids[i] = uuid.New()
	}
	indexes := []int{0, presenceLookupBatch - 1, presenceLookupBatch, 2 * presenceLookupBatch}
	want := make(map[uuid.UUID]bool, len(indexes))
	for _, index := range indexes {
		id := ids[index]
		if _, err := coord.Connect(ctx, id, "batch-test"); err != nil {
			t.Fatal(err)
		}
		want[id] = true
		defer coord.Disconnect(ctx, id, "batch-test")
	}
	online, err := coord.Online(ctx, ids)
	if err != nil || len(online) != len(ids) {
		t.Fatalf("online results = %d, want %d; error %v", len(online), len(ids), err)
	}
	for i, id := range ids {
		if online[id] != want[id] {
			t.Fatalf("online result at index %d = %t, want %t", i, online[id], want[id])
		}
	}
}
