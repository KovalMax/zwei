package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

type resetRelay struct {
	application.EmailSender
	recipient, link string
	failure         error
}

func (m *resetRelay) SendPasswordReset(_ context.Context, recipient, link string) error {
	m.recipient, m.link = recipient, link
	return m.failure
}

func TestAccountAccess(t *testing.T) {
	f := openReissueTest(t)
	actor, target := uuid.New(), uuid.New()
	old, next := f.newEmail(), f.newEmail()
	admin := f.newEmail()
	f.exec(`INSERT INTO users(id,email,display_name,kyc_status,is_admin,email_verified_at,password_hash)
 VALUES($1,$2,'Admin',1,true,now(),'old'),($3,$4,'Target',1,false,now(),'old')`, actor, admin, target, old)
	mail := &resetRelay{}
	const prefix = "https://chat.localhost/activate"
	service := application.NewAdminService(f.repo, nil, mail, prefix, "")
	check := func(got, want error) {
		t.Helper()
		if !errors.Is(got, want) {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
	check(service.SendReset(f.ctx, actor, actor, admin), application.ErrAdminTarget)
	check(service.SendReset(f.ctx, target, actor, admin), application.ErrNotAdmin)
	enroll := func(id uuid.UUID) {
		f.exec(`WITH device AS (INSERT INTO devices(user_id,client_device_id) VALUES($1,gen_random_uuid()::text) RETURNING id,user_id)
		INSERT INTO push_subscriptions(user_id,device_id,endpoint_fingerprint,encryption_version,encrypted_subscription)
		SELECT user_id,id,$2,'v1','payload' FROM device`, id, []byte(strings.ReplaceAll(uuid.NewString(), "-", "")))
	}
	assertPush := func(id uuid.UUID, want int) {
		t.Helper()
		var count int
		check(f.db.QueryRow(f.ctx, `SELECT count(*) FROM push_subscriptions WHERE user_id=$1`, id).Scan(&count), nil)
		if count != want {
			t.Fatalf("got %d push targets, want %d", count, want)
		}
	}
	enroll(actor)
	enroll(target)
	enroll(target)
	check(service.ChangeLoginEmail(f.ctx, actor, target, old, admin), application.ErrEmailAlreadyRegistered)
	check(service.SendReset(f.ctx, actor, target, old), nil)
	digest := func() []byte {
		raw := strings.TrimPrefix(mail.link, prefix+"#reset=")
		if len(raw) != 43 {
			t.Fatal("invalid reset fragment")
		}
		sum := sha256.Sum256([]byte(raw))
		return sum[:]
	}
	first := digest()
	check(f.repo.CheckReset(f.ctx, first), nil)
	assertPush(target, 2)
	check(service.ChangeLoginEmail(f.ctx, actor, target, old, " "+strings.ToUpper(next)+" "), nil)
	assertPush(target, 0)
	assertPush(actor, 1)
	enroll(target)
	enroll(target)
	check(f.repo.RedeemReset(f.ctx, first, "bad"), application.ErrInvalidInput)
	check(f.repo.ConfirmResetDelivery(f.ctx, target, first), application.ErrAccountChanged)
	check(service.SendReset(f.ctx, actor, target, old), application.ErrAccountChanged)
	check(service.SendReset(f.ctx, actor, target, next), application.ErrResetCooldown)
	retry := func() { f.exec(`UPDATE users SET reset_attempted_at=NULL WHERE id=$1`, target) }
	retry()
	mail.failure = errors.New("relay refused")
	check(service.SendReset(f.ctx, actor, target, next), application.ErrResetMail)
	check(f.repo.CheckReset(f.ctx, digest()), application.ErrInvalidInput)
	retry()
	mail.failure = nil
	check(service.SendReset(f.ctx, actor, target, next), nil)
	if mail.recipient != next {
		t.Fatal("wrong recipient")
	}
	f.exec(`UPDATE users SET reset_expires_at=now() WHERE id=$1`, target)
	check(f.repo.RedeemReset(f.ctx, digest(), "expired"), application.ErrInvalidInput)
	retry()
	check(service.SendReset(f.ctx, actor, target, next), nil)
	token := digest()
	assertPush(target, 2)
	results := make(chan error, 2)
	for range 2 {
		go func() { results <- f.repo.RedeemReset(f.ctx, token, "new") }()
	}
	a, b := <-results, <-results
	if a != nil {
		a, b = b, a
	}
	check(a, nil)
	check(b, application.ErrInvalidInput)
	assertPush(target, 0)
	assertPush(actor, 1)
	check(f.repo.RedeemReset(f.ctx, digest(), "replay"), application.ErrInvalidInput)
	var ok bool
	check(f.db.QueryRow(f.ctx, `SELECT session_version=3 AND password_hash='new' AND reset_hash IS NULL AND email_verified_at IS NOT NULL FROM users WHERE id=$1`, target).Scan(&ok), nil)
	if !ok {
		t.Fatal("credential rotation did not fence prior sessions")
	}
	for _, change := range []string{"kyc_status=2", "kyc_status=3", "kyc_status=1,is_admin=true"} {
		f.exec(`UPDATE users SET `+change+` WHERE id=$1`, target)
		check(service.SendReset(f.ctx, actor, target, next), application.ErrAccountChanged)
		check(service.ChangeLoginEmail(f.ctx, actor, target, next, old), application.ErrAccountChanged)
	}
}

func TestAccountAccessPreservesUnfinishedSetup(t *testing.T) {
	f := openReissueTest(t)
	email := f.unfinishedAccount("kyc_status=1")
	var id uuid.UUID
	if err := f.db.QueryRow(f.ctx, `SELECT id FROM users WHERE email=$1`, email).Scan(&id); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256([]byte("reset"))
	if err := f.repo.ChangeLoginEmail(f.ctx, id, email, f.newEmail()); !errors.Is(err, application.ErrAccountChanged) {
		t.Fatalf("email change: %v", err)
	}
	if _, err := f.repo.IssueReset(f.ctx, id, email, hash[:]); !errors.Is(err, application.ErrAccountChanged) {
		t.Fatalf("reset issuance: %v", err)
	}
	f.exec(`UPDATE users SET reset_hash=$2,reset_version=session_version WHERE id=$1`, id, hash[:])
	if err := f.repo.ConfirmResetDelivery(f.ctx, id, hash[:]); !errors.Is(err, application.ErrAccountChanged) {
		t.Fatalf("confirmation: %v", err)
	}
	f.exec(`UPDATE users SET reset_expires_at=now()+interval '1 hour' WHERE id=$1`, id)
	if err := f.repo.CheckReset(f.ctx, hash[:]); !errors.Is(err, application.ErrInvalidInput) {
		t.Fatalf("check: %v", err)
	}
	if err := f.repo.RedeemReset(f.ctx, hash[:], "bad"); !errors.Is(err, application.ErrInvalidInput) {
		t.Fatalf("redemption: %v", err)
	}
	setup := sha256.Sum256([]byte(email))
	var intact bool
	if err := f.db.QueryRow(f.ctx, `SELECT email=$2 AND password_hash IS NULL AND email_verified_at IS NULL
		AND activation_token_hash=$3 AND activation_token_purpose='setup' AND activation_expires_at>now()
		FROM users WHERE id=$1`, id, email, setup[:]).Scan(&intact); err != nil || !intact {
		t.Fatalf("setup was changed: %v", err)
	}
}
