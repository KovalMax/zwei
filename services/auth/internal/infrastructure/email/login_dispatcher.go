package email

import (
	"context"
	"errors"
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
	queuedAt        time.Time
}

// LoginDispatcher owns a fixed number of workers and a bounded in-memory
// queue. It is a best-effort, non-durable delivery mechanism.
type LoginDispatcher struct {
	mu     sync.Mutex
	closed bool
	queue  chan loginCodeMessage
	slots  chan struct{}
	cancel context.CancelFunc
	done   chan struct{}
	now    func() time.Time
}

const loginQueueMaxAge = 20 * time.Second

func NewLoginDispatcher(sender loginCodeSender, workers, capacity int) (*LoginDispatcher, error) {
	return newLoginDispatcher(sender, workers, capacity, 15*time.Second)
}

func newLoginDispatcher(sender loginCodeSender, workers, capacity int, occupancy time.Duration) (*LoginDispatcher, error) {
	if sender == nil || workers < 1 || workers > 16 || capacity < 1 || capacity > 256 {
		return nil, errors.New("invalid login email dispatcher configuration")
	}
	ctx, cancel := context.WithCancel(context.Background())
	d := &LoginDispatcher{queue: make(chan loginCodeMessage, capacity), slots: make(chan struct{}, capacity), cancel: cancel, done: make(chan struct{}), now: time.Now}
	var wg sync.WaitGroup
	wg.Add(workers)
	for range workers {
		go func() {
			defer wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case job := <-d.queue:
					<-d.slots
					if ctx.Err() != nil {
						return
					}
					// No queued code may begin preparation after its queue-age
					// limit, for eligible and decoy jobs alike.
					if d.now().Sub(job.queuedAt) >= loginQueueMaxAge {
						continue
					}
					// SMTP errors can contain private information in other
					// implementations. Never log the error or message.
					until := time.Now().Add(occupancy)
					prepareCtx, prepareCancel := context.WithTimeout(ctx, 5*time.Second)
					deliver, err := job.prepare(prepareCtx)
					prepareCancel()
					if err == nil && deliver && ctx.Err() == nil {
						sendCtx, sendCancel := context.WithTimeout(ctx, 10*time.Second)
						_ = sender.SendLoginCode(sendCtx, job.recipient, job.code)
						sendCancel()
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
							if !timer.Stop() {
								<-timer.C
							}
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
		for {
			select {
			case <-d.queue:
				<-d.slots
			default:
				close(d.done)
				return
			}
		}
	}()
	return d, nil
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
	dispatcher *LoginDispatcher
	once       sync.Once
}

func (d *LoginDispatcher) Reserve() (application.LoginOTPReservation, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return nil, false
	}
	select {
	case d.slots <- struct{}{}:
		return &loginReservation{dispatcher: d}, true
	default:
		return nil, false
	}
}

func (r *loginReservation) Cancel() {
	r.once.Do(func() { <-r.dispatcher.slots })
}

func (r *loginReservation) Submit(recipient, code string, prepare func(context.Context) (bool, error)) bool {
	accepted := false
	r.once.Do(func() {
		d := r.dispatcher
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.closed || prepare == nil {
			<-d.slots
			return
		}
		// A reservation owns a slot, so this send cannot block.
		d.queue <- loginCodeMessage{recipient: recipient, code: code, prepare: prepare, queuedAt: d.now()}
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
