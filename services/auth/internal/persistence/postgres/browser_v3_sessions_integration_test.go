package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/otp"
	passwordinfra "github.com/KovalMax/zwei/services/auth/internal/infrastructure/password"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/token"
	httptransport "github.com/KovalMax/zwei/services/auth/internal/transport/http"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

// This test needs a fresh, fully migrated disposable DB. It cannot run
// against the shared integration URL: the tested cutover is forward-only.
func TestBrowserV3SessionsFullSchema(t *testing.T) {
	raw := os.Getenv("ZWEI_V3_DISPOSABLE_DATABASE_URL")
	if raw == "" {
		t.Skip("set ZWEI_V3_DISPOSABLE_DATABASE_URL to the fresh, fully migrated zwei_v3_issuance_test database")
	}
	cfg, err := pgxpool.ParseConfig(raw)
	if err != nil || cfg.ConnConfig.Database != "zwei_v3_issuance_test" {
		t.Fatal("v3 issuance requires the dedicated disposable database")
	}
	cfg.MaxConns = 16
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	repo := NewRepository(db, nil)
	if err := repo.ConfigureBrowserCookieAdmission(ctx, 10_000, 10_000, 10_000_000); err != nil {
		t.Fatal(err)
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	verifyCount := func(want int, sql string, args ...any) {
		t.Helper()
		var got int
		if err := db.QueryRow(ctx, sql, args...).Scan(&got); err != nil || got != want {
			t.Fatalf("want count %d, got %d: %v", want, got, err)
		}
	}
	makeScope := func() application.BrowserCookieScope {
		t.Helper()
		scope, err := repo.BootstrapBrowserCookieScope(ctx, [32]byte{3}, uuid.New(), "auth.localhost", 3)
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.ConfirmBrowserCookieScope(ctx, scope); err != nil {
			t.Fatal(err)
		}
		return scope
	}
	makeTarget := func() application.BrowserV3PasswordTarget {
		t.Helper()
		id := uuid.New()
		exec(`INSERT INTO users(id,email,display_name,password_hash,kyc_status,email_verified_at)
			VALUES ($1,$2,'test','test-hash',$3,clock_timestamp())`, id, id.String()+"@example.test", user.KYCActive)
		return application.BrowserV3PasswordTarget{UserID: id, SessionVersion: 1, PasswordHash: "test-hash", ClientDeviceID: "device-test"}
	}
	makeIssue := func() application.BrowserV3Issue {
		t.Helper()
		var hash [32]byte
		if _, err := rand.Read(hash[:]); err != nil {
			t.Fatal(err)
		}
		return application.BrowserV3Issue{Proof: application.BrowserV3RefreshProof(hash), ExpiresAt: time.Now().Add(time.Hour)}
	}
	reserve := func(scope application.BrowserCookieScope, request application.BrowserCookieRequest) {
		t.Helper()
		if _, err := repo.ReserveBrowserCookie(ctx, scope, request); err != nil {
			t.Fatal(err)
		}
	}
	password := func() application.BrowserCookieRequest {
		return application.BrowserCookieRequest{ID: uuid.New(), Browser: uuid.New(), Generation: uuid.New(), Purpose: application.BrowserCookiePassword}
	}
	rotate := func(prior application.BrowserCookieRequest, proof application.BrowserV3Issue) application.BrowserCookieRequest {
		return application.BrowserCookieRequest{ID: uuid.New(), Browser: prior.Browser, Generation: prior.Generation,
			Purpose: application.BrowserCookieRotation, PriorProofHash: proof.Proof.Hash}
	}
	noOpIssue := func(user.Session) error { return nil }
	expect := func(err, want error) {
		t.Helper()
		if !errors.Is(err, want) {
			t.Fatalf("want error %v, got %v", want, err)
		}
	}
	scope, target, request, first := makeScope(), makeTarget(), password(), makeIssue()
	reserve(scope, request)
	expect(repo.CreateBrowserV3Session(ctx, scope, request, target, first, noOpIssue), application.ErrBrowserV3Inactive)
	verifyCount(0, `SELECT count(*) FROM sessions WHERE user_id=$1`, target.UserID)
	verifyCount(0, `SELECT count(*) FROM devices WHERE user_id=$1`, target.UserID)
	verifyCount(0, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND proof_hash IS NOT NULL`, scope.ID)
	flows := v3FlowFixture{t: t, ctx: ctx, db: db, repo: repo}
	flows.enroll(false)
	flows.otp(false, false)

	legacy := makeTarget()
	legacyDevice, err := repo.EnsureDevice(ctx, legacy.UserID, legacy.ClientDeviceID, "")
	expect(err, nil)
	legacyHead, legacyGeneration := uuid.New(), uuid.New()
	legacyProof := makeIssue()
	expect(repo.CreateBrowserSession(ctx, legacyHead, legacyGeneration, legacy.UserID, legacyDevice,
		legacyProof.Proof.Hash[:], legacy.SessionVersion, legacyProof.ExpiresAt, noOpIssue), nil)
	exec(`INSERT INTO push_subscriptions(user_id,device_id,endpoint_fingerprint,encryption_version,encrypted_subscription)
		VALUES($1,$2,$3,'v1',$4)`, legacy.UserID, legacyDevice, legacyProof.Proof.Hash[:], []byte{1})
	conversation, message := uuid.New(), uuid.New()
	exec(`INSERT INTO conversations(id,user_low_id,user_high_id)
		VALUES($1,LEAST($2::uuid,$3::uuid),GREATEST($2::uuid,$3::uuid))`, conversation, legacy.UserID, target.UserID)
	exec(`INSERT INTO messages(id,conversation_id,sender_id,client_message_id,sequence,ciphertext,nonce,encryption_key_version)
		VALUES($1,$2,$3,$4,1,$5,$6,'v1')`, message, conversation, legacy.UserID, uuid.New(), []byte{1}, []byte{2})
	legacyIdentity := sharedauth.Identity{UserID: legacy.UserID, SessionVersion: legacy.SessionVersion, BrowserID: legacyHead, BrowserGeneration: legacyGeneration}
	expect(sharedauth.NewSessionValidator(db, nil).Validate(ctx, legacyIdentity, false), nil)

	// All writes and the transactional DDL run before the deferred test
	// trigger aborts COMMIT. Use the actual operator repository entry point.
	beforeRollback := snapshotBrowserCutover(t, ctx, db)
	exec(`CREATE FUNCTION test_fail_v3_cutover_commit() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='test_v3_cutover_commit_failure', MESSAGE='forced test cutover failure';
		END $$;
		CREATE CONSTRAINT TRIGGER test_fail_v3_cutover_commit AFTER UPDATE ON browser_session_protocol
		DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_fail_v3_cutover_commit()`)
	changed, err := repo.CutoverBrowserV3(ctx)
	var commitFailure *pgconn.PgError
	if changed || !errors.As(err, &commitFailure) || commitFailure.ConstraintName != "test_v3_cutover_commit_failure" {
		t.Fatal("expected the forced failure at COMMIT")
	}
	if after := snapshotBrowserCutover(t, ctx, db); after != beforeRollback {
		t.Fatal("failed commit changed row identity, values, counts, or protocol DDL")
	}
	expect(sharedauth.NewSessionValidator(db, nil).Validate(ctx, legacyIdentity, false), nil)
	exec(`DROP TRIGGER test_fail_v3_cutover_commit ON browser_session_protocol;
		DROP FUNCTION test_fail_v3_cutover_commit()`)

	// A legacy writer already holding the protocol lock can commit before
	// cutover. It must still be swept by the cutover transaction.
	earlyHead, earlyGeneration := uuid.New(), uuid.New()
	earlyProof := makeIssue()
	earlyReady, releaseEarly, earlyDone := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		earlyDone <- repo.CreateBrowserSession(ctx, earlyHead, earlyGeneration, legacy.UserID, legacyDevice,
			earlyProof.Proof.Hash[:], legacy.SessionVersion, earlyProof.ExpiresAt, func(user.Session) error {
				close(earlyReady)
				select {
				case <-releaseEarly:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			})
	}()
	select {
	case <-earlyReady:
	case err := <-earlyDone:
		t.Fatalf("legacy issuance did not reach the commit barrier: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	// Cutover retains the protocol lock through a concurrent account-version
	// fence. The waiting login must see the new version and roll back. Set the
	// stale target before taking the protected-data snapshot.
	exec(`UPDATE users SET session_version=2 WHERE id=$1`, target.UserID)
	beforeSuccess := snapshotBrowserCutover(t, ctx, db)
	cutover, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer cutover.Rollback(ctx)
	cutoverReady := make(chan error, 1)
	go func() {
		changed, err := cutoverBrowserV3Tx(ctx, cutover)
		if err == nil && !changed {
			err = errors.New("controlled cutover unexpectedly had nothing to do")
		}
		cutoverReady <- err
	}()
	awaitBrowserV3Locks(t, ctx, db, `%LOCK TABLE browser_session_protocol IN ACCESS EXCLUSIVE MODE%`, 1)
	close(releaseEarly)
	expect(<-earlyDone, nil)
	expect(<-cutoverReady, nil)
	if after := snapshotBrowserCutover(t, ctx, cutover); after.Protected != beforeSuccess.Protected {
		t.Fatal("successful cutover changed protected row identity, values, or counts")
	}

	// An old writer reaching the head insert after cutover has the protocol
	// lock must roll back its earlier session insert when epoch 3 wins.
	lateHead, lateGeneration := uuid.New(), uuid.New()
	lateProof := makeIssue()
	lateDone := make(chan error, 1)
	var lateIssued atomic.Bool
	go func() {
		lateDone <- repo.CreateBrowserSession(ctx, lateHead, lateGeneration, legacy.UserID, legacyDevice,
			lateProof.Proof.Hash[:], legacy.SessionVersion, lateProof.ExpiresAt, func(user.Session) error {
				lateIssued.Store(true)
				return nil
			})
	}()
	awaitBrowserV3Locks(t, ctx, db, `%INSERT INTO browser_auth_heads%`, 1)
	completed := make(chan error, 1)
	var called atomic.Bool
	go func() {
		completed <- repo.CreateBrowserV3Session(ctx, scope, request, target, first, func(user.Session) error {
			called.Store(true)
			return nil
		})
	}()
	var upgrades sync.WaitGroup
	upgrades.Go(func() { flows.enroll(true) })
	upgrades.Go(func() { flows.otp(true, false) })
	awaitBrowserV3Locks(t, ctx, db, `%SELECT epoch FROM browser_session_protocol WHERE singleton FOR SHARE%`, 3)
	if err := cutover.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var epochFailure *pgconn.PgError
	if err := <-lateDone; !errors.As(err, &epochFailure) || epochFailure.Code != "23514" || lateIssued.Load() {
		t.Fatalf("late legacy issuance was not rejected by the epoch guard: %v", err)
	}
	expect(<-completed, application.ErrRefreshToken)
	upgrades.Wait()
	expect(sharedauth.NewSessionValidator(db, nil).Validate(ctx, legacyIdentity, false), sharedauth.ErrSessionInvalid)
	v2 := httptransport.RequireBrowserV2Epoch(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("old v2 route invoked after cutover")
	}), repo.BrowserV2EpochActive)
	for _, method := range []string{http.MethodPost, http.MethodOptions} {
		w := httptest.NewRecorder()
		v2.ServeHTTP(w, httptest.NewRequest(method, "/api/auth/v2/refresh", nil))
		if w.Code != http.StatusConflict {
			t.Fatalf("v2 %s returned %d after cutover", method, w.Code)
		}
	}
	verifyCount(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NOT NULL`, legacyProof.Proof.Hash[:])
	verifyCount(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NOT NULL`, earlyProof.Proof.Hash[:])
	verifyCount(0, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1`, lateProof.Proof.Hash[:])
	verifyCount(1, `SELECT count(*) FROM browser_auth_heads WHERE browser_id=$1 AND user_id IS NULL AND current_refresh_hash IS NULL`, legacyHead)
	verifyCount(1, `SELECT count(*) FROM browser_auth_heads WHERE browser_id=$1 AND user_id IS NULL AND current_refresh_hash IS NULL`, earlyHead)
	verifyCount(0, `SELECT count(*) FROM browser_auth_heads WHERE browser_id=$1`, lateHead)
	verifyCount(0, `SELECT count(*) FROM browser_auth_heads WHERE protocol_epoch=2 AND current_refresh_hash IS NOT NULL`)
	verifyCount(1, `SELECT count(*) FROM devices WHERE id=$1 AND revoked_at IS NULL`, legacyDevice)
	verifyCount(1, `SELECT count(*) FROM push_subscriptions WHERE device_id=$1`, legacyDevice)
	verifyCount(1, `SELECT count(*) FROM users WHERE id=$1 AND session_version=$2`, legacy.UserID, legacy.SessionVersion)
	verifyCount(1, `SELECT count(*) FROM messages WHERE id=$1 AND conversation_id=$2`, message, conversation)
	if called.Load() {
		t.Fatal("fenced login reached the token issuer")
	}
	verifyCount(0, `SELECT count(*) FROM browser_auth_heads WHERE browser_id=$1`, request.Browser)
	verifyCount(0, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND proof_hash IS NOT NULL`, scope.ID)

	target.SessionVersion = 2
	status, err := repo.BrowserV3RequestStatus(ctx, scope, request)
	expect(err, nil)
	if status.State != application.BrowserV3WritePending {
		t.Fatalf("unconsumed reservation status: %s", status.State)
	}
	issueFailed := errors.New("issuer failure")
	expect(repo.CreateBrowserV3Session(ctx, scope, request, target, first, func(user.Session) error { return issueFailed }), issueFailed)
	verifyCount(0, `SELECT count(*) FROM devices WHERE user_id=$1`, target.UserID)
	verifyCount(0, `SELECT count(*) FROM sessions WHERE user_id=$1`, target.UserID)
	expect(repo.CreateBrowserV3Session(ctx, scope, request, target, first, noOpIssue), nil)
	status, err = repo.BrowserV3RequestStatus(ctx, scope, request)
	expect(err, nil)
	if status.State != application.BrowserV3WriteCommitted || status.Proof != first.Proof {
		t.Fatal("expected a committed proof for the exact selector")
	}
	mismatched := request
	mismatched.Generation = uuid.New()
	status, err = repo.BrowserV3RequestStatus(ctx, scope, mismatched)
	expect(err, nil)
	if status.State != application.BrowserV3WriteUnavailable {
		t.Fatal("status disclosed a proof for a mismatched selector")
	}
	expect(repo.CreateBrowserV3Session(ctx, scope, request, target, makeIssue(), noOpIssue), application.ErrBrowserCookieReservation)
	verifyCount(1, `SELECT count(*) FROM browser_auth_heads WHERE browser_id=$1 AND current_refresh_hash=$2 AND protocol_epoch=3`, request.Browser, first.Proof.Hash[:])
	if observed, err := repo.ObserveBrowserCookie(ctx, scope, first.Proof); err != nil || !observed {
		t.Fatalf("auth proof not present in the ledger: %v", err)
	}

	var wg sync.WaitGroup
	var admission atomic.Int32
	for range 20 {
		pending, issued := password(), makeIssue()
		wg.Go(func() {
			_, err := repo.ReserveBrowserCookie(ctx, scope, pending)
			if errors.Is(err, application.ErrBrowserCookieCapacity) {
				return
			}
			if err == nil {
				err = repo.CreateBrowserV3Session(ctx, scope, pending, target, issued, noOpIssue)
			}
			if err != nil {
				t.Errorf("parallel password issuance: %v", err)
				return
			}
			admission.Add(1)
		})
	}
	wg.Wait()
	if admission.Load() != 14 {
		t.Fatalf("admitted %d extra ordinary writes; want exactly fourteen", admission.Load())
	}
	verifyCount(15, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND proof_hash IS NOT NULL`, scope.ID)
	rotation, next := rotate(request, first), makeIssue()
	reserve(scope, rotation)
	expect(repo.RotateBrowserV3Session(ctx, scope, rotation, next, func(user.Session) error { return issueFailed }), issueFailed)
	verifyCount(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NULL`, first.Proof.Hash[:])
	verifyCount(0, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1`, next.Proof.Hash[:])
	verifyCount(15, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND proof_hash IS NOT NULL`, scope.ID)

	inIssuer, releaseIssuer := make(chan struct{}), make(chan struct{})
	defer func() {
		select {
		case <-releaseIssuer:
		default:
			close(releaseIssuer)
		}
	}()
	go func() {
		completed <- repo.RotateBrowserV3Session(ctx, scope, rotation, next, func(user.Session) error {
			close(inIssuer)
			select {
			case <-releaseIssuer:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		})
	}()
	select {
	case <-inIssuer:
	case err := <-completed:
		t.Fatalf("rotation did not reach issuer: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	deleted := make(chan error, 1)
	deletionReceipt := make(chan application.BrowserCookieDeletion, 1)
	go func() {
		plan, err := repo.PrepareBrowserCookieDeletion(ctx, scope, first.Proof)
		if err == nil && (plan.Name != first.Proof.Name || plan.Key == [32]byte{}) {
			err = fmt.Errorf("invalid deletion handoff")
		}
		deletionReceipt <- plan
		deleted <- err
	}()
	awaitBrowserV3Locks(t, ctx, db, `%SELECT scope_id FROM browser_cookie_scopes%`, 1)
	// A genuine proof-bound OTP fence can finish while unrelated v3
	// rotation and retirement hold/wait for their own scope locks.
	challenge, otpProof, source := makeIssue().Proof.Hash, makeIssue().Proof.Hash, makeIssue().Proof.Hash
	exec(`INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,created_at,expires_at)
		VALUES ($1,$2,$3,$3,clock_timestamp(),clock_timestamp()+interval '10 minutes')`, challenge[:], otpProof[:], source[:])
	expect(repo.FenceLoginOTP(ctx, challenge[:], otpProof[:], source[:]), nil)
	verifyCount(1, `SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$1 AND fenced_at IS NOT NULL`, challenge[:])
	close(releaseIssuer)
	expect(<-completed, nil)
	expect(<-deleted, nil)
	verifyCount(16, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND proof_hash IS NOT NULL AND retired_at IS NULL`, scope.ID)
	verifyCount(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NOT NULL`, first.Proof.Hash[:])
	verifyCount(1, `SELECT count(*) FROM browser_auth_heads WHERE browser_id=$1 AND current_refresh_hash=$2`, request.Browser, next.Proof.Hash[:])
	expect(repo.RotateBrowserV3Session(ctx, scope, rotation, makeIssue(), noOpIssue), application.ErrBrowserCookieReservation)
	plan := <-deletionReceipt
	present, err := application.NewBrowserCookieSnapshot([]string{first.Proof.Name})
	expect(err, nil)
	expect(repo.ConfirmBrowserCookieDeletion(ctx, scope, first.Proof.Name, plan.Key, present), application.ErrBrowserCookieReservation)
	absent, err := application.NewBrowserCookieSnapshot([]string{next.Proof.Name})
	expect(err, nil)
	expect(repo.ConfirmBrowserCookieDeletion(ctx, scope, first.Proof.Name, plan.Key, absent), nil)
	verifyCount(15, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND proof_hash IS NOT NULL AND retired_at IS NULL`, scope.ID)

	// Logout wins the user lock after a valid rotation reservation while
	// rotation waits behind the protocol barrier.
	otherScope, otherTarget, otherRequest, otherFirst := makeScope(), makeTarget(), password(), makeIssue()
	reserve(otherScope, otherRequest)
	expect(repo.CreateBrowserV3Session(ctx, otherScope, otherRequest, otherTarget, otherFirst, noOpIssue), nil)
	logoutRotation, unused := rotate(otherRequest, otherFirst), makeIssue()
	reserve(otherScope, logoutRotation)
	loginScope, logoutLogin, unusedLogin := makeScope(), password(), makeIssue()
	reserve(loginScope, logoutLogin)
	barrier, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer barrier.Rollback(ctx)
	if _, err := barrier.Exec(ctx, `SELECT epoch FROM browser_session_protocol WHERE singleton FOR UPDATE`); err != nil {
		t.Fatal(err)
	}
	go func() {
		completed <- repo.RotateBrowserV3Session(ctx, otherScope, logoutRotation, unused, noOpIssue)
	}()
	loginCompleted := make(chan error, 1)
	go func() {
		loginCompleted <- repo.CreateBrowserV3Session(ctx, loginScope, logoutLogin, otherTarget, unusedLogin, noOpIssue)
	}()
	awaitBrowserV3Locks(t, ctx, db, `%SELECT epoch FROM browser_session_protocol WHERE singleton FOR SHARE%`, 2)
	expect(repo.RevokeAllSessions(ctx, otherTarget.UserID), nil)
	if err := barrier.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	expect(<-completed, application.ErrRefreshToken)
	expect(<-loginCompleted, application.ErrRefreshToken)
	verifyCount(0, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1`, unused.Proof.Hash[:])
	verifyCount(0, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1`, unusedLogin.Proof.Hash[:])
	verifyCount(0, `SELECT count(*) FROM browser_cookie_reservations WHERE scope_id=$1 AND request_id=$2 AND proof_hash IS NOT NULL`, otherScope.ID, logoutRotation.ID)

	// Exercise the actual password/refresh use cases and epoch-aware issuer
	// against the full schema, not just repository callbacks.
	typedScope, typedTarget, typedRequest := makeScope(), makeTarget(), password()
	hasher := passwordinfra.NewBcryptHasher()
	rawPassword := "test-only-v3-password"
	hash, err := hasher.Hash(rawPassword)
	if err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE users SET password_hash=$2 WHERE id=$1`, typedTarget.UserID, hash)
	reserve(typedScope, typedRequest)
	signingKey := []byte("v3-test-only-signing-key-not-for-production")
	keys, err := otp.NewBudgetKeys(make([]byte, 32))
	expect(err, nil)
	attempts := NewPasswordLoginBudget(repo, keys)
	sessions := application.NewBrowserV3Sessions(repo, hasher, token.NewJWTIssuer(signingKey), time.Minute, time.Hour, attempts)
	login, err := sessions.Login(ctx, typedScope, typedRequest, application.Credentials{
		Email: typedTarget.UserID.String() + "@example.test", Password: rawPassword, DeviceID: typedTarget.ClientDeviceID,
	}, "198.51.100.1")
	expect(err, nil)
	verifyCount(0, `SELECT count(*) FROM password_login_attempts`)
	admit := func(source, email string) error {
		_, err := attempts.Admit(ctx, source, email)
		return err
	}
	for attempt := 0; attempt < 12; attempt++ {
		expect(admit(fmt.Sprintf("198.51.100.%d", attempt+20), "limited@example.test"), nil)
	}
	expect(admit("198.51.100.100", "limited@example.test"), application.ErrPasswordLoginLimited)
	expect(admit("198.51.100.100", "other@example.test"), nil)
	for attempt := 0; attempt < 30; attempt++ {
		expect(admit("198.51.100.101", fmt.Sprintf("person-%d@example.test", attempt)), nil)
	}
	expect(admit("198.51.100.101", "other@example.test"), application.ErrPasswordLoginLimited)
	exec(`UPDATE password_login_attempts SET occurred_at=clock_timestamp()-interval '61 seconds'`)
	expect(admit("198.51.100.101", "limited@example.test"), nil)
	identity, err := sharedauth.NewSessionValidator(db, signingKey).AuthenticateBearer(ctx, "Bearer "+login.Tokens.AccessToken)
	if err != nil || identity.BrowserEpoch != sharedauth.BrowserEpochV3 || identity.BrowserID != typedRequest.Browser {
		t.Fatalf("v3 access identity did not validate: %v", err)
	}
	proofHash := sha256.Sum256([]byte(login.Tokens.RefreshToken))
	typedPrior := application.BrowserV3Issue{Proof: application.BrowserV3RefreshProof(proofHash), ExpiresAt: login.RefreshExpiresAt}
	typedRotation := rotate(typedRequest, typedPrior)
	reserve(typedScope, typedRotation)
	rotated, err := sessions.Rotate(ctx, typedScope, typedRotation)
	expect(err, nil)
	if rotated.CookieName == login.CookieName || rotated.BrowserID != login.BrowserID || rotated.Generation != login.Generation {
		t.Fatal("rotation did not issue a fresh v3 proof for the same selector")
	}
	verifyCount(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NOT NULL`, proofHash[:])
	beforeRepeat := snapshotBrowserCutover(t, ctx, db)
	changed, err = repo.CutoverBrowserV3(ctx)
	expect(err, nil)
	if changed {
		t.Fatal("second cutover must be a no-op")
	}
	if after := snapshotBrowserCutover(t, ctx, db); after != beforeRepeat {
		t.Fatal("second cutover did not preserve all monitored data")
	}
	_, err = sharedauth.NewSessionValidator(db, signingKey).AuthenticateBearer(ctx, "Bearer "+rotated.Tokens.AccessToken)
	expect(err, nil)
	flows.otp(true, true)
	flows.logoutAndConflict()
	flows.logoutSettlement()
	flows.passwordSetupReissue()
	flows.expiresNaturally()

	// An account revocation can race with a reserved refresh. Its definitive
	// response must fence that exact writer and preserve neighboring requests.
	rotatedHash := sha256.Sum256([]byte(rotated.Tokens.RefreshToken))
	rejected := rotate(typedRotation, application.BrowserV3Issue{Proof: application.BrowserV3RefreshProof(rotatedHash)})
	unrelated := password()
	reserve(typedScope, rejected)
	reserve(typedScope, unrelated)
	expect(repo.RevokeAllSessions(ctx, typedTarget.UserID), nil)
	_, err = sessions.Rotate(ctx, typedScope, rejected)
	expect(err, application.ErrRefreshToken)
	for write, state := range map[application.BrowserCookieRequest]string{
		rejected: application.BrowserV3WriteUnavailable, unrelated: application.BrowserV3WritePending,
		typedRotation: application.BrowserV3WriteCommitted,
	} {
		status, err := repo.BrowserV3RequestStatus(ctx, typedScope, write)
		expect(err, nil)
		if status.State != state {
			t.Fatalf("%s write %s has state %q, want %q", write.Purpose, write.ID, status.State, state)
		}
	}
	_, err = sessions.Rotate(ctx, typedScope, rejected)
	expect(err, application.ErrBrowserCookieReservation)
	reserve(typedScope, password())
	verifyCount(1, `SELECT count(*) FROM browser_cookie_expired_requests WHERE scope_id=$1 AND request_id=$2`, typedScope.ID, rejected.ID)
	_, err = repo.ReserveBrowserCookie(ctx, typedScope, rejected)
	expect(err, application.ErrBrowserCookieRequestUsed)
}

type browserCutoverSnapshot struct {
	Protected                        [4]string
	Sessions, Heads, Protocol, Check string
}

func snapshotBrowserCutover(t *testing.T, ctx context.Context, db interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) browserCutoverSnapshot {
	t.Helper()
	var s browserCutoverSnapshot
	// Snapshot full row values in primary-key order (including count and ID).
	// These are disposable fixtures; never print row contents in failures.
	err := db.QueryRow(ctx, `SELECT
		(SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id), '[]')::text FROM users r),
		(SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id), '[]')::text FROM messages r),
		(SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id), '[]')::text FROM devices r),
		(SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id), '[]')::text FROM push_subscriptions r),
		(SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id), '[]')::text FROM sessions r),
		(SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.browser_id), '[]')::text FROM browser_auth_heads r),
		(SELECT to_jsonb(p)::text FROM browser_session_protocol p WHERE p.singleton),
		COALESCE((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE
			conrelid='browser_session_protocol'::regclass AND conname='browser_session_v3_rollout_blocked'), '')`).
		Scan(&s.Protected[0], &s.Protected[1], &s.Protected[2], &s.Protected[3], &s.Sessions, &s.Heads, &s.Protocol, &s.Check)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func awaitBrowserV3Locks(t *testing.T, ctx context.Context, db *pgxpool.Pool, pattern string, want int) {
	t.Helper()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		var waiting int
		err := db.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
			AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE $1`, pattern).Scan(&waiting)
		if err != nil {
			t.Fatal(err)
		}
		if waiting >= want {
			return
		}
		select {
		case <-timer.C:
			t.Fatalf("expected PostgreSQL lock wait for %q", pattern)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-ticker.C:
		}
	}
}
