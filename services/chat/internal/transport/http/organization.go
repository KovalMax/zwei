package httptransport

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/chat/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

type organizationContact struct {
	ID          uuid.UUID `json:"id"`
	DisplayName string    `json:"display_name"`
}

func (h *Handler) organization(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	user, ok := h.userID(w, r)
	if !ok || !h.allow(w, r, user, application.RateBucketOrganization) {
		return
	}
	o, err := h.organizer.Get(r.Context(), user)
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not load organization")
		return
	}
	contacts := make([]organizationContact, len(o.Contacts))
	for i, c := range o.Contacts {
		contacts[i] = organizationContact{c.ID, c.DisplayName}
	}
	runtime.WriteJSON(w, http.StatusOK, struct {
		Favorites      []uuid.UUID           `json:"favorites"`
		Pins           []uuid.UUID           `json:"pins"`
		PinnedGroupIDs []uuid.UUID           `json:"pinned_group_ids"`
		Contacts       []organizationContact `json:"contacts"`
	}{o.Favorites, o.Pins, o.PinnedGroupIDs, contacts})
}

func (h *Handler) organizationChange(change func(context.Context, uuid.UUID, uuid.UUID, bool) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user, ok := h.userID(w, r)
		if !ok || !h.allow(w, r, user, application.RateBucketOrganizationChange) {
			return
		}
		id, err := uuid.Parse(r.PathValue("id"))
		if err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid target id")
			return
		}
		err = change(r.Context(), user, id, r.Method == http.MethodPut)
		switch {
		case errors.Is(err, application.ErrConversationNotFound):
			errorJSON(w, http.StatusNotFound, "target not found")
		case err != nil:
			errorJSON(w, http.StatusInternalServerError, "could not update organization")
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}
}
