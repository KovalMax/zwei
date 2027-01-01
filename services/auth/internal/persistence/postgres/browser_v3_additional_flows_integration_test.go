package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	otpinfra "github.com/KovalMax/zwei/services/auth/internal/infrastructure/otp"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

type v3FlowFixture struct {
	t    *testing.T
	ctx  context.Context
	db   *pgxpool.Pool
	repo *Repository
}

func (f v3FlowFixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.db.Exec(f.ctx, sql, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f v3FlowFixture) count(want int, sql string, args ...any) {
	f.t.Helper()
	var got int
	if err := f.db.QueryRow(f.ctx, sql, args...).Scan(&got); err != nil || got != want {
		f.t.Fatalf("want %d rows, found %d: %v", want, got, err)
	}
}

func (f v3FlowFixture) expects(err, want error) {
	f.t.Helper()
	if !errors.Is(err, want) {
		f.t.Fatalf("want %v, got %v", want, err)
	}
}

func (f v3FlowFixture) scope() application.BrowserCookieScope {
	f.t.Helper()
	s, err := f.repo.BootstrapBrowserCookieScope(f.ctx, [32]byte{9}, uuid.New(), "auth.localhost", 3)
	f.expects(err, nil)
	f.expects(f.repo.ConfirmBrowserCookieScope(f.ctx, s), nil)
	return s
}

func (f v3FlowFixture) account() application.BrowserV3PasswordTarget {
	f.t.Helper()
	account := uuid.New()
	f.exec(`INSERT INTO users(id,email,password_hash,display_name,kyc_status,email_verified_at)
		VALUES($1,$2,'test-hash','test', $3,clock_timestamp())`, account, account.String()+"@example.test", user.KYCActive)
	return application.BrowserV3PasswordTarget{UserID: account, SessionVersion: 1, PasswordHash: "test-hash", ClientDeviceID: "test-device"}
}

func v3FlowRequest(purpose application.BrowserCookiePurpose) application.BrowserCookieRequest {
	return application.BrowserCookieRequest{ID: uuid.New(), Browser: uuid.New(), Generation: uuid.New(), Purpose: purpose}
}

func (f v3FlowFixture) reserve(s application.BrowserCookieScope, q application.BrowserCookieRequest) {
	f.t.Helper()
	_, err := f.repo.ReserveBrowserCookie(f.ctx, s, q)
	f.expects(err, nil)
}

func (f v3FlowFixture) proof(expiry time.Time) (application.BrowserV3Issue, string) {
	f.t.Helper()
	var raw [32]byte
	_, err := rand.Read(raw[:])
	f.expects(err, nil)
	value := base64.RawURLEncoding.EncodeToString(raw[:])
	return application.BrowserV3Issue{
		Proof: application.BrowserV3RefreshProof(sha256.Sum256([]byte(value))), ExpiresAt: expiry,
	}, value
}

func v3NoOpIssue(user.Session) error { return nil }

func (f v3FlowFixture) enroll(active bool) {
	f.t.Helper()
	ctx, repo := f.ctx, f.repo
	s := f.scope()
	inv, setup := v3FlowRequest(application.BrowserCookieInvitation), v3FlowRequest(application.BrowserCookieSetup)
	creator := f.account()
	email := uuid.New().String() + "@example.test"
	invitationHash := sha256.Sum256([]byte(email))
	f.exec(`INSERT INTO invitation_codes(email,code_hash,created_by,expires_at) VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`,
		email, invitationHash[:], creator.UserID)
	pending := uuid.New()
	setupHash := sha256.Sum256(pending[:])
	f.exec(`INSERT INTO users(id,email,display_name,kyc_status,activation_token_hash,activation_token_purpose,activation_expires_at)
		VALUES ($1,$2,'pending',$3,$4,'setup',clock_timestamp()+interval '1 hour')`, pending, pending.String()+"@example.test", user.KYCPending, setupHash[:])
	p := application.CreateUserParams{Email: email, DisplayName: "test", ClientDeviceID: "test-device", InvitationCode: invitationHash[:], PasswordHash: "hashed"}
	q := application.BrowserV3SetupParams{TokenHash: setupHash, PasswordHash: "hashed", ClientDeviceID: "test-device"}
	a, _ := f.proof(time.Now().Add(time.Hour))
	b, _ := f.proof(time.Now().Add(time.Hour))
	invite := func(issue func(user.Session) error) error {
		return repo.RegisterBrowserV3Invitation(ctx, s, inv, p, a, issue)
	}
	complete := func(issue func(user.Session) error) error {
		return repo.CompleteBrowserV3Setup(ctx, s, setup, q, b, issue)
	}
	unchanged := func() {
		f.count(0, `SELECT count(*) FROM users WHERE email=$1`, email)
		f.count(1, `SELECT count(*) FROM users WHERE id=$1 AND password_hash IS NULL AND activation_token_hash=$2`, pending, setupHash[:])
		f.count(1, `SELECT count(*) FROM invitation_codes WHERE email=$1 AND redeemed_at IS NULL`, email)
		f.count(0, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND proof_hash IS NOT NULL`, s.ID)
	}
	if active {
		full := f.scope()
		for range 15 {
			f.reserve(full, v3FlowRequest(application.BrowserCookiePassword))
		}
		for _, request := range []application.BrowserCookieRequest{inv, setup} {
			_, err := repo.ReserveBrowserCookie(ctx, full, request)
			f.expects(err, application.ErrBrowserCookieCapacity)
		}
		f.expects(repo.RegisterBrowserV3Invitation(ctx, full, inv, p, a, v3NoOpIssue), application.ErrBrowserCookieReservation)
		f.expects(repo.CompleteBrowserV3Setup(ctx, full, setup, q, b, v3NoOpIssue), application.ErrBrowserCookieReservation)
		unchanged()
	}
	f.reserve(s, inv)
	f.reserve(s, setup)
	if !active {
		f.expects(invite(v3NoOpIssue), application.ErrBrowserV3Inactive)
		f.expects(complete(v3NoOpIssue), application.ErrBrowserV3Inactive)
		unchanged()
		return
	}
	failed := errors.New("issuer failed")
	decline := func(user.Session) error { return failed }
	f.expects(invite(decline), failed)
	f.expects(complete(decline), failed)
	unchanged()
	f.expects(invite(v3NoOpIssue), nil)
	duplicateCode := sha256.Sum256([]byte(uuid.NewString()))
	f.exec(`INSERT INTO invitation_codes(email,code_hash,created_by,expires_at)
		VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, email, duplicateCode[:], creator.UserID)
	duplicateRequest := v3FlowRequest(application.BrowserCookieInvitation)
	f.reserve(s, duplicateRequest)
	duplicateIssue, _ := f.proof(time.Now().Add(time.Hour))
	duplicateParams := p
	duplicateParams.InvitationCode = duplicateCode[:]
	f.expects(repo.RegisterBrowserV3Invitation(ctx, s, duplicateRequest, duplicateParams, duplicateIssue, v3NoOpIssue),
		application.ErrEmailAlreadyRegistered)
	f.expects(complete(v3NoOpIssue), nil)
	f.expects(invite(v3NoOpIssue), application.ErrBrowserCookieReservation)
	f.expects(complete(v3NoOpIssue), application.ErrBrowserCookieReservation)
	f.count(2, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND proof_hash IS NOT NULL`, s.ID)
	f.count(1, `SELECT count(*) FROM users WHERE id=$1 AND password_hash IS NOT NULL AND activation_token_hash IS NULL`, pending)
	f.count(1, `SELECT count(*) FROM invitation_codes WHERE email=$1 AND redeemed_at IS NOT NULL`, email)
}

func (f v3FlowFixture) otp(active, fenceBeforeCommit bool) {
	f.t.Helper()
	ctx, repo := f.ctx, f.repo
	s, target := f.scope(), f.account()
	q := v3FlowRequest(application.BrowserCookieOTP)
	f.reserve(s, q)
	result, _ := f.proof(time.Now().Add(time.Hour))
	recipient := uuid.New()
	hash := func(id uuid.UUID) []byte {
		values := sha256.Sum256(id[:])
		return values[:]
	}
	keyA, keyB := [32]byte{1}, [32]byte{2}
	crypto, err := otpinfra.NewPrimitives(keyA[:], keyB[:])
	f.expects(err, nil)
	challenge := [32]byte(hash(uuid.New()))
	proof, err := crypto.ProofDigest(challenge[:], application.BrowserV3OTPProof(s), target.ClientDeviceID)
	f.expects(err, nil)
	verifier, err := crypto.Digest(challenge[:], "12345678", application.BrowserV3OTPProof(s))
	f.expects(err, nil)
	source := "192.0.2.1"
	sourceKey, err := crypto.Source(source)
	f.expects(err, nil)
	recovery := application.NewBrowserV3Sessions(repo, nil, nil, time.Minute, time.Hour, nil)
	p := application.RedeemLoginOTPParams{
		ChallengeID: challenge[:], ProofHash: proof[:], Verifier: verifier[:], SourceKey: sourceKey[:],
		ClientDeviceID: target.ClientDeviceID, Browser: q.Browser, Generation: q.Generation,
		RefreshHash: result.Proof.Hash[:], RefreshExpiresAt: result.ExpiresAt,
	}
	f.exec(`INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,created_at,expires_at)
		VALUES($1,$2,$3,$4,clock_timestamp(),clock_timestamp()+interval '10 minutes')`, p.ChallengeID, p.ProofHash, p.Verifier, hash(recipient))
	f.exec(`INSERT INTO login_otp_challenges(challenge_id,proof_hash,verifier,email_key,expires_at,user_id,user_session_version)
		VALUES($1,$2,$3,$4,clock_timestamp()+interval '10 minutes',$5,1)`, p.ChallengeID, p.ProofHash, p.Verifier, hash(recipient), target.UserID)
	redeem := func(issue func(user.Session) error) error {
		return repo.RedeemBrowserV3OTP(ctx, s, q, p, result, issue)
	}
	unchanged := func() {
		f.count(1, `SELECT count(*) FROM login_otp_challenges WHERE challenge_id=$1 AND redeemed_at IS NULL`, p.ChallengeID)
		f.count(0, `SELECT count(*) FROM sessions WHERE otp_challenge_id=$1`, p.ChallengeID)
		f.count(0, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND proof_hash IS NOT NULL`, s.ID)
	}
	if !active {
		f.expects(redeem(v3NoOpIssue), application.ErrBrowserV3Inactive)
		f.expects(recovery.FenceOTP(ctx, s, crypto, challenge, source, target.ClientDeviceID), application.ErrBrowserV3Inactive)
		_, err := recovery.RestartOTP(ctx, s, crypto, challenge, source, target.ClientDeviceID)
		f.expects(err, application.ErrBrowserV3Inactive)
		unchanged()
		return
	}
	if fenceBeforeCommit {
		f.expects(redeem(func(user.Session) error {
			// A real authoritative fence races the staged transaction
			// after its head/session writes but before final consumption.
			return recovery.FenceOTP(ctx, s, crypto, challenge, source, target.ClientDeviceID)
		}), application.ErrLoginOTPInvalid)
		unchanged()
		return
	}
	full := f.scope()
	for range 15 {
		f.reserve(full, v3FlowRequest(application.BrowserCookiePassword))
	}
	_, err = repo.ReserveBrowserCookie(ctx, full, q)
	f.expects(err, application.ErrBrowserCookieCapacity)
	f.expects(repo.RedeemBrowserV3OTP(ctx, full, q, p, result, v3NoOpIssue), application.ErrBrowserCookieReservation)
	unchanged()
	failed := errors.New("issuer failed")
	f.expects(redeem(func(user.Session) error { return failed }), failed)
	unchanged()
	wrong := p
	wrong.Verifier = hash(uuid.New())
	f.expects(repo.RedeemBrowserV3OTP(ctx, s, q, wrong, result, v3NoOpIssue), application.ErrLoginOTPWrongCode)
	f.count(1, `SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$1 AND attempts=1`, p.ChallengeID)
	unchanged()
	f.expects(redeem(v3NoOpIssue), nil)
	f.expects(redeem(v3NoOpIssue), application.ErrBrowserCookieReservation)
	f.count(1, `SELECT count(*) FROM sessions WHERE otp_challenge_id=$1`, p.ChallengeID)
	f.count(1, `SELECT count(*) FROM login_otp_challenges WHERE challenge_id=$1 AND redeemed_at IS NOT NULL`, p.ChallengeID)
	f.count(1, `SELECT count(*) FROM browser_auth_heads WHERE browser_id=$1 AND otp_fence_id=$2 AND protocol_epoch=3`, q.Browser, p.ChallengeID)
	f.expects(recovery.FenceOTP(ctx, full, crypto, challenge, source, target.ClientDeviceID), application.ErrLoginOTPInvalid)
	_, err = recovery.RestartOTP(ctx, s, crypto, challenge, source, "another-device")
	f.expects(err, application.ErrLoginOTPInvalid)
	seconds, err := recovery.RestartOTP(ctx, s, crypto, challenge, source, target.ClientDeviceID)
	f.expects(err, application.ErrLoginOTPNotExpired)
	if seconds < 1 || seconds > 660 {
		f.t.Fatalf("invalid restart wait %d", seconds)
	}
	f.exec(`UPDATE login_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, challenge[:])
	f.exec(`UPDATE login_otp_fence_records SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, challenge[:])
	_, err = recovery.RestartOTP(ctx, s, crypto, challenge, source, target.ClientDeviceID)
	f.expects(err, nil)
	_, err = recovery.RestartOTP(ctx, s, crypto, challenge, source, target.ClientDeviceID)
	f.expects(err, nil)
	f.count(1, `SELECT count(*) FROM sessions WHERE otp_challenge_id=$1 AND revoked_at IS NULL`, challenge[:])
	f.count(1, `SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$1 AND fenced_at IS NULL AND restart_blocked_until IS NOT NULL`, challenge[:])
	_, err = recovery.RestartOTP(ctx, s, crypto, [32]byte(hash(uuid.New())), source, target.ClientDeviceID)
	f.expects(err, application.ErrLoginOTPInvalid)
	f.expects(recovery.FenceOTP(ctx, s, crypto, challenge, source, target.ClientDeviceID), nil)
	rotation := v3FlowRequest(application.BrowserCookieRotation)
	rotation.Browser, rotation.Generation, rotation.PriorProofHash = q.Browser, q.Generation, result.Proof.Hash
	f.reserve(s, rotation)
	next, _ := f.proof(time.Now().Add(time.Hour))
	f.expects(repo.RotateBrowserV3Session(ctx, s, rotation, next, v3NoOpIssue), application.ErrRefreshToken)
	f.count(0, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1`, next.Proof.Hash[:])
}

func (f v3FlowFixture) logoutAndConflict() {
	f.t.Helper()
	ctx, repo := f.ctx, f.repo
	keep, discard, otherScope := f.scope(), f.scope(), f.scope()
	account, other := f.account(), f.account()
	login := func(scope application.BrowserCookieScope, a application.BrowserV3PasswordTarget) application.BrowserV3Logout {
		q := v3FlowRequest(application.BrowserCookiePassword)
		f.reserve(scope, q)
		proof, _ := f.proof(time.Now().Add(time.Hour))
		f.expects(repo.CreateBrowserV3Session(ctx, scope, q, a, proof, v3NoOpIssue), nil)
		return application.BrowserV3Logout{RequestID: uuid.New(), Subject: a.UserID, Browser: q.Browser, Generation: q.Generation, Proof: proof.Proof}
	}
	cmd := login(keep, account)
	_, err := repo.ObserveBrowserCookie(ctx, keep, cmd.Proof)
	f.expects(err, nil)
	login(otherScope, account)
	login(otherScope, other)
	f.expects(repo.AbandonDormantBrowserV3Scope(ctx, discard, keep), application.ErrBrowserCookieReservation)
	f.expects(repo.AbandonDormantBrowserV3Scope(ctx, keep, discard), nil)
	f.expects(repo.AbandonDormantBrowserV3Scope(ctx, keep, discard), nil)
	f.expects(repo.ConfirmBrowserCookieScope(ctx, discard), application.ErrBrowserCookieScope)
	forged := cmd
	forged.Subject = other.UserID
	f.expects(repo.LogoutBrowserV3Account(ctx, keep, forged), application.ErrRefreshToken)
	f.expects(repo.ConfirmBrowserV3AccountLogout(ctx, keep, cmd), application.ErrRefreshToken)
	f.expects(repo.LogoutBrowserV3Account(ctx, keep, cmd), nil)
	f.expects(repo.LogoutBrowserV3Account(ctx, keep, cmd), application.ErrRefreshToken)
	f.expects(repo.ConfirmBrowserV3AccountLogout(ctx, keep, cmd), nil)
	f.expects(repo.ConfirmBrowserV3AccountLogout(ctx, keep, forged), application.ErrRefreshToken)
	f.expects(repo.ConfirmBrowserV3AccountLogout(ctx, otherScope, cmd), application.ErrRefreshToken)
	wrongProof, _ := f.proof(time.Now().Add(time.Hour))
	forged = cmd
	forged.Proof = wrongProof.Proof
	f.expects(repo.ConfirmBrowserV3AccountLogout(ctx, keep, forged), application.ErrRefreshToken)
	f.count(0, `SELECT count(*) FROM sessions WHERE user_id=$1 AND revoked_at IS NULL`, account.UserID)
	f.count(1, `SELECT count(*) FROM users WHERE id=$1 AND session_version=2`, account.UserID)
	f.count(1, `SELECT count(*) FROM sessions WHERE user_id=$1 AND revoked_at IS NULL`, other.UserID)
	f.count(1, `SELECT count(*) FROM browser_auth_heads WHERE user_id=$1 AND current_refresh_hash IS NOT NULL`, other.UserID)
	account.SessionVersion = 2
	login(keep, account)
	f.expects(repo.ConfirmBrowserV3AccountLogout(ctx, keep, cmd), nil)
	f.count(1, `SELECT count(*) FROM sessions WHERE user_id=$1 AND revoked_at IS NULL`, account.UserID)
	absent, err := NewBrowserCookieSnapshot(nil)
	f.expects(err, nil)
	for range browserCookieCapacity - browserCookieRotationReserve - 2 {
		f.reserve(keep, v3FlowRequest(application.BrowserCookiePassword))
	}
	plan, err := repo.PrepareMissingBrowserCookieDeletion(ctx, keep, absent, nil)
	f.expects(err, nil)
	if plan.Name != cmd.Proof.Name {
		f.t.Fatal("expected only the observed revoked proof")
	}
	f.count(0, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND retired_at IS NOT NULL`, keep.ID)
	f.expects(repo.ConfirmBrowserCookieDeletion(ctx, keep, plan.Name, plan.Key, absent), nil)
	f.count(1, `SELECT count(*) FROM browser_auth_heads WHERE user_id=$1 AND current_refresh_hash IS NOT NULL`, account.UserID)
}

func (f v3FlowFixture) expiresNaturally() {
	f.t.Helper()
	ctx, repo := f.ctx, f.repo
	s, account := f.scope(), f.account()
	jar, err := cookiejar.New(nil)
	f.expects(err, nil)
	authority := &url.URL{Scheme: "https", Host: s.Authority, Path: "/api/auth/v3/cookies/retire/expired"}
	expiry := time.Now().UTC().Truncate(time.Second).Add(3 * time.Second)
	issued := make([]application.BrowserV3Issue, 0, 15)
	var credential sharedauth.Identity
	for range 15 {
		request := v3FlowRequest(application.BrowserCookiePassword)
		result, raw := f.proof(expiry)
		f.reserve(s, request)
		f.expects(repo.CreateBrowserV3Session(ctx, s, request, account, result, v3NoOpIssue), nil)
		jar.SetCookies(authority, []*http.Cookie{{Name: result.Proof.Name, Value: raw, Secure: true, Path: "/", Expires: expiry}})
		issued = append(issued, result)
		credential = sharedauth.Identity{UserID: account.UserID, SessionVersion: account.SessionVersion,
			BrowserID: request.Browser, BrowserGeneration: request.Generation, BrowserEpoch: sharedauth.BrowserEpochV3}
	}
	unseenScope, unseenRequest := f.scope(), v3FlowRequest(application.BrowserCookiePassword)
	unseen, _ := f.proof(expiry)
	f.reserve(unseenScope, unseenRequest)
	f.expects(repo.CreateBrowserV3Session(ctx, unseenScope, unseenRequest, account, unseen, v3NoOpIssue), nil)
	before := jar.Cookies(authority)
	if len(before) != 15 {
		f.t.Fatal("the test must first see fifteen actual unexpired cookies")
	}
	validator := sharedauth.NewSessionValidator(f.db, nil)
	f.expects(validator.Validate(ctx, credential, false), nil)
	for _, proof := range issued {
		observed, err := repo.ObserveBrowserCookie(ctx, s, proof.Proof)
		if !observed || err != nil {
			f.t.Fatalf("proof observation: %v", err)
		}
	}
	absent, err := application.NewBrowserCookieSnapshot(nil)
	f.expects(err, nil)
	f.expects(repo.RecoverExpiredBrowserV3Proof(ctx, s, issued[0].Proof.Name, absent), application.ErrBrowserCookieReservation)
	_, err = repo.ReserveBrowserCookie(ctx, s, v3FlowRequest(application.BrowserCookiePassword))
	f.expects(err, application.ErrBrowserCookieCapacity)
	timer := time.NewTimer(time.Until(expiry.Add(100 * time.Millisecond)))
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
		f.t.Fatal(ctx.Err())
	}
	if len(jar.Cookies(authority)) != 0 {
		f.t.Fatal("the browser jar did not naturally expire all fifteen cookies")
	}
	f.expects(validator.Validate(ctx, credential, false), sharedauth.ErrSessionInvalid)
	present, err := application.NewBrowserCookieSnapshot([]string{issued[0].Proof.Name})
	f.expects(err, nil)
	f.expects(repo.RecoverExpiredBrowserV3Proof(ctx, s, issued[0].Proof.Name, present), application.ErrBrowserCookieReservation)
	f.expects(repo.RecoverExpiredBrowserV3Proof(ctx, unseenScope, unseen.Proof.Name, absent), application.ErrBrowserCookieReservation)
	for _, proof := range issued {
		f.expects(repo.RecoverExpiredBrowserV3Proof(ctx, s, proof.Proof.Name, absent), nil)
	}
	f.count(15, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND retired_at IS NOT NULL`, s.ID)
	f.count(1, `SELECT count(*) FROM browser_auth_heads WHERE user_id=$1 AND current_refresh_hash=$2`, account.UserID, unseen.Proof.Hash[:])
	for range 15 {
		f.reserve(s, v3FlowRequest(application.BrowserCookiePassword))
	}
}
