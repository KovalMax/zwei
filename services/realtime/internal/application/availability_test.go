package application

import (
	"context"
	"testing"

	"github.com/google/uuid"
)

type manualAvailability struct {
	peerPresence
	states map[uuid.UUID]string
}

func (m manualAvailability) Availability(context.Context, []uuid.UUID) (map[uuid.UUID]string, error) {
	return m.states, nil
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
	h := &Hub{
		presence: manualAvailability{states: map[uuid.UUID]string{
			hidden: "invisible", away: "away", quiet: "dnd", idle: "online", active: "online",
		}},
		coord: recentActivity{active: map[uuid.UUID]bool{active: true, hidden: true, away: true}},
	}
	online := map[uuid.UUID]bool{hidden: true, away: true, quiet: true, idle: true, active: true}
	states, err := h.projectPresence(t.Context(), online)
	if err != nil || len(online) != 4 || online[hidden] || len(states) != 3 ||
		states[idle] != "away" || states[away] != "away" || states[quiet] != "dnd" {
		t.Fatalf("online=%v states=%v err=%v", online, states, err)
	}
}
