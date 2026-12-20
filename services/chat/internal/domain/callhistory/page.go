package callhistory

import (
	"time"

	"github.com/google/uuid"
)

type Item struct {
	ID             uuid.UUID  `json:"id"`
	ConversationID uuid.UUID  `json:"conversation_id"`
	Name           string     `json:"name"`
	Group          bool       `json:"group"`
	Outgoing       bool       `json:"outgoing"`
	StartedAt      time.Time  `json:"started_at"`
	ExpiresAt      *time.Time `json:"expires_at"`
	DurationMS     *int64     `json:"duration_ms"`
	Outcome        Outcome    `json:"outcome"`
	Missed         bool       `json:"missed"`
}

type Cursor struct {
	StartedAt time.Time
	ID        uuid.UUID
}
