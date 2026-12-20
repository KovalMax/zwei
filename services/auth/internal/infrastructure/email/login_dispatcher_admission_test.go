package email

import (
	"context"
	"testing"
	"testing/synctest"
	"time"
)

func TestLoginDispatcherAdmitsOnlyStartableBurst(t *testing.T) {
	for _, tt := range []struct {
		name        string
		workers     int
		wantStarted int
	}{
		{"eight workers", 8, 16},
		{"production sizing", 16, 24},
	} {
		t.Run(tt.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const requests = 24
				sent := make(chan struct{}, requests)
				dispatcher, err := NewLoginDispatcher(quickLoginSender{sent: sent}, tt.workers, 32)
				if err != nil {
					t.Fatal(err)
				}
				defer dispatcher.Close(t.Context())

				admitted := 0
				for range requests {
					if dispatcher.Submit("person@example.test", "12345678") {
						admitted++
					}
				}
				synctest.Wait()
				// The second wave starts at 15 seconds. A third wave
				// would wait 30 seconds, beyond the age limit.
				time.Sleep(30 * time.Second)
				synctest.Wait()
				if len(sent) != admitted || admitted != tt.wantStarted {
					t.Fatalf("admitted %d requests and sent %d codes, want %d for both", admitted, len(sent), tt.wantStarted)
				}
			})
		})
	}
}

func TestLoginDispatcherAdmissionUsesWorkerSchedule(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		sent := make(chan struct{}, 4)
		dispatcher, err := NewLoginDispatcher(quickLoginSender{sent: sent}, 1, 3)
		if err != nil {
			t.Fatal(err)
		}
		defer dispatcher.Close(t.Context())

		if !dispatcher.Submit("person@example.test", "12345678") {
			t.Fatal("idle worker refused first code")
		}
		synctest.Wait()
		if !dispatcher.Submit("person@example.test", "12345678") {
			t.Fatal("dispatcher refused the next start")
		}
		if dispatcher.Submit("person@example.test", "12345678") {
			t.Fatal("dispatcher accepted a code that would wait 30 seconds")
		}
		time.Sleep(12 * time.Second)
		if !dispatcher.Submit("person@example.test", "12345678") {
			t.Fatal("dispatcher refused a code it could now start within 18 seconds")
		}
		time.Sleep(18 * time.Second)
		synctest.Wait()
		if len(sent) != 3 {
			t.Fatalf("sent %d codes, want 3", len(sent))
		}
	})
}

func TestLoginDispatcherRechecksHeldReservationAtSubmit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		sent := make(chan struct{}, 3)
		dispatcher, err := NewLoginDispatcher(quickLoginSender{sent: sent}, 1, 3)
		if err != nil {
			t.Fatal(err)
		}
		defer dispatcher.Close(t.Context())

		delayed, ok := dispatcher.Reserve()
		if !ok {
			t.Fatal("idle worker refused reservation")
		}
		defer delayed.Cancel()
		// A later request can complete its database work first. By the
		// time this reservation submits, the worker is occupied until
		// the delayed reservation's original start deadline.
		time.Sleep(5 * time.Second)
		if !dispatcher.Submit("person@example.test", "12345678") {
			t.Fatal("dispatcher refused the later request")
		}
		synctest.Wait()
		if delayed.Submit("person@example.test", "12345678", func(context.Context) (bool, error) {
			return true, nil
		}) {
			t.Fatal("delayed reservation received a fresh start deadline")
		}
		if !dispatcher.Submit("person@example.test", "12345678") {
			t.Fatal("refused submission leaked its reservation")
		}
		time.Sleep(15 * time.Second)
		synctest.Wait()
		if len(sent) != 2 {
			t.Fatalf("sent %d codes, want 2", len(sent))
		}
	})
}
