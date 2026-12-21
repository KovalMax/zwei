package httptransport

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/chat/internal/application"
	"github.com/KovalMax/zwei/services/chat/internal/domain/callhistory"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

func (h *Handler) calls(w http.ResponseWriter, r *http.Request) {
	user, ok := h.userID(w, r)
	if !ok || !h.allow(w, r, user, application.RateBucketCallHistory) {
		return
	}
	query := r.URL.Query()
	var conversation *uuid.UUID
	if query.Has("conversation") {
		id, err := uuid.Parse(query.Get("conversation"))
		if err != nil || id == uuid.Nil {
			errorJSON(w, 400, "invalid conversation")
			return
		}
		conversation = &id
	}
	if r.Method == http.MethodPost {
		if (conversation == nil && r.URL.RawQuery != "all=true") || (conversation != nil && r.URL.RawQuery != "conversation="+conversation.String()) {
			errorJSON(w, 400, "invalid acknowledgement scope")
			return
		}
		var op *callhistory.Operation
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
		if err != nil {
			errorJSON(w, 400, "invalid acknowledgement")
			return
		}
		if len(body) > 0 {
			var fields map[string]json.RawMessage
			if json.Unmarshal(body, &fields) != nil || fields == nil || (len(fields) > 0 && (len(fields) != 1 || json.Unmarshal(body, &op) != nil || op.ID == uuid.Nil)) {
				errorJSON(w, 400, "invalid acknowledgement")
				return
			}
		}
		if err := h.conversations.AcknowledgeCalls(r.Context(), user, conversation, op); err != nil {
			if errors.Is(err, callhistory.ErrInvalidOperation) {
				errorJSON(w, 400, "invalid acknowledgement")
				return
			}
			errorJSON(w, 503, "could not acknowledge calls")
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if query.Get("badge") == "true" {
		n, err := h.conversations.PendingCalls(r.Context(), user)
		if err != nil {
			errorJSON(w, 503, "could not load missed calls")
			return
		}
		runtime.WriteJSON(w, 200, map[string]int{"pending": n})
		return
	}
	var cursor callhistory.Cursor
	if query.Has("before") {
		date, id, _ := strings.Cut(query.Get("before"), ",")
		start, err := time.Parse(time.RFC3339Nano, date)
		key, keyErr := uuid.Parse(id)
		if err != nil || keyErr != nil || key == uuid.Nil {
			errorJSON(w, 400, "invalid call cursor")
			return
		}
		cursor = callhistory.Cursor{StartedAt: start, ID: key}
	}
	var operation *callhistory.Operation
	if query.Get("prepare_ack") == "true" && !query.Has("before") {
		var err error
		operation, err = h.conversations.PrepareCallAcknowledgement(r.Context(), user, conversation)
		if err != nil {
			errorJSON(w, 503, "could not prepare acknowledgement")
			return
		}
	}
	items, err := h.conversations.ListCalls(r.Context(), user, conversation, cursor)
	if err != nil {
		errorJSON(w, 503, "could not load calls")
		return
	}
	next := ""
	if len(items) > 25 {
		items = items[:25]
		last := items[24]
		next = last.StartedAt.Format(time.RFC3339Nano) + "," + last.ID.String()
	}
	runtime.WriteJSON(w, 200, struct {
		Items           []callhistory.Item     `json:"items"`
		Next            string                 `json:"next"`
		Acknowledgement *callhistory.Operation `json:"acknowledgement,omitempty"`
	}{items, next, operation})
}
