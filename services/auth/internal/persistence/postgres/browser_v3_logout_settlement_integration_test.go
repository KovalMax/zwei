package postgres

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/token"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/pushcrypto"
)

type v3LogoutSession struct {
	scope  application.BrowserCookieScope
	logout application.BrowserV3Logout
	device uuid.UUID
}

func (s v3LogoutSession) command() application.BrowserV3LogoutSettlement {
	return application.BrowserV3LogoutSettlement{
		RequestID: s.logout.RequestID, Subject: s.logout.Subject, Browser: s.logout.Browser, Generation: s.logout.Generation,
		CookieName: s.logout.Proof.Name, Proof: &s.logout.Proof,
	}
}

func (f v3FlowFixture) createLogoutSession(scope application.BrowserCookieScope, target application.BrowserV3PasswordTarget, observed bool) v3LogoutSession {
	f.t.Helper()
	request := v3FlowRequest(application.BrowserCookiePassword)
	f.reserve(scope, request)
	issue, _ := f.proof(time.Now().Add(time.Hour))
	s := v3LogoutSession{scope: scope, logout: application.BrowserV3Logout{
		RequestID: uuid.New(), Subject: target.UserID, Browser: request.Browser, Generation: request.Generation, Proof: issue.Proof,
	}}
	f.expects(f.repo.CreateBrowserV3Session(f.ctx, scope, request, target, issue, func(session user.Session) error {
		s.device = session.DeviceID
		return nil
	}), nil)
	if observed {
		_, err := f.repo.ObserveBrowserCookie(f.ctx, scope, issue.Proof)
		f.expects(err, nil)
	}
	return s
}

func (f v3FlowFixture) expectLogoutSettlement(scope application.BrowserCookieScope, cmd application.BrowserV3LogoutSettlement, state string, retire bool, wantErr error) {
	f.t.Helper()
	got, err := f.repo.SettleBrowserV3Logout(f.ctx, scope, cmd)
	f.expects(err, wantErr)
	want := application.BrowserV3LogoutOutcome{State: state, RetirementRequired: retire}
	if got != want {
		f.t.Fatalf("settlement returned %+v, want %+v", got, want)
	}
}

func (f v3FlowFixture) insertLogoutPush(s v3LogoutSession) {
	f.t.Helper()
	f.exec(`INSERT INTO push_subscriptions(user_id,device_id,endpoint_fingerprint,encryption_version,encrypted_subscription)
		VALUES($1,$2,$3,'v1',$4)`, s.logout.Subject, s.device, s.logout.Proof.Hash[:], []byte{1})
}

func (f v3FlowFixture) fenceLogoutHead(s v3LogoutSession) {
	f.t.Helper()
	marker := s.logout.Proof.Hash
	f.exec(`INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,expires_at,created_at,fenced_at)
		VALUES($1,$1,$1,$1,clock_timestamp()+interval '1 minute',clock_timestamp(),clock_timestamp())`, marker[:])
	f.exec(`UPDATE browser_auth_heads SET otp_fence_id=$2 WHERE browser_id=$1`, s.logout.Browser, marker[:])
}

func (f v3FlowFixture) logoutSettlement() {
	for _, test := range []struct {
		name string
		run  func(v3FlowFixture)
	}{
		{"exact scope, observed selector and live proof", v3FlowFixture.rejectUnownedLogoutSettlement},
		{"rotation wins before settlement", v3FlowFixture.rejectRotatedLogoutSettlement},
		{"shared-device push and session credentials", v3FlowFixture.logoutSettlementPreservesSiblings},
		{"invalidated session can be ended with its exact proof", v3FlowFixture.logoutSettlementAfterInvalidation},
		{"reclaimed OTP head can be settled with its exact proof", v3FlowFixture.logoutSettlementAfterOTPReclaim},
		{"removed device leaves a nullable session device", v3FlowFixture.logoutSettlementAfterDeviceRemoval},
		{"expiry, retirement and absent proof replay", v3FlowFixture.logoutSettlementRecoversExpiredProof},
		{"commit failure rolls back settlement", v3FlowFixture.logoutSettlementCommitFailure},
		{"local settlement wins before delayed original", func(f v3FlowFixture) { f.raceLogoutSettlement(false) }},
		{"original wins before local settlement", func(f v3FlowFixture) { f.raceLogoutSettlement(true) }},
	} {
		f.t.Run(test.name, func(t *testing.T) {
			subtest := f
			subtest.t = t
			test.run(subtest)
		})
	}
}

func (f v3FlowFixture) rejectUnownedLogoutSettlement() {
	target, scope := f.account(), f.scope()
	s := f.createLogoutSession(scope, target, true)
	unseen := f.createLogoutSession(scope, target, false)
	wrongScope := f.scope()
	cmd := s.command()
	for _, change := range []func(*application.BrowserV3LogoutSettlement){
		func(c *application.BrowserV3LogoutSettlement) { c.Subject = f.account().UserID },
		func(c *application.BrowserV3LogoutSettlement) { c.Browser = uuid.New() },
		func(c *application.BrowserV3LogoutSettlement) { c.Generation = uuid.New() },
		func(c *application.BrowserV3LogoutSettlement) { c.Proof = nil },
		func(c *application.BrowserV3LogoutSettlement) { c.Proof.Hash[31] ^= 1 }, // same cookie name, different proof
	} {
		forged := s.command()
		change(&forged)
		f.expectLogoutSettlement(scope, forged, "", false, application.ErrRefreshToken)
	}
	malformed := cmd
	malformed.CookieName = "invalid"
	f.expectLogoutSettlement(scope, malformed, "", false, application.ErrInvalidInput)
	f.expectLogoutSettlement(wrongScope, cmd, "", false, application.ErrRefreshToken)
	f.expectLogoutSettlement(scope, unseen.command(), "", false, application.ErrRefreshToken)
	missingHead := f.createLogoutSession(scope, target, true)
	f.exec(`DELETE FROM browser_auth_heads WHERE browser_id=$1`, missingHead.logout.Browser)
	f.expectLogoutSettlement(scope, missingHead.command(), "", false, application.ErrRefreshToken)
	f.count(3, `SELECT count(*) FROM sessions WHERE user_id=$1 AND revoked_at IS NULL`, target.UserID)
	f.count(2, `SELECT count(*) FROM browser_auth_heads WHERE user_id=$1 AND current_refresh_hash IS NOT NULL`, target.UserID)
}

func (f v3FlowFixture) logoutSettlementAfterOTPReclaim() {
	target := f.account()
	s := f.createLogoutSession(f.scope(), target, true)
	f.fenceLogoutHead(s)
	f.insertLogoutPush(s)
	f.exec(`UPDATE login_otp_fence_records SET created_at=clock_timestamp()-interval '2 hours',
		expires_at=clock_timestamp()-interval '1 hour' WHERE challenge_id=$1`, s.logout.Proof.Hash[:])
	f.expects(f.repo.ReclaimLoginOTP(f.ctx), nil)
	f.count(0, `SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$1`, s.logout.Proof.Hash[:])
	f.count(1, `SELECT count(*) FROM browser_auth_heads WHERE browser_id=$1 AND generation=$2
		AND user_id IS NULL AND current_refresh_hash IS NULL AND otp_fence_id IS NULL`, s.logout.Browser, s.logout.Generation)
	f.count(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NULL
		AND expires_at>clock_timestamp()`, s.logout.Proof.Hash[:])

	cmd := s.command()
	cmd.Proof = nil
	f.expectLogoutSettlement(s.scope, cmd, "", false, application.ErrRefreshToken)
	f.expectLogoutSettlement(s.scope, s.command(), application.BrowserV3SessionEnded, true, nil)
	f.count(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NOT NULL`, s.logout.Proof.Hash[:])
	f.count(0, `SELECT count(*) FROM push_subscriptions WHERE user_id=$1 AND device_id=$2`, target.UserID, s.device)

	deletion, err := f.repo.PrepareBrowserCookieDeletion(f.ctx, s.scope, s.logout.Proof)
	f.expects(err, nil)
	absent, err := application.NewBrowserCookieSnapshot(nil)
	f.expects(err, nil)
	f.expects(f.repo.ConfirmBrowserCookieDeletion(f.ctx, s.scope, cmd.CookieName, deletion.Key, absent), nil)
	f.insertLogoutPush(f.createLogoutSession(s.scope, target, true))
	beforeReplay := snapshotBrowserCutover(f.t, f.ctx, f.db)
	f.expectLogoutSettlement(s.scope, cmd, application.BrowserV3SessionEnded, false, nil)
	if snapshotBrowserCutover(f.t, f.ctx, f.db) != beforeReplay {
		f.t.Fatal("settlement replay changed account, session, head or push state")
	}
}

func (f v3FlowFixture) logoutSettlementAfterInvalidation() {
	target := f.account()
	stale := f.createLogoutSession(f.scope(), target, true)
	f.expects(f.repo.SetKYCStatus(f.ctx, target.UserID, user.KYCActive), nil)
	target.SessionVersion++
	current := f.createLogoutSession(f.scope(), target, true)
	f.insertLogoutPush(current)
	cmd := stale.command()
	cmd.Proof = nil
	f.expectLogoutSettlement(stale.scope, cmd, "", false, application.ErrRefreshToken)
	f.expectLogoutSettlement(stale.scope, stale.command(), application.BrowserV3SessionEnded, true, nil)
	f.count(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NOT NULL`, stale.logout.Proof.Hash[:])
	f.count(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NULL`, current.logout.Proof.Hash[:])
	f.count(1, `SELECT count(*) FROM push_subscriptions WHERE user_id=$1 AND endpoint_fingerprint=$2`, target.UserID, current.logout.Proof.Hash[:])
	f.count(1, `SELECT count(*) FROM users WHERE id=$1 AND session_version=$2`, target.UserID, target.SessionVersion)
	_, err := f.repo.PrepareBrowserCookieDeletion(f.ctx, stale.scope, stale.logout.Proof)
	f.expects(err, nil)

	f.fenceLogoutHead(current)
	cmd = current.command()
	cmd.Proof = nil
	f.expectLogoutSettlement(current.scope, cmd, "", false, application.ErrRefreshToken)
	f.expectLogoutSettlement(current.scope, current.command(), application.BrowserV3SessionEnded, true, nil)
	f.count(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NOT NULL`, current.logout.Proof.Hash[:])
}

func (f v3FlowFixture) rejectRotatedLogoutSettlement() {
	s := f.createLogoutSession(f.scope(), f.account(), true)
	rotation := v3FlowRequest(application.BrowserCookieRotation)
	rotation.Browser, rotation.Generation, rotation.PriorProofHash = s.logout.Browser, s.logout.Generation, s.logout.Proof.Hash
	f.reserve(s.scope, rotation)
	issue, _ := f.proof(time.Now().Add(time.Hour))
	rotating, proceed := make(chan struct{}), make(chan struct{}, 1)
	defer close(proceed)
	rotated, settled := make(chan error, 1), make(chan error, 1)
	go func() {
		rotated <- f.repo.RotateBrowserV3Session(f.ctx, s.scope, rotation, issue, func(user.Session) error {
			close(rotating)
			select {
			case <-proceed:
				return nil
			case <-f.ctx.Done():
				return f.ctx.Err()
			}
		})
	}()
	select {
	case <-rotating:
	case err := <-rotated:
		f.t.Fatalf("rotation ended before settlement could compete: %v", err)
	case <-f.ctx.Done():
		f.t.Fatal(f.ctx.Err())
	}
	go func() {
		_, err := f.repo.SettleBrowserV3Logout(f.ctx, s.scope, s.command())
		settled <- err
	}()
	awaitBrowserV3Locks(f.t, f.ctx, f.db, `SELECT scope_id FROM browser_cookie_scopes%`, 1)
	proceed <- struct{}{}
	f.expects(<-rotated, nil)
	f.expects(<-settled, application.ErrRefreshToken)
	cmd := s.command()
	cmd.Proof = nil
	f.expectLogoutSettlement(s.scope, cmd, "", false, application.ErrRefreshToken)
	f.count(1, `SELECT count(*) FROM browser_auth_heads h JOIN sessions s ON s.refresh_token_hash=h.current_refresh_hash
		WHERE h.browser_id=$1 AND s.refresh_token_hash=$2 AND s.revoked_at IS NULL`, s.logout.Browser, issue.Proof.Hash[:])
}

func (f v3FlowFixture) logoutSettlementPreservesSiblings() {
	target := f.account()
	s := f.createLogoutSession(f.scope(), target, true)
	sibling := f.createLogoutSession(f.scope(), target, true)
	target.ClientDeviceID = "other-logout-device"
	other := f.createLogoutSession(f.scope(), target, true)
	f.insertLogoutPush(s)
	f.insertLogoutPush(other)
	secret := []byte("01234567890123456789012345678901")
	issuer := token.NewJWTIssuer(secret)
	validator := sharedauth.NewSessionValidator(f.db, secret)
	credentials := func(s v3LogoutSession) func(error) {
		identity := sharedauth.Identity{UserID: s.logout.Subject, BrowserID: s.logout.Browser, BrowserGeneration: s.logout.Generation,
			DeviceID: s.device.String(), BrowserEpoch: sharedauth.BrowserEpochV3, SessionVersion: target.SessionVersion}
		access, err := issuer.IssueAccess(identity, time.Minute)
		f.expects(err, nil)
		ticket, err := issuer.IssueWebSocketTicket(identity, 30*time.Second)
		f.expects(err, nil)
		return func(want error) {
			_, err := validator.AuthenticateBearer(f.ctx, "Bearer "+access)
			f.expects(err, want)
			_, err = validator.AuthenticateWebSocketTicket(f.ctx, ticket)
			f.expects(err, want)
		}
	}
	checkSelected, checkSibling := credentials(s), credentials(sibling)
	checkSelected(nil)
	checkSibling(nil)
	f.expectLogoutSettlement(s.scope, s.command(), application.BrowserV3SessionEnded, true, nil)
	checkSelected(sharedauth.ErrSessionInvalid)
	checkSibling(nil)
	f.count(2, `SELECT count(*) FROM push_subscriptions WHERE user_id=$1`, target.UserID)
	f.expectLogoutSettlement(sibling.scope, sibling.command(), application.BrowserV3SessionEnded, true, nil)
	f.count(0, `SELECT count(*) FROM push_subscriptions WHERE user_id=$1 AND device_id=$2`, target.UserID, s.device)
	f.count(1, `SELECT count(*) FROM push_subscriptions WHERE user_id=$1 AND device_id=$2`, target.UserID, other.device)
}

func (f v3FlowFixture) logoutSettlementRecoversExpiredProof() {
	s := f.createLogoutSession(f.scope(), f.account(), true)
	f.fenceLogoutHead(s)
	f.insertLogoutPush(s)
	f.exec(`UPDATE sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE refresh_token_hash=$1`, s.logout.Proof.Hash[:])
	cmd := s.command()
	cmd.Proof = nil
	f.expectLogoutSettlement(s.scope, cmd, application.BrowserV3SessionEnded, true, nil)
	f.count(1, `SELECT count(*) FROM browser_auth_heads WHERE browser_id=$1 AND current_refresh_hash IS NULL`, cmd.Browser)
	f.count(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NULL`, s.logout.Proof.Hash[:])
	f.count(0, `SELECT count(*) FROM push_subscriptions WHERE user_id=$1 AND device_id=$2`, cmd.Subject, s.device)
	absent, err := application.NewBrowserCookieSnapshot(nil)
	f.expects(err, nil)
	f.expects(f.repo.RecoverExpiredBrowserV3Proof(f.ctx, s.scope, cmd.CookieName, absent), nil)
	// The expiry-retirement response can disappear after its transaction commits.
	f.expectLogoutSettlement(s.scope, cmd, application.BrowserV3SessionEnded, false, nil)
}

func (f v3FlowFixture) logoutSettlementAfterDeviceRemoval() {
	s := f.createLogoutSession(f.scope(), f.account(), true)
	f.exec(`DELETE FROM devices WHERE id=$1`, s.device)
	f.count(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND device_id IS NULL`, s.logout.Proof.Hash[:])
	f.expectLogoutSettlement(s.scope, s.command(), application.BrowserV3SessionEnded, true, nil)
	f.count(1, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1 AND revoked_at IS NOT NULL`, s.logout.Proof.Hash[:])
}

func (f v3FlowFixture) logoutSettlementCommitFailure() {
	s := f.createLogoutSession(f.scope(), f.account(), true)
	f.insertLogoutPush(s)
	f.exec(`CREATE FUNCTION test_fail_v3_settlement_commit() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='test_v3_settlement_commit_failure'; END $$;
		CREATE CONSTRAINT TRIGGER test_fail_v3_settlement_commit AFTER DELETE ON push_subscriptions
		DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_fail_v3_settlement_commit()`)
	before := snapshotBrowserCutover(f.t, f.ctx, f.db)
	outcome, err := f.repo.SettleBrowserV3Logout(f.ctx, s.scope, s.command())
	f.exec(`DROP TRIGGER test_fail_v3_settlement_commit ON push_subscriptions; DROP FUNCTION test_fail_v3_settlement_commit()`)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.ConstraintName != "test_v3_settlement_commit_failure" || outcome != (application.BrowserV3LogoutOutcome{}) {
		f.t.Fatalf("expected forced commit failure with empty outcome, got %+v and %v", outcome, err)
	}
	if after := snapshotBrowserCutover(f.t, f.ctx, f.db); after != before {
		f.t.Fatal("failed settlement changed persistent state")
	}
	f.expectLogoutSettlement(s.scope, s.command(), application.BrowserV3SessionEnded, true, nil)
}

func (f v3FlowFixture) raceLogoutSettlement(originalFirst bool) {
	target := f.account()
	s := f.createLogoutSession(f.scope(), target, true)
	otherTarget := target
	otherTarget.ClientDeviceID = "other-logout-device"
	f.createLogoutSession(f.scope(), otherTarget, true)
	f.insertLogoutPush(s)
	f.exec(`UPDATE users SET alert_mode='notifications' WHERE id=$1`, target.UserID)
	ctx := f.ctx
	hold, err := f.db.Begin(ctx)
	f.expects(err, nil)
	defer hold.Rollback(ctx)
	_, err = hold.Exec(ctx, `SELECT 1 FROM push_subscriptions WHERE device_id=$1 FOR UPDATE`, s.device)
	f.expects(err, nil)
	original := make(chan error, 1)
	type result struct {
		outcome application.BrowserV3LogoutOutcome
		err     error
	}
	settled := make(chan result, 1)
	startOriginal := func() { go func() { original <- f.repo.LogoutBrowserV3Account(ctx, s.scope, s.logout) }() }
	startSettlement := func() {
		go func() {
			outcome, err := f.repo.SettleBrowserV3Logout(ctx, s.scope, s.command())
			settled <- result{outcome, err}
		}()
	}
	state, originalErr, live, receipts := application.BrowserV3SessionEnded, application.ErrRefreshToken, 1, 0
	if originalFirst {
		startOriginal()
		awaitBrowserV3Locks(f.t, ctx, f.db, `DELETE FROM push_subscriptions WHERE user_id=$1`, 1)
		startSettlement()
		state, originalErr, live, receipts = application.BrowserV3AccountConfirmed, nil, 0, 1
		target.SessionVersion++
	} else {
		startSettlement()
		awaitBrowserV3Locks(f.t, ctx, f.db, `DELETE FROM push_subscriptions p WHERE p.user_id=$1%`, 1)
		startOriginal()
	}
	awaitBrowserV3Locks(f.t, ctx, f.db, `SELECT scope_id FROM browser_cookie_scopes%`, 1)
	stored := make(chan error, 1)
	if !originalFirst {
		codec, err := pushcrypto.New(make([]byte, 32), make([]byte, 32))
		f.expects(err, nil)
		pushRepo := NewRepository(f.db, codec)
		sub := application.PushSubscription{Endpoint: "https://fcm.googleapis.com/send/" + uuid.NewString(), P256DH: "key", Auth: "auth"}
		go func() {
			stored <- pushRepo.StorePushSubscription(ctx, s.logout.Subject, s.device, 1, s.logout.Browser, s.logout.Generation, sub)
		}()
		awaitBrowserV3Locks(f.t, ctx, f.db, `SELECT session_version, alert_mode FROM users%`, 1)
	}
	f.expects(hold.Commit(ctx), nil)
	f.expects(<-original, originalErr)
	got := <-settled
	f.expects(got.err, nil)
	if got.outcome != (application.BrowserV3LogoutOutcome{State: state, RetirementRequired: true}) {
		f.t.Fatalf("wrong outcome from serialized logout race: %+v", got.outcome)
	}
	if !originalFirst {
		f.expects(<-stored, application.ErrPushSessionRevoked)
		f.count(0, `SELECT count(*) FROM push_subscriptions WHERE user_id=$1 AND device_id=$2`, target.UserID, s.device)
	}
	f.count(live, `SELECT count(*) FROM sessions WHERE user_id=$1 AND revoked_at IS NULL`, target.UserID)
	f.count(receipts, `SELECT count(*) FROM browser_logout_receipts WHERE user_id=$1`, target.UserID)
	f.count(1, `SELECT count(*) FROM users WHERE id=$1 AND session_version=$2`, target.UserID, target.SessionVersion)

	// Replay the very same operation after a later sign-in on the same device.
	replacement := f.createLogoutSession(s.scope, target, true)
	f.insertLogoutPush(replacement)
	before := snapshotBrowserCutover(f.t, ctx, f.db)
	f.expectLogoutSettlement(s.scope, s.command(), state, true, nil)
	if originalFirst {
		wrong := s.command()
		wrong.RequestID = uuid.New()
		f.expectLogoutSettlement(s.scope, wrong, application.BrowserV3SessionEnded, true, nil)
	}
	deletion, err := f.repo.PrepareBrowserCookieDeletion(ctx, s.scope, s.logout.Proof)
	f.expects(err, nil)
	cmd := s.command()
	cmd.Proof = nil
	f.expectLogoutSettlement(s.scope, cmd, application.BrowserV3SessionEnded, true, nil)
	absent, err := application.NewBrowserCookieSnapshot(nil)
	f.expects(err, nil)
	f.expects(f.repo.ConfirmBrowserCookieDeletion(ctx, s.scope, cmd.CookieName, deletion.Key, absent), nil)
	f.expectLogoutSettlement(s.scope, cmd, application.BrowserV3SessionEnded, false, nil)
	if after := snapshotBrowserCutover(f.t, ctx, f.db); after != before {
		f.t.Fatal("settlement replay changed account, session, head or push state")
	}
	if originalFirst {
		f.exec(`UPDATE browser_logout_receipts SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1`, target.UserID)
		f.expectLogoutSettlement(s.scope, s.command(), application.BrowserV3SessionEnded, false, nil)
	}
}
