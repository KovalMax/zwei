package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestBrowserInvitationRegistrationRollbackAndReplacement(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL for PostgreSQL integration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	repo := NewRepository(db, nil)
	owner, device := createPushTestUser(t, ctx, repo, db)
	defer db.Exec(context.Background(), `DELETE FROM users WHERE id=$1`, owner)
	browser, generation := uuid.New(), uuid.New()
	defer db.Exec(context.Background(), `DELETE FROM browser_auth_heads WHERE browser_id=$1`, browser)
	oldToken := uuid.NewString()
	oldHash := sha256.Sum256([]byte(oldToken))
	if err := repo.CreateBrowserSession(ctx, browser, generation, owner, device, oldHash[:], 1, time.Now().Add(time.Hour), func(user.Session) error { return nil }); err != nil {
		t.Fatal(err)
	}
	email := uuid.NewString() + "@example.test"
	// The ordinary registration repository path classifies only the users
	// email constraint, preserving all other PostgreSQL failures.
	ordinary := application.CreateUserParams{Email: email, DisplayName: "Pending", ClientDeviceID: "ordinary-device", KYCStatus: user.KYCPending}
	if _, _, err := repo.CreateUserWithDevice(ctx, ordinary); err != nil {
		t.Fatal(err)
	}
	if _, _, err := repo.CreateUserWithDevice(ctx, ordinary); !errors.Is(err, application.ErrEmailAlreadyRegistered) {
		t.Fatalf("duplicate email classification: %v", err)
	}
	if _, err := db.Exec(ctx, `DELETE FROM users WHERE email=$1`, email); err != nil {
		t.Fatal(err)
	}
	invite := sha256.Sum256([]byte(uuid.NewString()))
	if _, err := db.Exec(ctx, `INSERT INTO invitation_codes(email,code_hash,created_by,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')`, email, invite[:], owner); err != nil {
		t.Fatal(err)
	}
	defer db.Exec(context.Background(), `DELETE FROM invitation_codes WHERE code_hash=$1`, invite[:])
	defer db.Exec(context.Background(), `DELETE FROM users WHERE email=$1`, email)
	p := application.CreateUserParams{Email: email, PasswordHash: "hash", DisplayName: "Invited", ClientDeviceID: "device", InvitationCode: invite[:]}
	current := &application.BrowserCredential{BrowserID: browser, Generation: generation, RefreshToken: oldToken}
	next := sha256.Sum256([]byte(uuid.NewString()))
	newGeneration := uuid.New()
	failure := errors.New("issue failed")
	if err := repo.RegisterBrowserInvitation(ctx, p, current, browser, newGeneration, next[:], time.Now().Add(time.Hour), func(user.Session) error { return failure }); !errors.Is(err, failure) {
		t.Fatalf("issue failure: %v", err)
	}
	var users int
	var redeemed bool
	if err := db.QueryRow(ctx, `SELECT (SELECT count(*) FROM users WHERE email=$1), (SELECT redeemed_at IS NOT NULL FROM invitation_codes WHERE code_hash=$2)`, email, invite[:]).Scan(&users, &redeemed); err != nil || users != 0 || redeemed {
		t.Fatalf("rollback users=%d redeemed=%v err=%v", users, redeemed, err)
	}
	if err := repo.RegisterBrowserInvitation(ctx, p, current, browser, newGeneration, next[:], time.Now().Add(time.Hour), func(user.Session) error { return nil }); err != nil {
		t.Fatal(err)
	}
	var status user.KYCStatus
	var verified bool
	if err := db.QueryRow(ctx, `SELECT kyc_status,email_verified_at IS NOT NULL FROM users WHERE email=$1`, email).Scan(&status, &verified); err != nil || status != user.KYCActive || !verified {
		t.Fatalf("invited account status=%v verified=%v err=%v", status, verified, err)
	}
	if err := repo.RegisterBrowserInvitation(ctx, p, current, browser, uuid.New(), next[:], time.Now().Add(time.Hour), func(user.Session) error { return nil }); !errors.Is(err, application.ErrRefreshToken) {
		t.Fatalf("stale proof: %v", err)
	}
	var actual uuid.UUID
	if err := db.QueryRow(ctx, `SELECT generation FROM browser_auth_heads WHERE browser_id=$1`, browser).Scan(&actual); err != nil || actual != newGeneration {
		t.Fatalf("head=%v err=%v", actual, err)
	}
}

func TestBrowserInvitationIndependentPreservesOtherHeads(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL for PostgreSQL integration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	repo := NewRepository(db, nil)
	type existingHead struct {
		user, device, browser, generation uuid.UUID
		hash                              [32]byte
	}
	heads := make([]existingHead, 2)
	var created uuid.UUID
	invite := sha256.Sum256([]byte(uuid.NewString()))
	defer func() {
		_, _ = db.Exec(context.Background(), `DELETE FROM invitation_codes WHERE code_hash=$1`, invite[:])
		ids := []uuid.UUID{heads[0].user, heads[1].user}
		if created != uuid.Nil {
			ids = append(ids, created)
		}
		_, _ = db.Exec(context.Background(), `DELETE FROM browser_auth_heads WHERE user_id=ANY($1::uuid[])`, ids)
		_, _ = db.Exec(context.Background(), `DELETE FROM users WHERE id=ANY($1::uuid[])`, ids)
	}()
	for i := range heads {
		input := application.CreateUserParams{Email: uuid.NewString() + "@example.test", PasswordHash: "hash", DisplayName: "Existing", ClientDeviceID: "existing-device-" + uuid.NewString(), KYCStatus: user.KYCActive, EmailVerified: true}
		heads[i].user, heads[i].device, err = repo.CreateUserWithDevice(ctx, input)
		if err != nil {
			t.Fatal(err)
		}
		heads[i].browser, heads[i].generation = uuid.New(), uuid.New()
		heads[i].hash = sha256.Sum256([]byte(uuid.NewString()))
		if err = repo.CreateBrowserSession(ctx, heads[i].browser, heads[i].generation, heads[i].user, heads[i].device, heads[i].hash[:], 1, time.Now().Add(time.Hour), func(user.Session) error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	email := uuid.NewString() + "@example.test"
	if _, err = db.Exec(ctx, `INSERT INTO invitation_codes(email,code_hash,created_by,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, email, invite[:], heads[0].user); err != nil {
		t.Fatal(err)
	}
	input := application.CreateUserParams{Email: email, PasswordHash: "hash", DisplayName: "Invited", ClientDeviceID: "invited-device", InvitationCode: invite[:]}
	newBrowser, newGeneration := uuid.New(), uuid.New()
	newHash := sha256.Sum256([]byte(uuid.NewString()))
	bad := input
	bad.Email = uuid.NewString() + "@example.test"
	if err = repo.RegisterBrowserInvitation(ctx, bad, nil, newBrowser, newGeneration, newHash[:], time.Now().Add(time.Hour), func(user.Session) error { return nil }); !errors.Is(err, application.ErrInvitationInvalid) {
		t.Fatalf("email-bound invitation: %v", err)
	}
	issuanceError := errors.New("issuance failed")
	if err = repo.RegisterBrowserInvitation(ctx, input, nil, newBrowser, newGeneration, newHash[:], time.Now().Add(time.Hour), func(user.Session) error { return issuanceError }); !errors.Is(err, issuanceError) {
		t.Fatalf("issuer failure: %v", err)
	}
	var users, sessions int
	var redeemed bool
	if err = db.QueryRow(ctx, `SELECT (SELECT count(*) FROM users WHERE email=$1),(SELECT count(*) FROM sessions WHERE refresh_token_hash=$2),(SELECT redeemed_at IS NOT NULL FROM invitation_codes WHERE code_hash=$3)`, email, newHash[:], invite[:]).Scan(&users, &sessions, &redeemed); err != nil || users != 0 || sessions != 0 || redeemed {
		t.Fatal("failed independent registration was not rolled back")
	}
	if err = repo.RegisterBrowserInvitation(ctx, input, nil, newBrowser, newGeneration, newHash[:], time.Now().Add(time.Hour), func(s user.Session) error { created = s.UserID; return nil }); err != nil {
		t.Fatal(err)
	}
	var active, verified bool
	if err = db.QueryRow(ctx, `SELECT kyc_status=$2,email_verified_at IS NOT NULL FROM users WHERE id=$1`, created, user.KYCActive).Scan(&active, &verified); err != nil || !active || !verified {
		t.Fatal("invited account was not activated")
	}
	if err = db.QueryRow(ctx, `SELECT redeemed_at IS NOT NULL FROM invitation_codes WHERE code_hash=$1`, invite[:]).Scan(&redeemed); err != nil || !redeemed {
		t.Fatal("invitation was not consumed")
	}
	validator := sharedauth.NewSessionValidator(db, nil)
	for _, head := range heads {
		identity := sharedauth.Identity{UserID: head.user, DeviceID: head.device.String(), SessionVersion: 1, BrowserID: head.browser, BrowserGeneration: head.generation}
		if err = validator.Validate(ctx, identity, true); err != nil {
			t.Fatal("unrelated head lost authorization")
		}
		var unchanged bool
		if err = db.QueryRow(ctx, `SELECT h.current_refresh_hash=$2 AND s.revoked_at IS NULL FROM browser_auth_heads h JOIN sessions s ON s.refresh_token_hash=h.current_refresh_hash WHERE h.browser_id=$1 AND h.generation=$3`, head.browser, head.hash[:], head.generation).Scan(&unchanged); err != nil || !unchanged {
			t.Fatal("unrelated session mutated")
		}
	}
	identity := sharedauth.Identity{UserID: created, DeviceID: "invited", SessionVersion: 1, BrowserID: newBrowser, BrowserGeneration: newGeneration}
	if err = validator.Validate(ctx, identity, true); err != nil {
		t.Fatal("new independent head lacks authorization")
	}
}
