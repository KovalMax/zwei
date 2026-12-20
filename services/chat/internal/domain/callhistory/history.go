// Package callhistory projects finalized calls, independent of devices and signaling.
package callhistory

import (
	"errors"
	"time"

	"github.com/google/uuid"
)

type Outcome string

const (
	Answered   Outcome = "answered"
	Declined   Outcome = "declined"
	Cancelled  Outcome = "cancelled"
	Unanswered Outcome = "unanswered"
)

// Duration sums admitted intervals across rejoins. Nil means never admitted.
type Member struct {
	JoinedAt time.Time
	Invited  bool
	Duration *time.Duration
}

type FinalCall struct {
	ID, ConversationID, StarterID uuid.UUID
	StartedAt, EndedAt            time.Time
	Retention                     string
	Outcome                       Outcome
	Members                       map[uuid.UUID]Member
}

type Entry struct {
	JoinedAt time.Time
	Invited  bool
	Missed   bool
	Duration *time.Duration
}

type Projection struct {
	ExpiresAt *time.Time
	Entries   map[uuid.UUID]Entry
}

var ErrInvalid = errors.New("invalid call history facts")

func (c FinalCall) Project() (Projection, error) {
	starter, ok := c.Members[c.StarterID]
	if !ok || starter.Invited || c.ID == uuid.Nil || c.ConversationID == uuid.Nil ||
		c.StartedAt.IsZero() || c.EndedAt.Before(c.StartedAt) {
		return Projection{}, ErrInvalid
	}
	switch c.Outcome {
	case Answered, Declined, Cancelled, Unanswered:
	default:
		return Projection{}, ErrInvalid
	}
	p := Projection{Entries: make(map[uuid.UUID]Entry, len(c.Members))}
	if c.Retention != "forever" {
		days := map[string]int{"30d": 30, "90d": 90, "1y": 365}[c.Retention]
		if days == 0 {
			return Projection{}, ErrInvalid
		}
		expiry := c.StartedAt.Add(time.Duration(days) * 24 * time.Hour)
		p.ExpiresAt = &expiry
	}
	answered := false
	for id, member := range c.Members {
		if id == uuid.Nil || member.JoinedAt.IsZero() || member.JoinedAt.UnixMilli() > c.StartedAt.UnixMilli() {
			return Projection{}, ErrInvalid
		}
		entry := Entry{JoinedAt: member.JoinedAt, Invited: member.Invited}
		if member.Duration != nil {
			if *member.Duration < 0 || *member.Duration > c.EndedAt.Sub(c.StartedAt) {
				return Projection{}, ErrInvalid
			}
			entry.Duration = member.Duration
			answered = answered || id != c.StarterID
		} else {
			entry.Missed = member.Invited && (c.Outcome == Unanswered || c.Outcome == Answered)
		}
		p.Entries[id] = entry
	}
	if answered != (c.Outcome == Answered) {
		return Projection{}, ErrInvalid
	}
	return p, nil
}
