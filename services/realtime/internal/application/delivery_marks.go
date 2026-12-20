package application

import (
	"context"
	"sync"
	"time"

	"github.com/KovalMax/zwei/services/shared/messaging"
)

const (
	deliveryMarkQueueCapacity = 8192
	deliveryMarkBatchSize     = 1000
	deliveryMarkWriteTimeout  = 5 * time.Second
	deliveryMarkDrainTimeout  = 2 * time.Second
)

// DeliveryMarkWriter records live socket queue admissions and honors cancellation.
type DeliveryMarkWriter interface {
	MarkDeliveredBatch(context.Context, []messaging.DeliveryMark) error
}

type deliveryMarkQueue struct {
	mu       sync.Mutex
	wake     chan struct{}
	pending  []messaging.DeliveryMark
	known    map[messaging.DeliveryMark]struct{} // Queued and in-flight pairs.
	limit    int
	overflow int
	closed   bool
}

func newDeliveryMarkQueue(limit int) *deliveryMarkQueue {
	return &deliveryMarkQueue{
		wake:  make(chan struct{}, 1),
		known: make(map[messaging.DeliveryMark]struct{}),
		limit: limit,
	}
}

// enqueue does no I/O and drops excess marks so the corresponding rows stay
// pending for replay. A publication submits all its admitted pairs together.
func (q *deliveryMarkQueue) enqueue(marks []messaging.DeliveryMark) {
	if len(marks) == 0 {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return
	}
	for _, mark := range marks {
		if _, exists := q.known[mark]; exists {
			continue
		}
		if len(q.known) == q.limit {
			q.overflow++
			continue
		}
		q.known[mark] = struct{}{}
		q.pending = append(q.pending, mark)
	}
	q.signal()
}

func (q *deliveryMarkQueue) signal() {
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

func (q *deliveryMarkQueue) take() []messaging.DeliveryMark {
	q.mu.Lock()
	defer q.mu.Unlock()
	count := min(len(q.pending), deliveryMarkBatchSize)
	marks := q.pending[:count:count]
	q.pending = q.pending[count:]
	if len(q.pending) > 0 {
		q.signal()
	} else {
		q.pending = nil
	}
	return marks
}

func (q *deliveryMarkQueue) complete(marks []messaging.DeliveryMark) int {
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, mark := range marks {
		delete(q.known, mark)
	}
	overflow := q.overflow
	q.overflow = 0
	return overflow
}

func (q *deliveryMarkQueue) stop() ([]messaging.DeliveryMark, int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.closed = true
	marks, overflow := q.pending, q.overflow
	q.pending, q.known, q.overflow = nil, nil, 0
	return marks, overflow
}

// RunDeliveryMarks is owned by the realtime service. Run it once per hub.
// Failed writes leave pending rows eligible for replay. On cancellation the
// worker stops accepting marks and drains those still queued within one deadline.
func (h *Hub) RunDeliveryMarks(ctx context.Context, writer DeliveryMarkWriter) {
	queue := h.deliveryMarks
	var overflow, failed int
	record := func(ctx context.Context, marks []messaging.DeliveryMark) {
		writeCtx, cancel := context.WithTimeout(ctx, deliveryMarkWriteTimeout)
		defer cancel()
		if err := writer.MarkDeliveredBatch(writeCtx, marks); err != nil {
			failed += len(marks)
		}
	}

	var lastWarning time.Time
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			continue
		case <-queue.wake:
		}
		if ctx.Err() != nil {
			break
		}
		marks := queue.take()
		if len(marks) == 0 {
			continue
		}
		record(ctx, marks)
		overflow += queue.complete(marks)
		if overflow+failed > 0 && time.Since(lastWarning) >= time.Minute {
			h.logger.WarnContext(ctx, "live delivery marks deferred to replay", "overflow_marks", overflow, "failed_marks", failed)
			overflow, failed, lastWarning = 0, 0, time.Now()
		}
	}

	marks, dropped := queue.stop()
	overflow += dropped
	drainCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), deliveryMarkDrainTimeout)
	defer cancel()
	for len(marks) > 0 && drainCtx.Err() == nil {
		count := min(len(marks), deliveryMarkBatchSize)
		record(drainCtx, marks[:count:count])
		marks = marks[count:]
	}
	if overflow+failed+len(marks) > 0 {
		h.logger.WarnContext(drainCtx, "live delivery marks deferred to replay", "overflow_marks", overflow, "failed_marks", failed, "unwritten_shutdown_marks", len(marks))
	}
}
