package httptransport

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

type IdentityStore interface {
	AlertAllowed(context.Context, uuid.UUID, time.Time) (bool, error)
	IdentitySettings(context.Context, uuid.UUID) (user.IdentitySettings, error)
	ChangeIdentity(context.Context, uuid.UUID, user.IdentityChange) error
}

func (h *Handler) RegisterIdentity(mux *http.ServeMux, store IdentityStore) {
	mux.HandleFunc("GET /api/auth/me/alerts", func(w http.ResponseWriter, r *http.Request) {
		if !h.authHostAllowed(w, r) {
			return
		}
		id, ok := h.userID(w, r)
		if !ok {
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		at, err := time.Parse(time.RFC3339Nano, r.URL.Query().Get("at"))
		if err != nil {
			errorJSON(w, 400, "invalid alert time")
			return
		}
		allowed, err := store.AlertAllowed(r.Context(), id, at)
		if err != nil {
			errorJSON(w, 503, "unavailable")
			return
		}
		runtime.WriteJSON(w, 200, allowed)
	})
	handle := func(w http.ResponseWriter, r *http.Request) {
		if !h.authHostAllowed(w, r) {
			return
		}
		id, ok := h.userID(w, r)
		if !ok {
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		if r.Method == http.MethodPatch {
			var change user.IdentityChange
			if !decodeJSON(w, r, &change) || !change.Normalize() {
				errorJSON(w, 400, "invalid identity settings")
				return
			}
			if err := store.ChangeIdentity(r.Context(), id, change); err != nil {
				errorJSON(w, 500, "could not save identity")
				return
			}
		}
		settings, err := store.IdentitySettings(r.Context(), id)
		if err != nil {
			errorJSON(w, 500, "could not load identity")
			return
		}
		runtime.WriteJSON(w, 200, settings)
	}
	mux.HandleFunc("GET /api/auth/me/identity", handle)
	mux.HandleFunc("PATCH /api/auth/me/identity", handle)
}
