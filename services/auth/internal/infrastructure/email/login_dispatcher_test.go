package email

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type blockingLoginSender struct{ started chan struct{} }

type quickLoginSender struct{ sent chan struct{} }

type gateLoginSender struct{ started, release chan struct{} }

func (s gateLoginSender) SendLoginCode(ctx context.Context, _, _ string) error {
	close(s.started)
	select {
	case <-s.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestLoginDispatcherDropsAgedRealAndDecoyJobs(t *testing.T) {
	sender := gateLoginSender{started: make(chan struct{}), release: make(chan struct{})}
	d, err := newLoginDispatcher(sender, 1, 3, time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now()
	var offset atomic.Int64
	d.now = func() time.Time { return base.Add(time.Duration(offset.Load())) }
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	defer d.Close(ctx)
	if !d.Submit("a@example.test", "12345678") {
		t.Fatal("first job rejected")
	}
	select {
	case <-sender.started:
	case <-ctx.Done():
		t.Fatal("sender did not start")
	}
	var prepared atomic.Int32
	for i := 0; i < 3; i++ {
		r, ok := d.Reserve()
		if !ok {
			t.Fatal("queue reservation rejected")
		}
		if !r.Submit("ignored@example.test", "12345678", func(context.Context) (bool, error) { prepared.Add(1); return false, nil }) {
			t.Fatal("queue submit rejected")
		}
	}
	offset.Store(int64(21 * time.Second))
	close(sender.release)
	// Wait for workers to discard all queued jobs, then enqueue an unexpired
	// sentinel. A completed sentinel proves every older entry was processed.
	for {
		r, ok := d.Reserve()
		if ok {
			done := make(chan struct{})
			if !r.Submit("", "", func(context.Context) (bool, error) { close(done); return false, nil }) {
				t.Fatal("sentinel rejected")
			}
			select {
			case <-done:
			case <-ctx.Done():
				t.Fatal("queue did not drain")
			}
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("aged jobs did not release queue")
		default:
			time.Sleep(time.Millisecond)
		}
	}
	if prepared.Load() != 0 {
		t.Fatal("aged queued job reached preparation")
	}
}

func (s quickLoginSender) SendLoginCode(context.Context, string, string) error {
	s.sent <- struct{}{}
	return nil
}

func TestLoginDispatcherUsesEqualBoundedOccupancyForDecoys(t *testing.T) {
	sender := quickLoginSender{sent: make(chan struct{}, 1)}
	d, err := newLoginDispatcher(sender, 1, 1, 100*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	defer d.Close(ctx)
	if !d.Submit("recipient@example.test", "12345678") {
		t.Fatal("first job rejected")
	}
	select {
	case <-sender.sent:
	case <-ctx.Done():
		t.Fatal("first job did not send")
	}
	started := make(chan struct{})
	r, ok := d.Reserve()
	if !ok {
		t.Fatal("decoy reservation failed")
	}
	if !r.Submit("", "", func(context.Context) (bool, error) { close(started); return false, nil }) {
		t.Fatal("decoy submit failed")
	}
	select {
	case <-started:
		t.Fatal("real job released its worker early")
	case <-time.After(40 * time.Millisecond):
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("decoy job did not start")
	}
	select {
	case <-sender.sent:
		t.Fatal("decoy caused email")
	default:
	}
	third := make(chan struct{})
	r, ok = d.Reserve()
	if !ok {
		t.Fatal("third reservation failed")
	}
	if !r.Submit("", "", func(context.Context) (bool, error) { close(third); return false, nil }) {
		t.Fatal("third job rejected")
	}
	select {
	case <-third:
		t.Fatal("decoy released its worker early")
	case <-time.After(40 * time.Millisecond):
	}
	select {
	case <-third:
	case <-ctx.Done():
		t.Fatal("third job did not start")
	}
}

func (s blockingLoginSender) SendLoginCode(ctx context.Context, _, _ string) error {
	s.started <- struct{}{}
	<-ctx.Done()
	return ctx.Err()
}

func TestLoginDispatcherReservesCapacityBeforeLookup(t *testing.T) {
	d, err := NewLoginDispatcher(blockingLoginSender{started: make(chan struct{}, 1)}, 1, 3)
	if err != nil {
		t.Fatal(err)
	}
	var accepted atomic.Int32
	var attempted atomic.Int32
	var group sync.WaitGroup
	start := make(chan struct{})
	release := make(chan struct{})
	for range 32 {
		group.Add(1)
		go func() {
			defer group.Done()
			<-start
			reservation, ok := d.Reserve()
			attempted.Add(1)
			if !ok {
				return
			}
			accepted.Add(1)
			<-release
			reservation.Cancel()
			reservation.Cancel()
		}()
	}
	close(start)
	// Wait for all concurrent attempts without releasing the held reservations.
	deadline := time.Now().Add(time.Second)
	for attempted.Load() < 32 {
		if time.Now().After(deadline) {
			t.Fatal("reservations stalled")
		}
		time.Sleep(time.Millisecond)
	}
	close(release)
	group.Wait()
	if accepted.Load() != 3 {
		t.Fatalf("reservations=%d", accepted.Load())
	}
	r, ok := d.Reserve()
	if !ok {
		t.Fatal("cancel leaked capacity")
	}
	r.Cancel()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if err := d.Close(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestLoginDispatcherBoundedQueueAndShutdown(t *testing.T) {
	sender := blockingLoginSender{started: make(chan struct{}, 1)}
	d, err := NewLoginDispatcher(sender, 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	if !d.Submit("a@example.test", "12345678") {
		t.Fatal("first message rejected")
	}
	select {
	case <-sender.started:
	case <-time.After(time.Second):
		t.Fatal("worker did not start")
	}
	if !d.Submit("b@example.test", "87654321") || d.Submit("c@example.test", "00000000") {
		t.Fatal("queue capacity not enforced")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if err := d.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if d.Submit("d@example.test", "00000000") {
		t.Fatal("accepted after shutdown")
	}
	if err := d.Close(ctx); err != nil {
		t.Fatal("shutdown must be idempotent")
	}
}
