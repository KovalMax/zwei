package messagepush

import (
	"context"
	"time"
)

type MaintenanceRepository interface {
	ExpirePending(context.Context, int) (int64, error)
	PurgeProcessed(context.Context, int) (int64, error)
}

const (
	maintenanceInterval     = 30 * time.Second
	maintenanceBatchSize    = 500
	maintenanceBatchTimeout = 5 * time.Second
	maintenanceMaxBatches   = 20
)

// RunMaintenance expires pending intents and purges old terminal ones at
// startup and periodically thereafter. Senders create intents independently
// of push delivery configuration, so the service always starts this loop.
func RunMaintenance(ctx context.Context, repository MaintenanceRepository, report func(task string)) {
	ticker := time.NewTicker(maintenanceInterval)
	defer ticker.Stop()
	for {
		maintain(ctx, repository, report)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func maintain(ctx context.Context, repository MaintenanceRepository, report func(task string)) {
	tasks := []struct {
		name string
		run  func(context.Context, int) (int64, error)
	}{
		{"message_push_expiry", repository.ExpirePending},
		{"message_push_purge", repository.PurgeProcessed},
	}
	for _, task := range tasks {
		for range maintenanceMaxBatches {
			if ctx.Err() != nil {
				return
			}
			batchCtx, cancel := context.WithTimeout(ctx, maintenanceBatchTimeout)
			affected, err := task.run(batchCtx, maintenanceBatchSize)
			cancel()
			if err != nil {
				if ctx.Err() == nil && report != nil {
					report(task.name)
				}
				break
			}
			if affected < maintenanceBatchSize {
				break
			}
		}
	}
}
