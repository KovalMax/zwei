package callhistory

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestAccountOutcomes(t *testing.T) {
	start := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	starter, peer, offline, observer := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	call := FinalCall{
		ID: uuid.New(), ConversationID: uuid.New(), StarterID: starter,
		StartedAt: start, EndedAt: start.Add(time.Minute), Retention: "30d",
		Members: map[uuid.UUID]Member{
			starter:  {JoinedAt: start},
			peer:     {JoinedAt: start, Invited: true},
			offline:  {JoinedAt: start, Invited: true},
			observer: {JoinedAt: start},
		},
	}
	for _, outcome := range []Outcome{Cancelled, Declined, Unanswered} {
		call.Outcome = outcome
		p, err := call.Project()
		if err != nil || p.Entries[offline].Missed != (outcome == Unanswered) || p.Entries[starter].Missed || p.Entries[observer].Missed {
			t.Fatalf("%s: %+v, %v", outcome, p, err)
		}
	}
	call.Outcome = Answered
	m := call.Members[peer]
	duration := 11 * time.Second
	m.Duration = &duration
	call.Members[peer] = m
	p, err := call.Project()
	if err != nil || !p.Entries[offline].Missed || p.Entries[peer].Missed || p.Entries[observer].Missed ||
		p.Entries[peer].Duration == nil || *p.Entries[peer].Duration != 11*time.Second ||
		p.ExpiresAt == nil || !p.ExpiresAt.Equal(start.Add(720*time.Hour)) {
		t.Fatalf("group projection: %+v, %v", p, err)
	}
	duration = 61 * time.Second
	if _, err := call.Project(); err != ErrInvalid {
		t.Fatal("admitted time cannot exceed the call duration")
	}
}
