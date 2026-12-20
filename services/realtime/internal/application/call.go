package application

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
)

const (
	CallRinging = "ringing"
	CallActive  = "active"
	CallEnded   = "ended"
)

var (
	ErrCallUnavailable = errors.New("call unavailable")
	ErrCallBusy        = errors.New("user is already in a call")
	ErrCallNotFound    = errors.New("call not found")
	ErrCallNotAllowed  = errors.New("call not allowed")
	ErrCallTaken       = errors.New("call already accepted")
)

// Call is ephemeral shared signaling state. It is deliberately not a persisted domain aggregate.
type Call struct {
	Audience             *InvitationAudience `json:"-"`
	Video                bool                `json:"video,omitempty"`
	ID                   uuid.UUID           `json:"call_id"`
	SupportRef           uuid.UUID           `json:"support_ref,omitzero"`
	ConversationID       uuid.UUID           `json:"conversation_id"`
	CallerID             uuid.UUID           `json:"caller_id"`
	RecipientID          uuid.UUID           `json:"recipient_id"`
	CallerDeviceID       string              `json:"caller_device_id"`
	AcceptedDeviceID     string              `json:"accepted_device_id,omitempty"`
	CallerConnectionID   string              `json:"-"`
	AcceptedConnectionID string              `json:"-"`
	Status               string              `json:"status"`
	ExpiresAt            time.Time           `json:"expires_at"`
}

// CallRecovery is a notification-click projection. A missed result intentionally
// carries no call details so it is indistinguishable from an unauthorized ID.
type CallRecovery struct {
	Status string                  `json:"status"`
	Call   *CallRecoveryProjection `json:"call,omitempty"`
}

type CallRecoveryProjection struct {
	Video          bool      `json:"video,omitempty"`
	CallID         uuid.UUID `json:"call_id"`
	ConversationID uuid.UUID `json:"conversation_id"`
	CallerID       uuid.UUID `json:"caller_id"`
	Status         string    `json:"status"`
	ExpiresAt      time.Time `json:"expires_at"`
}

const (
	CallRecoveryRinging = "ringing"
	CallRecoveryMissed  = "missed"
)

type CallChange struct {
	Source               string          `json:"source,omitempty"`
	Type                 string          `json:"type"`
	Call                 Call            `json:"call"`
	FromDeviceID         string          `json:"from_device_id,omitempty"`
	ToDeviceID           string          `json:"to_device_id,omitempty"`
	FromConnectionID     string          `json:"from_connection_id,omitempty"`
	ToConnectionID       string          `json:"to_connection_id,omitempty"`
	CallerConnectionID   string          `json:"caller_connection_id,omitempty"`
	AcceptedConnectionID string          `json:"accepted_connection_id,omitempty"`
	Signal               json.RawMessage `json:"signal,omitempty"`
}

// ICEServer is the browser-safe TURN configuration for one call participant.
// It deliberately contains no shared TURN secret.
type ICEServer struct {
	URLs       []string  `json:"urls"`
	Username   string    `json:"username"`
	Credential string    `json:"credential"`
	ExpiresAt  time.Time `json:"-"`
}

type TURNCredentialIssuer interface {
	Issue(Call, uuid.UUID) (ICEServer, error)
}

// CallCoordinator is the application port for atomic, cross-replica call state and fan-out.
type CallCoordinator interface {
	Start(context.Context, Call, string) (Call, error)
	Accept(context.Context, uuid.UUID, uuid.UUID, string, string) (Call, error)
	Decline(context.Context, uuid.UUID, uuid.UUID, string, string) (Call, error)
	Cancel(context.Context, uuid.UUID, uuid.UUID, string, string) (Call, error)
	End(context.Context, uuid.UUID, uuid.UUID, string, string) (Call, error)
	EndByDevice(context.Context, uuid.UUID, string, string) ([]Call, error)
	Get(context.Context, uuid.UUID) (Call, error)
	PublishCall(context.Context, CallChange) error
}

// CallAdmissionCoordinator serializes direct and group reservation admission
// across their separate Redis state machines.
type CallAdmissionCoordinator interface {
	AcquireCallAdmission(context.Context, []uuid.UUID) (string, error)
	ReleaseCallAdmission(context.Context, []uuid.UUID, string)
}

type CallConsumer interface {
	ConsumeCalls(context.Context, func(CallChange)) error
}

type CallExpiryCoordinator interface {
	ExpireCalls(context.Context) ([]Call, error)
}
