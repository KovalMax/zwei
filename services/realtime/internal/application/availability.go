package application

import (
	"context"

	"github.com/google/uuid"
)

type availabilityReader interface {
	Availability(context.Context, []uuid.UUID) (map[uuid.UUID]string, error)
}
type activityTracker interface {
	Activity(context.Context, uuid.UUID) error
	ActiveUsers(context.Context, []uuid.UUID) (map[uuid.UUID]bool, error)
}

// Connection edges must not reveal Invisible users, even after their last
// lease disappears. Authoritative refresh snapshots clear prior visibility.
func (h *Hub) visibleDisconnect(ctx context.Context, id uuid.UUID) bool {
	reader, ok := h.presence.(availabilityReader)
	if !ok {
		return true
	}
	states, err := reader.Availability(ctx, []uuid.UUID{id})
	switch states[id] {
	case "online", "away", "dnd":
		return err == nil
	}
	return false
}

// Keep real connection state for admission and delivery. Visibility is
// applied only to the per-recipient projection, after peer authorization.
func (h *Hub) projectPresence(ctx context.Context, online map[uuid.UUID]bool) (map[uuid.UUID]string, error) {
	reader, ok := h.presence.(availabilityReader)
	if !ok {
		return nil, nil
	}
	var ids []uuid.UUID
	for id, connected := range online {
		if connected {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil, nil
	}
	states, err := reader.Availability(ctx, ids)
	if err != nil {
		return nil, err
	}
	var active map[uuid.UUID]bool
	if tracker, ok := h.coord.(activityTracker); ok {
		active, err = tracker.ActiveUsers(ctx, ids)
		if err != nil {
			return nil, err
		}
	}
	for _, id := range ids {
		switch states[id] {
		case "away", "dnd":
		case "online":
			if active != nil && !active[id] {
				states[id] = "away"
			} else {
				delete(states, id)
			}
		default:
			delete(states, id)
			delete(online, id)
		}
	}
	return states, nil
}
