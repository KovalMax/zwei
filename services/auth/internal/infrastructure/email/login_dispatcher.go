package email

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

type loginCodeSender interface {
	SendLoginCode(context.Context, string, string) error
}

type loginCodeMessage struct {
	recipient, code string
	prepare         func(context.Context) (bool, error)
	startDeadline   time.Time
}

// LoginDispatcher owns a fixed number of workers and a bounded in-memory
// queue. It is a best-effort, non-durable delivery mechanism that refuses
// work if the worker schedule cannot fit it before its start deadline.
type LoginDispatcher struct {
	mu        sync.Mutex
	closed    bool
	reserved  int
	queued    int // includes jobs received by a worker that has yet to record its start
	busyUntil []time.Time

	queue     chan loginCodeMessage
	occupancy time.Duration
	cancel    context.CancelFunc
	done      chan struct{}
}

const (
	loginWorkerOccupancy = 15 * time.Second
	// The database holds an undelivered reservation for 25 seconds, with
	// up to five seconds needed for preparation once a worker starts.
	loginQueueMaxAge = 20 * time.Second
	loginStartMargin = time.Second
)

func NewLoginDispatcher(sender loginCodeSender, workers, capacity int) (*LoginDispatcher, error) {
	return newLoginDispatcher(sender, workers, capacity, loginWorkerOccupancy)
}

func newLoginDispatcher(sender loginCodeSender, workers, capacity int, occupancy time.Duration) (*LoginDispatcher, error) {
	if sender == nil || workers < 1 || workers > 16 || capacity < 1 || capacity > 256 || occupancy <= 0 {
		return nil, errors.New("invalid login email dispatcher configuration")
	}
	ctx, cancel := context.WithCancel(context.Background())
	d := &LoginDispatcher{
		queue:     make(chan loginCodeMessage, capacity),
		busyUntil: make([]time.Time, workers),
		occupancy: occupancy,
		cancel:    cancel,
		done:      make(chan struct{}),
	}
	var wg sync.WaitGroup
	wg.Add(workers)
	for worker := range workers {
		go func() {
			defer wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case job := <-d.queue:
					until, current := d.begin(worker, job.startDeadline)
					if ctx.Err() != nil {
						return
					}
					// Keep the age check as a backstop if a worker runs late.
					if !current {
						slog.WarnContext(ctx, "login email job expired")
						continue
					}
					// SMTP errors can contain private information in other
					// implementations. Never log the error or message.
					prepareCtx, prepareCancel := context.WithTimeout(ctx, 5*time.Second)
					deliver, err := job.prepare(prepareCtx)
					prepareCancel()
					if err != nil && ctx.Err() == nil {
						slog.ErrorContext(ctx, "login email preparation failed")
					}
					if err == nil && deliver && ctx.Err() == nil {
						sendCtx, sendCancel := context.WithTimeout(ctx, 10*time.Second)
						err := sender.SendLoginCode(sendCtx, job.recipient, job.code)
						sendCancel()
						if err != nil && ctx.Err() == nil {
							slog.ErrorContext(ctx, "login email delivery failed")
						}
					}
					// Real and decoy jobs occupy a worker for the same bounded
					// period, reducing queue-saturation eligibility leakage.
					job.recipient = ""
					job.code = ""
					job.prepare = nil
					if remaining := time.Until(until); remaining > 0 {
						timer := time.NewTimer(remaining)
						select {
						case <-timer.C:
						case <-ctx.Done():
							timer.Stop()
							return
						}
					}
				}
			}
		}()
	}
	go func() {
		wg.Wait()
		// Release queued credentials once no worker can receive them.
		d.mu.Lock()
		for d.queued > 0 {
			<-d.queue
			d.queued--
		}
		d.mu.Unlock()
		close(d.done)
	}()
	return d, nil
}

// begin releases the queued job and records its occupancy under the same lock
// that admission uses to read the worker schedule.
func (d *LoginDispatcher) begin(worker int, deadline time.Time) (time.Time, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.queued--
	now := time.Now()
	if !now.Before(deadline) {
		return time.Time{}, false
	}
	until := now.Add(d.occupancy)
	d.busyUntil[worker] = until
	return until, true
}

// startsBy estimates worker starts in queue order. Every job uses the same
// occupancy regardless of eligibility. The caller holds mu.
func (d *LoginDispatcher) startsBy(now, deadline time.Time) int {
	latest := deadline.Add(-loginStartMargin)
	starts := 0
	for _, busyUntil := range d.busyUntil {
		free := now
		if busyUntil.After(free) {
			free = busyUntil
		}
		if !free.After(latest) {
			starts += 1 + int(latest.Sub(free)/d.occupancy)
		}
	}
	return starts
}

// Submit never blocks and reports only queue admission, not delivery.
func (d *LoginDispatcher) Submit(recipient, code string) bool {
	r, ok := d.Reserve()
	if !ok {
		return false
	}
	defer r.Cancel()
	return r.Submit(recipient, code, func(context.Context) (bool, error) { return true, nil })
}

type loginReservation struct {
	dispatcher    *LoginDispatcher
	startDeadline time.Time
	once          sync.Once
}

// Reserve claims capacity before database work. The start deadline is measured
// from this point since the database may create a pending code before Submit.
func (d *LoginDispatcher) Reserve() (application.LoginOTPReservation, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	outstanding := d.reserved + d.queued
	now := time.Now()
	deadline := now.Add(loginQueueMaxAge)
	if d.closed || outstanding >= cap(d.queue) || outstanding >= d.startsBy(now, deadline) {
		return nil, false
	}
	d.reserved++
	return &loginReservation{dispatcher: d, startDeadline: deadline}, true
}

func (r *loginReservation) Cancel() {
	r.once.Do(func() {
		d := r.dispatcher
		d.mu.Lock()
		defer d.mu.Unlock()
		d.reserved--
	})
}

func (r *loginReservation) Submit(recipient, code string, prepare func(context.Context) (bool, error)) bool {
	accepted := false
	r.once.Do(func() {
		d := r.dispatcher
		d.mu.Lock()
		defer d.mu.Unlock()
		d.reserved--
		// Submissions can arrive out of reservation order. Recheck against
		// queued jobs ahead of this one without restarting its deadline.
		if d.closed || prepare == nil || d.queued >= d.startsBy(time.Now(), r.startDeadline) {
			return
		}
		// The reservation already owns space in the queue.
		d.queued++
		d.queue <- loginCodeMessage{recipient: recipient, code: code, prepare: prepare, startDeadline: r.startDeadline}
		accepted = true
	})
	return accepted
}

// Close cancels active sends, discards pending messages and waits up to the
// caller's deadline. Sender implementations must bound their own I/O.
func (d *LoginDispatcher) Close(ctx context.Context) error {
	d.mu.Lock()
	if !d.closed {
		d.closed = true
		d.cancel()
	}
	d.mu.Unlock()
	select {
	case <-d.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
