package email

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

type blockingLoginSender struct{ started chan struct{} }

type quickLoginSender struct{ sent chan struct{} }

type failedLoginSender struct{}

func (failedLoginSender) SendLoginCode(context.Context, string, string) error {
	return errors.New("private SMTP detail")
}

func TestLoginWorkerLogsFailuresWithoutPrivateData(t *testing.T) {
	var buf bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	defer slog.SetDefault(previous)
	synctest.Test(t, func(t *testing.T) {
		d, err := newLoginDispatcher(failedLoginSender{}, 1, 3, time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		defer d.Close(t.Context())
		for _, prepare := range []func(context.Context) (bool, error){
			func(context.Context) (bool, error) { return false, errors.New("private storage detail") },
			func(context.Context) (bool, error) { return true, nil },
			func(context.Context) (bool, error) { return false, nil },
		} {
			r, ok := d.Reserve()
			if !ok || !r.Submit("private@example.test", "12345678", prepare) {
				t.Fatal("job rejected")
			}
			time.Sleep(2 * time.Millisecond)
			synctest.Wait()
		}
	})
	logs := buf.String()
	if strings.Count(logs, "\n") != 2 || !strings.Contains(logs, "preparation failed") ||
		!strings.Contains(logs, "delivery failed") || strings.Contains(logs, "private") || strings.Contains(logs, "12345678") {
		t.Fatal("missing or unsafe login worker diagnostics")
	}
}

func TestLoginDispatcherDropsAgedRealAndDecoyJobs(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		d, err := newLoginDispatcher(quickLoginSender{sent: make(chan struct{}, 3)}, 1, 3, time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		defer d.Close(t.Context())
		submit := func(prepare func(context.Context) (bool, error)) {
			t.Helper()
			r, ok := d.Reserve()
			if !ok || !r.Submit("person@example.test", "12345678", prepare) {
				t.Fatal("job rejected")
			}
		}
		// Hold the worker beyond both its preparation timeout and occupancy
		// to exercise the age backstop when predicted starts are missed.
		submit(func(context.Context) (bool, error) {
			time.Sleep(21 * time.Second)
			return false, nil
		})
		synctest.Wait()
		prepared := 0
		for _, deliver := range []bool{true, false, false} {
			submit(func(context.Context) (bool, error) {
				prepared++
				return deliver, nil
			})
		}
		time.Sleep(21 * time.Second)
		synctest.Wait()
		sentinel := false
		submit(func(context.Context) (bool, error) {
			sentinel = true
			return false, nil
		})
		synctest.Wait()
		if !sentinel {
			t.Fatal("aged jobs did not release queue")
		}
		if prepared != 0 {
			t.Fatalf("prepared %d aged jobs", prepared)
		}
	})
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
	for _, tt := range []struct {
		name        string
		workers     int
		wantReserve int32
	}{
		{"queue capacity", 2, 3},
		{"start deadline", 1, 2},
	} {
		t.Run(tt.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				d, err := NewLoginDispatcher(blockingLoginSender{started: make(chan struct{}, 1)}, tt.workers, 3)
				if err != nil {
					t.Fatal(err)
				}
				defer d.Close(t.Context())
				var accepted atomic.Int32
				var group sync.WaitGroup
				start := make(chan struct{})
				release := make(chan struct{})
				for range 32 {
					group.Go(func() {
						<-start
						reservation, ok := d.Reserve()
						if !ok {
							return
						}
						accepted.Add(1)
						<-release
						reservation.Cancel()
						reservation.Cancel()
					})
				}
				close(start)
				synctest.Wait()
				close(release)
				group.Wait()
				if got := accepted.Load(); got != tt.wantReserve {
					t.Fatalf("reservations=%d, want %d", got, tt.wantReserve)
				}
				r, ok := d.Reserve()
				if !ok {
					t.Fatal("cancel leaked capacity")
				}
				r.Cancel()
			})
		})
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
