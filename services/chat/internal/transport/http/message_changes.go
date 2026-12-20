package httptransport

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/chat/internal/application"
	"github.com/KovalMax/zwei/services/chat/internal/domain/conversation"
	"github.com/KovalMax/zwei/services/internal/runtime"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

func (h *Handler) mutateMessage(remove bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		user, ok := h.userID(w, r)
		if !ok || !h.allow(w, r, user, application.RateBucketMessageMutation) {
			return
		}
		id, err := uuid.Parse(r.PathValue("id"))
		messageID, messageErr := uuid.Parse(r.PathValue("messageID"))
		change, valid := decodeMutation(http.MaxBytesReader(w, r.Body, 32<<10), remove)
		if err != nil || messageErr != nil || !valid {
			errorJSON(w, http.StatusBadRequest, "invalid message change")
			return
		}
		message, err := h.changes.MutateMessage(r.Context(), user, id, messageID, change)
		switch {
		case errors.Is(err, conversation.ErrMessageUnavailable):
			errorJSON(w, http.StatusNotFound, "message unavailable")
		case errors.Is(err, conversation.ErrStaleMessage):
			errorJSON(w, http.StatusConflict, "message changed")
		case errors.Is(err, conversation.ErrMutationClosed):
			errorJSON(w, http.StatusForbidden, "message cannot be changed")
		case errors.Is(err, application.ErrInvalidMention):
			errorJSON(w, http.StatusBadRequest, "invalid mention")
		case err != nil:
			errorJSON(w, http.StatusInternalServerError, "could not change message")
		default:
			runtime.WriteJSON(w, http.StatusOK, message)
		}
	}
}

func decodeMutation(body io.Reader, remove bool) (conversation.Mutation, bool) {
	decoder := json.NewDecoder(body)
	decoder.DisallowUnknownFields()
	if remove {
		var request struct {
			Revision int64 `json:"revision"`
		}
		ok := decoder.Decode(&request) == nil && decoder.Decode(new(any)) == io.EOF && request.Revision > 0
		return conversation.Mutation{Revision: request.Revision, Delete: true}, ok
	}
	var request struct {
		Revision   int64               `json:"revision"`
		Body       string              `json:"body"`
		BodyFormat json.RawMessage     `json:"body_format"`
		Mentions   []messaging.Mention `json:"mentions"`
	}
	if decoder.Decode(&request) != nil || decoder.Decode(new(any)) != io.EOF || request.Revision < 1 || request.Mentions == nil {
		return conversation.Mutation{}, false
	}
	change := conversation.Mutation{Revision: request.Revision, Body: strings.TrimSpace(request.Body)}
	if request.BodyFormat != nil && (json.Unmarshal(request.BodyFormat, &change.BodyFormat) != nil || change.BodyFormat != "basic_v1") {
		return conversation.Mutation{}, false
	}
	mentions, ok := messaging.NormalizeMentionOffsets(request.Body, request.Mentions)
	if !ok || change.Body == "" || len(change.Body) > 4096 || !messaging.ValidateMentions(change.Body, mentions) {
		return conversation.Mutation{}, false
	}
	for _, mention := range mentions {
		change.Mentions = append(change.Mentions, conversation.Mention(mention))
	}
	return change, true
}

func (h *Handler) messageChanges(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	user, ok := h.userID(w, r)
	if !ok || !h.allow(w, r, user, application.RateBucketMessageChanges) {
		return
	}
	id, err := uuid.Parse(r.PathValue("id"))
	values, queryErr := url.ParseQuery(r.URL.RawQuery)
	after, cursorErr := strconv.ParseUint(values.Get("after"), 10, 53)
	if err != nil || queryErr != nil || cursorErr != nil || len(values) != 1 || len(values["after"]) != 1 {
		errorJSON(w, http.StatusBadRequest, "invalid change cursor")
		return
	}
	page, err := h.changes.Changes(r.Context(), user, id, int64(after))
	if errors.Is(err, conversation.ErrMessageUnavailable) {
		errorJSON(w, http.StatusNotFound, "conversation unavailable")
		return
	}
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not load changes")
		return
	}
	if page.Messages == nil {
		page.Messages = []conversation.Message{}
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]any{"changes": page.Messages, "next": page.Next, "more": page.More})
}
