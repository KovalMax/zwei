package postgres

import (
	"context"
	"errors"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/chat/internal/application"
)

func TestOrganization(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL")
	}
	ctx := t.Context()
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	owner, peer, member := uuid.New(), uuid.New(), uuid.New()
	users := []uuid.UUID{owner, peer, member}
	defer func() {
		_, err := db.Exec(ctx, `DELETE FROM users WHERE id = ANY($1)`, users)
		check(err)
	}()
	for _, id := range users {
		_, err := db.Exec(ctx, `INSERT INTO users (id,email,password_hash,display_name,kyc_status,email_verified_at) VALUES ($1,$2,'integration','Contact',1,now())`, id, id.String()+"@integration.test")
		check(err)
	}
	r := NewConversationRepository(db, "organization-integration-key")
	if !errors.Is(r.SetFavorite(ctx, owner, member, true), application.ErrConversationNotFound) {
		t.Fatal("unrelated account accepted")
	}
	d, err := r.Create(ctx, owner, peer)
	check(err)
	g, err := r.CreateGroup(ctx, owner, "Shared", []uuid.UUID{peer, member})
	check(err)
	for _, id := range []uuid.UUID{peer, member, peer} {
		check(r.SetFavorite(ctx, owner, id, true))
	}
	for _, id := range []uuid.UUID{d.ID, g.ID, d.ID} {
		check(r.SetPin(ctx, owner, id, true))
	}
	read := func(id uuid.UUID) application.Organization {
		t.Helper()
		o, err := r.Organization(ctx, id)
		check(err)
		return o
	}
	o := read(owner)
	if len(o.Contacts) != 2 || !slices.Equal(o.Favorites, []uuid.UUID{member, peer}) || !slices.Equal(o.Pins, []uuid.UUID{g.ID, d.ID}) || !slices.Equal(o.PinnedGroupIDs, []uuid.UUID{g.ID}) {
		t.Fatal("wrong contacts, pin or favorite order")
	}
	if other := read(member); len(other.Pins)+len(other.Favorites) != 0 {
		t.Fatal("preferences leaked")
	}
	newer, err := r.CreateGroup(ctx, owner, "More recent", []uuid.UUID{peer})
	check(err)
	page, err := r.ListGroupsPage(ctx, owner, 1, false, nil)
	check(err)
	if len(page.Items) != 1 || page.Items[0].ID != newer.ID || !slices.Equal(read(owner).PinnedGroupIDs, []uuid.UUID{g.ID}) {
		t.Fatal("older pin must remain available outside the first group page")
	}
	_, err = r.GetGroup(ctx, owner, g.ID)
	check(err)
	check(r.DeleteGroup(ctx, owner, newer.ID))
	check(r.SetArchived(ctx, owner, d.ID, true))
	if !errors.Is(r.SetPin(ctx, owner, d.ID, true), application.ErrConversationNotFound) {
		t.Fatal("archived conversation accepted")
	}
	check(r.SetArchived(ctx, owner, d.ID, false))
	check(r.SetPin(ctx, member, g.ID, true))
	check(r.SetFavorite(ctx, member, owner, true))
	check(r.LeaveGroup(ctx, member, g.ID))
	if len(read(member).Contacts) != 0 || !errors.Is(r.SetPin(ctx, member, g.ID, true), application.ErrConversationNotFound) {
		t.Fatal("inactive member retained access")
	}
	_, err = r.AddMember(ctx, owner, g.ID, member)
	check(err)
	if rejoined := read(member); len(rejoined.Favorites)+len(rejoined.Pins) != 0 || !slices.Equal(read(owner).Favorites, []uuid.UUID{peer}) {
		t.Fatal("rejoining resurrected preferences")
	}
	t.Run("concurrent loss of last two shared groups then rejoin", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		second, err := r.CreateGroup(ctx, owner, "Second shared group", []uuid.UUID{member})
		if err != nil {
			t.Fatal(err)
		}
		if err := r.SetFavorite(ctx, member, owner, true); err != nil {
			t.Fatal(err)
		}
		if err := r.SetFavorite(ctx, owner, member, true); err != nil {
			t.Fatal(err)
		}
		// Hold the first loss uncommitted until the second loss waits on the
		// same favorite rows. Neither transaction initially sees the other loss.
		first, err := db.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer first.Rollback(ctx)
		if _, err := first.Exec(ctx, `UPDATE conversation_members SET active=false, left_at=now() WHERE user_id=$1 AND conversation_id=$2`, member, g.ID); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- r.LeaveGroup(ctx, member, second.ID) }()
		waitErr := waitForLockWait(ctx, db, "UPDATE conversation_members SET active = false")
		commitErr := first.Commit(ctx)
		leaveErr := <-done
		if err := errors.Join(waitErr, commitErr, leaveErr); err != nil {
			t.Fatal(err)
		}
		if _, err := r.AddMember(ctx, owner, g.ID, member); err != nil {
			t.Fatal(err)
		}
		for _, user := range []uuid.UUID{owner, member} {
			o, err := r.Organization(ctx, user)
			if err != nil || len(o.Contacts) != 2 || slices.Contains(o.Favorites, member) || slices.Contains(o.Favorites, owner) {
				t.Fatalf("rejoin must restore contacts without restoring either favorite: %v", err)
			}
		}
		if err := r.DeleteGroup(ctx, owner, second.ID); err != nil {
			t.Fatal(err)
		}
	})
	check(r.DeleteGroup(ctx, owner, g.ID))
	if remaining := read(owner); len(remaining.Pins) != 0 || !slices.Equal(remaining.Favorites, []uuid.UUID{peer}) {
		t.Fatal("archive, group deletion or direct fallback failed")
	}
	for range 2 {
		check(r.SetFavorite(ctx, owner, peer, false))
		check(r.SetPin(ctx, owner, d.ID, false))
	}
	pinned := make(chan error, 1)
	go func() { pinned <- r.SetPin(ctx, owner, d.ID, true) }()
	archiveErr := r.SetArchived(ctx, owner, d.ID, true)
	if err := <-pinned; err != nil && !errors.Is(err, application.ErrConversationNotFound) {
		t.Fatal(err)
	}
	check(archiveErr)
	check(r.SetArchived(ctx, owner, d.ID, false))
	if final := read(owner); len(final.Pins)+len(final.Favorites) != 0 {
		t.Fatal("concurrent pin survived archive or favorite deletion failed")
	}
}
