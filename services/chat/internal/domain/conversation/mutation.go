package conversation

import (
	"errors"
	"time"
)

var (
	ErrMessageUnavailable = errors.New("message unavailable")
	ErrStaleMessage       = errors.New("message revision conflict")
	ErrMutationClosed     = errors.New("message cannot be changed")
)

type Mutation struct {
	Revision         int64
	Delete           bool
	Body, BodyFormat string
	Mentions         []Mention
}

// Check uses the database clock after acquiring the conversation and message locks.
func (change Mutation) Check(m Message, now time.Time) error {
	if m.Kind != "user" || m.ContentType != "text" || (m.ExpiresAt != nil && !now.Before(*m.ExpiresAt)) {
		return ErrMessageUnavailable
	}
	if change.Revision != m.Revision {
		return ErrStaleMessage
	}
	if m.DeletedAt != nil || !now.Before(change.Deadline(m)) {
		return ErrMutationClosed
	}
	return nil
}

func (change Mutation) Deadline(m Message) time.Time {
	if change.Delete {
		return m.CreatedAt.Add(24 * time.Hour)
	}
	return m.CreatedAt.Add(15 * time.Minute)
}
