package application

import (
	"context"
	"maps"
	"testing"

	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/google/uuid"
)

type manualAvailability struct {
	peerPresence
	states map[uuid.UUID]string
}

func (m manualAvailability) Availability(context.Context, []uuid.UUID) (map[uuid.UUID]string, error) {
	return maps.Clone(m.states), nil
}

func TestInvisibleSuppressesConnectionEdgesAndRefreshClearsVisiblePeer(t *testing.T) {
	ctx := t.Context()
	user, peer := uuid.New(), uuid.New()
	states := map[uuid.UUID]string{user: "online"}
	h := NewHub(nil, manualAvailability{peerPresence{[]uuid.UUID{peer}}, states}, nil, nil, nil, nil, nil)
	viewer := &recordingClient{identity: sharedauth.Identity{UserID: peer}}
	h.Register(ctx, viewer)
	add := func() *recordingClient {
		c := &recordingClient{identity: sharedauth.Identity{UserID: user, DeviceID: uuid.NewString()}, connectionID: uuid.NewString()}
		if !h.Register(ctx, c).Prepare(ctx, ctx) {
			t.Fatal("prepare")
		}
		return c
	}
	first := add()
	if len(viewer.events) != 1 {
		t.Fatal("missing visible transition")
	}
	states[user] = "invisible"
	if !h.sendPresenceSnapshotForPeers(ctx, viewer, []uuid.UUID{user}, map[uuid.UUID]bool{user: true}) {
		t.Fatal("refresh")
	}
	snapshot := viewer.events[1].(serverEvent).Payload.(struct {
		UserIDs []uuid.UUID          `json:"user_ids"`
		States  map[uuid.UUID]string `json:"states,omitempty"`
	})
	if len(snapshot.UserIDs)+len(snapshot.States) != 0 {
		t.Fatal("visible after refresh")
	}
	second := add()
	h.Remove(ctx, first)
	h.Remove(ctx, second)
	h.Remove(ctx, add())
	if len(viewer.events) != 2 {
		t.Fatalf("hidden connection edges: %+v", viewer.events[2:])
	}
	states[user] = "away"
	h.Remove(ctx, add())
	if len(viewer.events) != 4 {
		t.Fatal("visible transitions not restored")
	}
}

type recentActivity struct {
	onlinePresence
	active map[uuid.UUID]bool
}

func (a recentActivity) Activity(context.Context, uuid.UUID) error { return nil }
func (a recentActivity) ActiveUsers(context.Context, []uuid.UUID) (map[uuid.UUID]bool, error) {
	return a.active, nil
}

func TestEffectiveAvailabilityHonorsManualIntent(t *testing.T) {
	hidden, away, quiet, idle, active := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	presence := manualAvailability{states: map[uuid.UUID]string{
		hidden: "invisible", away: "away", quiet: "dnd", idle: "online", active: "online",
	}}
	coord := recentActivity{active: map[uuid.UUID]bool{active: true, hidden: true, away: true}}
	h := NewHub(nil, presence, coord, nil, nil, nil, nil)
	online := map[uuid.UUID]bool{hidden: true, away: true, quiet: true, idle: true, active: true}
	states, err := h.projectPresence(t.Context(), online)
	if err != nil || len(online) != 4 || online[hidden] || len(states) != 3 ||
		states[idle] != "away" || states[away] != "away" || states[quiet] != "dnd" {
		t.Fatalf("online=%v states=%v err=%v", online, states, err)
	}
}
