package httptransport

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/chat/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

type memberReceipt struct {
	UserID      uuid.UUID `json:"user_id"`
	DisplayName string    `json:"display_name"`
	Read        *bool     `json:"read"`
	Delivered   bool      `json:"delivered"`
}

func (h *Handler) messageReceipts(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	user, ok := h.userID(w, r)
	if !ok || !h.allow(w, r, user, application.RateBucketReceiptDetails) {
		return
	}
	conversation, err := uuid.Parse(r.PathValue("id"))
	message, messageErr := uuid.Parse(r.PathValue("messageID"))
	if err != nil || messageErr != nil {
		errorJSON(w, http.StatusBadRequest, "invalid receipt target")
		return
	}
	members, err := h.receipts.MessageReceipts(r.Context(), user, conversation, message)
	if err != nil {
		receiptError(w, err)
		return
	}
	response := make([]memberReceipt, len(members))
	for i, member := range members {
		response[i] = memberReceipt(member)
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]any{"members": response})
}

func (h *Handler) syncReceipts(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	identity, ok := h.identity(w, r)
	if !ok || !h.allow(w, r, identity.UserID, application.RateBucketReceiptSync) {
		return
	}
	device, err := uuid.Parse(identity.DeviceID)
	if err != nil || device == uuid.Nil {
		errorJSON(w, http.StatusUnauthorized, "invalid device")
		return
	}
	var body struct {
		Received []uuid.UUID `json:"received"`
		Sent     []uuid.UUID `json:"sent"`
	}
	conversation, err := uuid.Parse(r.PathValue("id"))
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	if err != nil || decoder.Decode(&body) != nil || decoder.Decode(new(any)) != io.EOF ||
		body.Received == nil || body.Sent == nil || len(body.Received) > 100 || len(body.Sent) > 100 ||
		slices.Contains(body.Received, uuid.Nil) || slices.Contains(body.Sent, uuid.Nil) {
		errorJSON(w, http.StatusBadRequest, "invalid receipt batch")
		return
	}
	delivered, err := h.receipts.SyncReceipts(r.Context(), application.ReceiptSync{
		UserID: identity.UserID, DeviceID: device, ConversationID: conversation, Received: body.Received, Sent: body.Sent,
	})
	if err != nil {
		receiptError(w, err)
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]any{"delivered": delivered})
}

func receiptError(w http.ResponseWriter, err error) {
	if errors.Is(err, application.ErrReceiptUnavailable) {
		errorJSON(w, http.StatusNotFound, "receipt unavailable")
		return
	}
	errorJSON(w, http.StatusInternalServerError, "could not load receipts")
}
