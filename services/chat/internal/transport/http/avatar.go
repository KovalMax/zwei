package httptransport

import (
	"errors"
	"io"
	"net/http"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/chat/internal/application"
	"github.com/KovalMax/zwei/services/chat/internal/persistence/postgres"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

var imageSlots = make(chan struct{}, 2)

func (h *Handler) visiblePictures(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	id, ok := h.userID(w, r)
	if !ok || !h.allow(w, r, id, application.RateBucketPicture) {
		return
	}
	var request struct {
		Users  []uuid.UUID `json:"users"`
		Groups []uuid.UUID `json:"groups"`
	}
	if !decodeJSON(w, r, &request) || len(request.Users)+len(request.Groups) > 64 {
		errorJSON(w, 400, "invalid picture request")
		return
	}
	ids, err := h.conversations.VisiblePictures(r.Context(), id, request.Users, request.Groups)
	if err != nil {
		errorJSON(w, 503, "unavailable")
		return
	}
	runtime.WriteJSON(w, 200, ids)
}

func (h *Handler) picture(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	actor, ok := h.userID(w, r)
	if !ok {
		return
	}
	id, err := uuid.Parse(r.PathValue("id"))
	kind := r.PathValue("kind")
	if err != nil || (kind != "users" && kind != "groups") {
		errorJSON(w, 404, "unavailable")
		return
	}
	group := kind == "groups"
	if r.Method == http.MethodGet {
		if !h.allow(w, r, actor, application.RateBucketPicture) {
			return
		}
		data, bio, err := h.conversations.Picture(r.Context(), actor, id, group)
		if err != nil && !errors.Is(err, postgres.ErrNotFound) {
			errorJSON(w, 503, "unavailable")
			return
		}
		runtime.WriteJSON(w, 200, struct {
			JPEG []byte `json:"jpeg"`
			Bio  string `json:"bio"`
		}{data, bio})
		return
	}
	if !h.allow(w, r, actor, application.RateBucketPictureChange) {
		return
	}
	var picture []byte
	if r.Method == http.MethodPut {
		select {
		case imageSlots <- struct{}{}:
			defer func() { <-imageSlots }()
		default:
			errorJSON(w, 429, "busy")
			return
		}
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, application.MaxAvatarBytes))
		if err != nil {
			errorJSON(w, 413, "image too large")
			return
		}
		picture, err = application.Avatar(r.Context(), raw)
		if err != nil {
			errorJSON(w, 400, "invalid picture")
			return
		}
	}
	err = h.conversations.SetPicture(r.Context(), actor, id, group, picture)
	if errors.Is(err, postgres.ErrNotFound) {
		errorJSON(w, 404, "unavailable")
		return
	}
	if err != nil {
		errorJSON(w, 503, "unable to save")
		return
	}
	w.WriteHeader(204)
}
