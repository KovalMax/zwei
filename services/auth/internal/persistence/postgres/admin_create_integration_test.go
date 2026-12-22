package postgres

import (
	"context"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

func openAdminCreateTest(t *testing.T) (context.Context, *pgxpool.Pool, string) {
	t.Helper()
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL for PostgreSQL integration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	email := uuid.NewString() + "@example.test"
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := db.Exec(cleanupCtx, `DELETE FROM users WHERE email=$1`, email); err != nil {
			t.Errorf("delete the test account: %v", err)
		}
	})
	return ctx, db, email
}

func TestCreateAdminReportsEmailConflictWithoutChangingTheAccount(t *testing.T) {
	for _, existing := range []string{"ordinary user", "administrator"} {
		t.Run(existing, func(t *testing.T) {
			ctx, db, email := openAdminCreateTest(t)
			repo := NewRepository(db, nil)
			var err error
			if existing == "administrator" {
				err = repo.CreateAdmin(ctx, email, "original-hash", "Original")
			} else {
				_, _, err = repo.CreateUserWithDevice(ctx, application.CreateUserParams{
					Email: email, PasswordHash: "original-hash", DisplayName: "Original", ClientDeviceID: "admin-conflict-device",
					KYCStatus: user.KYCActive, EmailVerified: true,
				})
			}
			if err != nil {
				t.Fatalf("initial insert: %v", err)
			}
			account := func() (admin bool, passwordHash, displayName, row string) {
				t.Helper()
				if err := db.QueryRow(ctx, `SELECT is_admin, password_hash, display_name, to_jsonb(u)::text FROM users u WHERE email=$1`, email).
					Scan(&admin, &passwordHash, &displayName, &row); err != nil {
					t.Fatal(err)
				}
				return admin, passwordHash, displayName, row
			}
			admin, passwordHash, displayName, before := account()
			if admin != (existing == "administrator") || passwordHash != "original-hash" || displayName != "Original" {
				t.Fatalf("unexpected initial account: admin=%v display name=%q", admin, displayName)
			}
			if err := repo.CreateAdmin(ctx, email, "replacement-hash", "Replacement"); !errors.Is(err, application.ErrEmailAlreadyRegistered) {
				t.Errorf("conflicting insert: want %v, got %v", application.ErrEmailAlreadyRegistered, err)
			}
			if _, _, _, after := account(); after != before {
				t.Error("conflicting insert modified the existing account")
			}
		})
	}
}

func TestConcurrentCreateAdminReportsOneSuccess(t *testing.T) {
	ctx, db, email := openAdminCreateTest(t)
	repo := NewRepository(db, nil)
	// An uncommitted row with the same email holds both attempts inside their
	// INSERT. Rolling it back lets them compete for the address.
	barrier, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// Deferred calls run in reverse: release the barrier, join the attempts it
	// blocks, and only then let the test cleanup delete the account.
	var attempts sync.WaitGroup
	defer attempts.Wait()
	defer func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := barrier.Rollback(cleanupCtx); err != nil && !errors.Is(err, pgx.ErrTxClosed) {
			t.Errorf("release the barrier: %v", err)
		}
	}()
	var barrierPID int
	if err := barrier.QueryRow(ctx, `INSERT INTO users(email,password_hash,display_name) VALUES($1,'barrier','Barrier') RETURNING pg_backend_pid()`, email).Scan(&barrierPID); err != nil {
		t.Fatal(err)
	}
	results := make(chan error, 2)
	for range 2 {
		attempts.Go(func() { results <- repo.CreateAdmin(ctx, email, "hash", "Administrator") })
	}
	// Stop observing before ctx expires, so a stalled observation cannot cancel
	// an attempt whose INSERT might still commit on the server.
	observeCtx, stopObserving := context.WithTimeout(ctx, 10*time.Second)
	defer stopObserving()
	for waiting := 0; waiting != 2; {
		if err := db.QueryRow(observeCtx, `SELECT count(*) FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))`, barrierPID).Scan(&waiting); err != nil {
			t.Fatalf("both attempts must wait for the uncommitted email: %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := barrier.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	created, conflicts := 0, 0
	for range 2 {
		switch err := <-results; {
		case err == nil:
			created++
		case errors.Is(err, application.ErrEmailAlreadyRegistered):
			conflicts++
		default:
			t.Errorf("concurrent insert: %v", err)
		}
	}
	if created != 1 || conflicts != 1 {
		t.Fatalf("created=%d conflicts=%d, want one of each", created, conflicts)
	}
}

func TestCreateAdminPreservesDatabaseFailure(t *testing.T) {
	ctx, db, email := openAdminCreateTest(t)
	err := NewRepository(db, nil).CreateAdmin(ctx, email, "hash", " ")
	var failure *pgconn.PgError
	if errors.Is(err, application.ErrEmailAlreadyRegistered) || !errors.As(err, &failure) || failure.ConstraintName != "users_display_name_not_blank" {
		t.Fatalf("want the original constraint failure, got %v", err)
	}
}
