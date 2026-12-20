package messagepush

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

type queuedRepository struct {
	repositoryFake
	pending     []Intent
	inFlight    int
	maxClaimed  int
	completions chan uuid.UUID
	retries     chan error
}

func (r *queuedRepository) Claim(_ context.Context, limit int) ([]Intent, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	count := min(limit, len(r.pending))
	claimed := r.pending[:count]
	r.pending = r.pending[count:]
	r.inFlight += count
	r.maxClaimed = max(r.maxClaimed, r.inFlight)
	return claimed, nil
}

func (r *queuedRepository) Complete(_ context.Context, event Intent) error {
	r.mu.Lock()
	r.inFlight--
	r.mu.Unlock()
	r.completions <- event.ID
	return nil
}

func (r *queuedRepository) Retry(ctx context.Context, _ Intent) error {
	r.mu.Lock()
	r.inFlight--
	r.mu.Unlock()
	r.retries <- ctx.Err()
	return nil
}

func TestDispatcherRunDrainsOtherIntentsAndReleasesBlockedClaimOnShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	const total = 24
	intents := make([]Intent, total)
	for i := range intents {
		intents[i] = Intent{ID: uuid.New(), MessageID: uuid.New(), RecipientID: uuid.New()}
	}
	first := intents[0]
	repo := &queuedRepository{
		repositoryFake: repositoryFake{
			subscriptions: []Subscription{{ID: uuid.New()}},
			eligibility:   map[uuid.UUID]bool{first.ID: true},
		},
		pending: intents, completions: make(chan uuid.UUID, total), retries: make(chan error, total),
	}
	sender := &intentBlockingSender{blockedMessage: first.MessageID, blocked: make(chan struct{}), release: make(chan struct{})}
	done := make(chan struct{})
	go func() {
		New(repo, presenceFake{}, sender).Run(ctx, time.Hour, nil)
		close(done)
	}()
	deadline := time.After(5 * time.Second)
	select {
	case <-sender.blocked:
	case <-deadline:
		t.Fatal("first provider request did not start")
	}
	for i := 1; i < total; i++ {
		select {
		case id := <-repo.completions:
			if id == first.ID {
				t.Fatal("blocked intent completed before its provider request returned")
			}
		case <-deadline:
			t.Fatalf("drained %d of %d suppressed intents while the provider was blocked", i-1, total-1)
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("dispatcher did not join its workers at shutdown")
	}
	if repo.inFlight != 0 || repo.maxClaimed > messagePushWorkers || len(repo.retries) != 1 {
		t.Fatalf("remaining claims=%d peak claims=%d retries=%d, want all released within %d workers and one retry", repo.inFlight, repo.maxClaimed, len(repo.retries), messagePushWorkers)
	}
	if err := <-repo.retries; err != nil {
		t.Fatalf("shutdown retry inherited cancellation: %v", err)
	}
}
