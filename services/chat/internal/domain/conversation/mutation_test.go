package conversation

import (
	"errors"
	"testing"
	"time"
)

func TestMutationWindow(t *testing.T) {
	created := time.Unix(100, 0)
	for _, test := range []struct {
		delete bool
		window time.Duration
	}{{false, 15 * time.Minute}, {true, 24 * time.Hour}} {
		m := Message{CreatedAt: created, Revision: 2, Kind: "user", ContentType: "text"}
		end := created.Add(test.window)
		before := end.Add(-time.Microsecond)
		change := Mutation{Revision: 2, Delete: test.delete}
		if err := change.Check(m, before); err != nil {
			t.Fatal(err)
		}
		if !errors.Is(change.Check(m, end), ErrMutationClosed) {
			t.Fatal("deadline must be exclusive")
		}
		m.ExpiresAt = &before
		if !errors.Is(change.Check(m, before), ErrMessageUnavailable) {
			t.Fatal("expired")
		}
		m.ExpiresAt = nil
		m.Revision++
		if !errors.Is(change.Check(m, before), ErrStaleMessage) {
			t.Fatal("stale")
		}
		m.DeletedAt = &before
		change.Revision++
		if !errors.Is(change.Check(m, before), ErrMutationClosed) {
			t.Fatal("terminal")
		}
	}
}
