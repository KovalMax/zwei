package messagepush

import (
	"context"
	"errors"
	"testing"
	"time"
)

type maintenanceFake struct {
	expire, purge func(context.Context, int) (int64, error)
}

func (m maintenanceFake) ExpirePending(ctx context.Context, limit int) (int64, error) {
	return m.expire(ctx, limit)
}

func (m maintenanceFake) PurgeProcessed(ctx context.Context, limit int) (int64, error) {
	return m.purge(ctx, limit)
}

func TestRunMaintenanceStartsImmediatelyAndBoundsThePass(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	expiryBatches := 0
	purges := 0
	repo := maintenanceFake{
		expire: func(batchCtx context.Context, limit int) (int64, error) {
			expiryBatches++
			if deadline, ok := batchCtx.Deadline(); !ok || time.Until(deadline) > maintenanceBatchTimeout {
				t.Error("expiry batch has no bounded deadline")
			}
			if limit != maintenanceBatchSize {
				t.Errorf("expiry limit=%d, want %d", limit, maintenanceBatchSize)
			}
			return int64(limit), nil
		},
		purge: func(_ context.Context, limit int) (int64, error) {
			purges++
			if expiryBatches != maintenanceMaxBatches || limit != maintenanceBatchSize {
				t.Errorf("expiry batches=%d purge limit=%d, want %d and %d", expiryBatches, limit, maintenanceMaxBatches, maintenanceBatchSize)
			}
			cancel()
			return int64(limit), nil
		},
	}
	RunMaintenance(ctx, repo, nil)
	if purges != 1 {
		t.Fatalf("purge calls=%d, want one startup call before cancellation", purges)
	}
}

func TestMaintenancePurgesAfterExpiryError(t *testing.T) {
	purgeCalls := 0
	repo := maintenanceFake{
		expire: func(context.Context, int) (int64, error) { return 0, errors.New("database failure") },
		purge: func(context.Context, int) (int64, error) {
			purgeCalls++
			return 0, nil
		},
	}
	var failures []string
	maintain(t.Context(), repo, func(task string) { failures = append(failures, task) })
	if len(failures) != 1 || failures[0] != "message_push_expiry" || purgeCalls != 1 {
		t.Fatalf("reported tasks=%v purge calls=%d, want expiry failure and one purge", failures, purgeCalls)
	}
}
