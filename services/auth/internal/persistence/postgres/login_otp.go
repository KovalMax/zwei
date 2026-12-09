package postgres

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"math"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

// Every redemption and fence takes this per-challenge lock before account
// locks, including after the challenge row expires. Hash collisions only
// serialize unrelated transactions; they do not grant authorization.
func lockLoginOTPIdentity(ctx context.Context, tx pgx.Tx, challenge []byte) error {
	hash := sha256.Sum256(append([]byte("zwei/login-otp/fence-lock/v1\x00"), challenge...))
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1::bigint)`, int64(binary.BigEndian.Uint64(hash[:8])))
	return err
}

// An old or unconfigured replica cannot assert the bound; the deferred DB
// trigger then uses an infinite horizon rather than prematurely pruning.
func (r *Repository) markBoundedOTPAccess(ctx context.Context, tx pgx.Tx) error {
	return r.markBoundedOTPAccessAt(ctx, tx, time.Now())
}

func (r *Repository) markBoundedOTPAccessAt(ctx context.Context, tx pgx.Tx, authTime time.Time) error {
	if !r.otpAccessLifetimeBounded {
		return nil
	}
	// An excessive auth/database clock difference cannot safely establish a
	// finite JWT horizon. Verifier clocks must also meet the documented bound.
	_, err := tx.Exec(ctx, `SELECT set_config('zwei.otp_safe_access',CASE WHEN abs(extract(epoch FROM (clock_timestamp()-$1::timestamptz)))<=300 THEN '1' ELSE '0' END,true)`, authTime)
	return err
}

const maxLoginOTPFenceBindings = 65536

// LoginOTPDeadline derives challenge expiry from the authoritative database
// clock and fails closed if the Auth clock exceeds the documented skew bound.
func (r *Repository) LoginOTPDeadline(ctx context.Context, authTime time.Time) (time.Time, error) {
	var deadline time.Time
	var withinBound bool
	err := r.db.QueryRow(ctx, `SELECT clock_timestamp()+interval '10 minutes',abs(extract(epoch FROM (clock_timestamp()-$1::timestamptz)))<=300`, authTime).Scan(&deadline, &withinBound)
	if err != nil {
		return time.Time{}, err
	}
	if !withinBound {
		return time.Time{}, application.ErrLoginOTPUnavailable
	}
	return deadline, nil
}

// Binding capacity is serialized independently of admission and user locks.
// Never drop a live binding: a delayed response must remain fenceable even
// after its challenge expires. Saturation fails closed.
func lockLoginOTPBindingCapacity(ctx context.Context, tx pgx.Tx) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1::integer,$2::integer)`, 1515149647, 99); err != nil {
		return err
	}
	var count int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE otp_challenge_id IS NOT NULL`).Scan(&count); err != nil {
		return err
	}
	if count >= maxLoginOTPFenceBindings {
		return application.ErrLoginOTPUnavailable
	}
	return nil
}

// ReserveLoginOTP applies shared source/global and proof-bound browser limits
// without consulting the account, then atomically allocates a decoy.
func (r *Repository) ReserveLoginOTP(ctx context.Context, challenge, verifier, proofHash, sourceKey, emailKey, browserKey []byte, otherBrowserKeys ...[]byte) error {
	if len(challenge) != 32 || len(verifier) != 32 || len(proofHash) != 32 || len(sourceKey) != 32 || len(emailKey) != 32 || len(browserKey) != 32 || len(otherBrowserKeys) > 64 {
		return application.ErrInvalidInput
	}
	keys := make([][]byte, 0, len(otherBrowserKeys)+1)
	keys = append(keys, browserKey)
	for _, key := range otherBrowserKeys {
		if len(key) != 32 {
			return application.ErrInvalidInput
		}
		keys = append(keys, key)
	}
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = lockLoginOTPIdentity(ctx, tx, challenge); err != nil {
		return err
	}
	deadline := time.Unix(int64(binary.BigEndian.Uint32(challenge[:4])), 0).UTC()
	var fresh bool
	if err = tx.QueryRow(ctx, `SELECT $1::timestamptz>clock_timestamp() AND $1::timestamptz<=clock_timestamp()+interval '11 minutes'`, deadline).Scan(&fresh); err != nil {
		return err
	}
	if !fresh {
		return application.ErrInvalidInput
	}
	var fenced bool
	legacyHash := sha256.Sum256(challenge)
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM login_otp_restart_barriers WHERE challenge_id=$1) OR EXISTS(SELECT 1 FROM login_otp_fence_records WHERE challenge_id=$1 AND restart_blocked_until>clock_timestamp()) OR EXISTS(SELECT 1 FROM login_otp_legacy_id_guards WHERE challenge_hash=$2)`, challenge, legacyHash[:]).Scan(&fenced); err != nil {
		return err
	}
	if fenced {
		return application.ErrLoginOTPInvalid
	}
	if err = preflightLoginOTP(ctx, tx, application.LoginOTPRequest, sourceKey); err != nil {
		return err
	}
	// Public admission is serialized by preflight and independent of worker
	// settlement, so it must not wait on a worker-held settlement lock.
	var now time.Time
	var last *time.Time
	var browserCount int
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp(),max(occurred_at) FILTER(WHERE cooldown_granted),count(*) FILTER(WHERE cooldown_granted) FROM login_otp_budget_events WHERE operation=1 AND browser_key=$1 AND occurred_at>clock_timestamp()-interval '15 minutes'`, browserKey).Scan(&now, &last, &browserCount); err != nil {
		return err
	}
	cutover, err := loginOTPRecipientCutoverRetry(ctx, tx)
	if err != nil {
		return err
	}
	if cutover > 0 {
		if _, err = tx.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,browser_key,admitted,cooldown_granted,occurred_at) VALUES(1,$1,$2,$3,false,false,$4)`, sourceKey, emailKey, browserKey, now); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		return &application.LoginOTPRetryAfterError{Seconds: cutover}
	}
	var publicRetry int
	if err = tx.QueryRow(ctx, `SELECT COALESCE((SELECT GREATEST(1,CEIL(EXTRACT(EPOCH FROM (not_before-clock_timestamp())))::integer) FROM login_otp_cooldown_cutover WHERE singleton AND not_before>clock_timestamp()),0)`).Scan(&publicRetry); err != nil {
		return err
	}
	if publicRetry == 0 {
		// Admission is serialized under the global request lock. The cooldown
		// is independent of challenge, fence, queue and account outcome.
		err = tx.QueryRow(ctx, `SELECT GREATEST(1,CEIL(EXTRACT(EPOCH FROM (created_at+interval '30 seconds'-clock_timestamp())))::integer) FROM login_otp_reservation_cooldowns WHERE browser_key=ANY($1::bytea[]) AND recipient_key=$2 AND created_at>clock_timestamp()-interval '30 seconds' ORDER BY created_at DESC LIMIT 1`, keys, emailKey).Scan(&publicRetry)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
	}
	if publicRetry > 0 {
		if _, err = tx.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,browser_key,admitted,cooldown_granted,occurred_at) VALUES(1,$1,$2,$3,false,false,$4)`, sourceKey, emailKey, browserKey, now); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		if publicRetry > 600 {
			publicRetry = 600
		}
		return &application.LoginOTPRetryAfterError{Seconds: publicRetry}
	}
	available, err := lockLoginOTPRecipientCapacity(ctx, tx)
	if err != nil {
		return err
	}
	if !available {
		if _, err = tx.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,browser_key,admitted,cooldown_granted,occurred_at) VALUES(1,$1,$2,$3,false,false,$4)`, sourceKey, emailKey, browserKey, now); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		return application.ErrLoginOTPUnavailable
	}
	recipientRetry, err := loginOTPRecipientRetry(ctx, tx, application.LoginOTPRequest, emailKey, 12)
	if err != nil {
		return err
	}
	if recipientRetry > 0 {
		if _, err = tx.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,browser_key,admitted,cooldown_granted,occurred_at) VALUES(1,$1,$2,$3,false,false,$4)`, sourceKey, emailKey, browserKey, now); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		return &application.LoginOTPRetryAfterError{Seconds: recipientRetry}
	}
	// An early-version active challenge lacks a browser pseudonym and cannot
	// be safely matched to an ambient proof. Pause issuance uniformly until it
	// expires/fences rather than silently replacing a still-usable code.
	var legacyUntil *time.Time
	if err = tx.QueryRow(ctx, `SELECT max(c.expires_at) FROM login_otp_challenges c LEFT JOIN login_otp_fence_records f ON f.challenge_id=c.challenge_id WHERE c.browser_key IS NULL AND c.redeemed_at IS NULL AND c.expires_at>clock_timestamp() AND f.fenced_at IS NULL`).Scan(&legacyUntil); err != nil {
		return err
	}
	if legacyUntil != nil {
		if _, err = tx.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,browser_key,admitted,cooldown_granted,occurred_at) VALUES(1,$1,$2,$3,false,false,$4)`, sourceKey, emailKey, browserKey, now); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		seconds := int(math.Ceil(legacyUntil.Sub(now).Seconds()))
		if seconds < 1 {
			seconds = 1
		}
		if seconds > 660 {
			seconds = 660
		}
		return &application.LoginOTPRetryAfterError{Seconds: seconds}
	}
	if browserCount >= 12 || (last != nil && last.After(now.Add(-30*time.Second))) {
		if _, err = tx.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,browser_key,admitted,cooldown_granted,occurred_at) VALUES(1,$1,$2,$3,false,false,$4)`, sourceKey, emailKey, browserKey, now); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		return application.ErrLoginOTPCooldown
	}
	// Reserve uniform SMTP capacity before acknowledging any challenge. Every
	// real or decoy request spends one slot; saturation cannot replace a code.
	capacity, err := lockLoginOTPDeliveryCapacity(ctx, tx)
	if err != nil {
		return err
	}
	if !capacity {
		if _, err = tx.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,browser_key,admitted,cooldown_granted,occurred_at) VALUES(1,$1,$2,$3,false,false,$4)`, sourceKey, emailKey, browserKey, now); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		return application.ErrLoginOTPUnavailable
	}
	var count int
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges`).Scan(&count); err != nil {
		return err
	}
	if count >= 2048 {
		return application.ErrLoginOTPUnavailable
	}
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM login_otp_fence_records`).Scan(&count); err != nil {
		return err
	}
	if count >= 67584 {
		return application.ErrLoginOTPUnavailable
	}
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM login_otp_reservation_cooldowns`).Scan(&count); err != nil {
		return err
	}
	if count >= 4096 {
		return application.ErrLoginOTPUnavailable
	}
	if _, err = tx.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,browser_key,admitted,cooldown_granted,challenge_id,occurred_at) VALUES(1,$1,$2,$3,false,true,$4,$5)`, sourceKey, emailKey, browserKey, challenge, now); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,expires_at,created_at) VALUES($1,$2,$3,$4,$5,$6)`, challenge, proofHash, verifier, emailKey, deadline, now); err != nil {
		return err
	}
	result, err := tx.Exec(ctx, `INSERT INTO login_otp_challenges(challenge_id,user_id,user_session_version,verifier,proof_hash,email_key,browser_key,expires_at,created_at,delivery_pending_until) SELECT $1,NULL,NULL,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '25 seconds' WHERE $6::timestamptz>clock_timestamp()`, challenge, verifier, proofHash, emailKey, browserKey, deadline, now)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return application.ErrInvalidInput
	}
	if _, err = tx.Exec(ctx, `INSERT INTO login_otp_delivery_events(challenge_id,occurred_at) VALUES($1,clock_timestamp())`, challenge); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO login_otp_recipient_events(operation,recipient_key,challenge_id,occurred_at) VALUES(1,$1,$2,clock_timestamp())`, emailKey, challenge); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO login_otp_reservation_cooldowns(browser_key,recipient_key,created_at) VALUES($1,$2,clock_timestamp()) ON CONFLICT(browser_key,recipient_key) DO UPDATE SET created_at=EXCLUDED.created_at`, browserKey, emailKey); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// CancelLoginOTPReservation removes only an unpromoted, unfenced credential.
// The public cooldown and abuse reservations remain; issued codes and fences
// cannot be invalidated by handoff cleanup.
func (r *Repository) CancelLoginOTPReservation(ctx context.Context, challenge []byte) error {
	if len(challenge) != 32 {
		return application.ErrInvalidInput
	}
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = lockLoginOTPIdentity(ctx, tx, challenge); err != nil {
		return err
	}
	var owner *uuid.UUID
	var redeemed, pending *time.Time
	err = tx.QueryRow(ctx, `SELECT user_id,redeemed_at,delivery_pending_until FROM login_otp_challenges WHERE challenge_id=$1 FOR UPDATE`, challenge).Scan(&owner, &redeemed, &pending)
	if errors.Is(err, pgx.ErrNoRows) {
		return tx.Commit(ctx)
	}
	if err != nil {
		return err
	}
	if owner != nil || redeemed != nil || pending == nil {
		return application.ErrLoginOTPUnavailable
	}
	var fenced *time.Time
	err = tx.QueryRow(ctx, `SELECT fenced_at FROM login_otp_fence_records WHERE challenge_id=$1 FOR UPDATE`, challenge).Scan(&fenced)
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrLoginOTPUnavailable
	}
	if err != nil {
		return err
	}
	if fenced != nil {
		return application.ErrLoginOTPUnavailable
	}
	if _, err = tx.Exec(ctx, `DELETE FROM login_otp_challenges WHERE challenge_id=$1 AND user_id IS NULL AND redeemed_at IS NULL`, challenge); err != nil {
		return err
	}
	result, err := tx.Exec(ctx, `DELETE FROM login_otp_fence_records WHERE challenge_id=$1 AND (restart_blocked_until IS NULL OR restart_blocked_until<=clock_timestamp()) AND NOT EXISTS(SELECT 1 FROM browser_auth_heads WHERE otp_fence_id=$1)`, challenge)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return application.ErrLoginOTPUnavailable
	}
	// A reservation spends its recipient and delivery budgets even if handoff
	// fails; otherwise an attacker can repeatedly cancel to bypass admission.
	return tx.Commit(ctx)
}

func (r *Repository) FinalizeLoginOTP(ctx context.Context, email string, challenge, emailKey []byte) (bool, error) {
	if err := r.ReclaimLoginOTP(ctx); err != nil {
		return false, err
	}
	return r.finalizeLoginOTP(ctx, email, challenge, emailKey, uuid.Nil)
}

// The worker promotes a decoy only after locking and rechecking the account.
func (r *Repository) finalizeLoginOTP(ctx context.Context, email string, challenge, emailKey []byte, expected uuid.UUID) (bool, error) {
	if email == "" || len(challenge) != 32 || len(emailKey) != 32 {
		return false, application.ErrInvalidInput
	}
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var id uuid.UUID
	var version int64
	var eligible bool
	err = tx.QueryRow(ctx, `SELECT id,session_version,NOT is_admin AND kyc_status=$2 AND email_verified_at IS NOT NULL FROM users WHERE email=$1 FOR UPDATE`, email, user.KYCActive).Scan(&id, &version, &eligible)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, err
	}
	if expected != uuid.Nil && expected != id {
		eligible = false
	}
	var actual []byte
	var fenced *time.Time
	var existing *uuid.UUID
	var expires time.Time
	var pending *time.Time
	err = tx.QueryRow(ctx, `SELECT email_key,fenced_at,user_id,expires_at,delivery_pending_until FROM login_otp_challenges WHERE challenge_id=$1 FOR UPDATE`, challenge).Scan(&actual, &fenced, &existing, &expires, &pending)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, tx.Commit(ctx)
	}
	if err != nil {
		return false, err
	}
	if subtle.ConstantTimeCompare(actual, emailKey) != 1 || fenced != nil || existing != nil || pending == nil {
		return false, tx.Commit(ctx)
	}
	var eventID int64
	err = tx.QueryRow(ctx, `SELECT id FROM login_otp_budget_events WHERE operation=1 AND challenge_id=$1 AND email_key=$2 AND cooldown_granted AND NOT admitted FOR UPDATE`, challenge, emailKey).Scan(&eventID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, tx.Commit(ctx)
	}
	if err != nil {
		return false, err
	}
	// Serialize promotion with a proof-bound fence only after the account lock
	// has been obtained; a fence never waits on the account itself.
	var markerFenced *time.Time
	err = tx.QueryRow(ctx, `SELECT fenced_at FROM login_otp_fence_records WHERE challenge_id=$1 FOR SHARE`, challenge).Scan(&markerFenced)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, tx.Commit(ctx)
	}
	if err != nil {
		return false, err
	}
	if markerFenced != nil {
		return false, tx.Commit(ctx)
	}
	var owner, sessionVersion any
	if eligible {
		owner, sessionVersion = id, version
	}
	result, err := tx.Exec(ctx, `UPDATE login_otp_challenges SET user_id=$2,user_session_version=$3,delivery_pending_until=NULL WHERE challenge_id=$1 AND user_id IS NULL AND fenced_at IS NULL AND expires_at>clock_timestamp() AND delivery_pending_until>clock_timestamp()`, challenge, owner, sessionVersion)
	if err != nil {
		return false, err
	}
	if result.RowsAffected() != 1 {
		return false, tx.Commit(ctx)
	}
	if eligible {
		if _, err = tx.Exec(ctx, `UPDATE login_otp_budget_events SET admitted=true WHERE id=$1`, eventID); err != nil {
			return false, err
		}
	}
	return eligible, tx.Commit(ctx)
}

// StoreLoginOTPChallenge atomically admits and stores an eligible account's
// challenge. Source and email keys must be independently keyed, purpose-bound
// server digests of the trusted IP and normalized email, respectively. Email
// must match the locked account; callers must never accept digest values from
// the request. Delivery is permitted only after commit. This remains unwired.
func (r *Repository) StoreLoginOTPChallenge(ctx context.Context, userID uuid.UUID, email string, challengeID, verifier, proofHash, sourceKey, emailKey, browserKey []byte) error {
	if userID == uuid.Nil || email == "" || len(challengeID) != 32 || len(verifier) != 32 || len(proofHash) != 32 || len(sourceKey) != 32 || len(emailKey) != 32 || len(browserKey) != 32 {
		return application.ErrInvalidInput
	}
	if err := r.ReserveLoginOTP(ctx, challengeID, verifier, proofHash, sourceKey, emailKey, browserKey); err != nil {
		if errors.Is(err, application.ErrLoginOTPCooldown) {
			return application.ErrLoginOTPBudgetExceeded
		}
		return err
	}
	issued, err := r.finalizeLoginOTP(ctx, email, challengeID, emailKey, userID)
	if err != nil {
		return err
	}
	if !issued {
		return application.ErrLoginOTPInvalid
	}
	return nil
}

// Wrong-code handling touches only the same proof-bound record for real and
// decoy challenges. It never waits on the target account or browser head.
func (r *Repository) checkLoginOTP(ctx context.Context, p application.RedeemLoginOTPParams) (uuid.UUID, error) {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return uuid.Nil, err
	}
	defer tx.Rollback(ctx)
	if err = lockLoginOTPIdentity(ctx, tx, p.ChallengeID); err != nil {
		return uuid.Nil, err
	}
	var proof, verifier, emailKey []byte
	var expires time.Time
	var attempts int
	var fenced *time.Time
	err = tx.QueryRow(ctx, `SELECT proof_hash,verifier,email_key,expires_at,attempts,fenced_at FROM login_otp_fence_records WHERE challenge_id=$1 FOR UPDATE`, p.ChallengeID).Scan(&proof, &verifier, &emailKey, &expires, &attempts, &fenced)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, application.ErrLoginOTPInvalid
	}
	if err != nil {
		return uuid.Nil, err
	}
	var now time.Time
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return uuid.Nil, err
	}
	if subtle.ConstantTimeCompare(proof, p.ProofHash) != 1 {
		return uuid.Nil, application.ErrLoginOTPInvalid
	}
	if len(emailKey) != 32 {
		return uuid.Nil, application.ErrLoginOTPUnavailable
	}
	cutover, err := loginOTPRecipientCutoverRetry(ctx, tx)
	if err != nil {
		return uuid.Nil, err
	}
	if cutover > 0 {
		return uuid.Nil, &application.LoginOTPRetryAfterError{Seconds: cutover}
	}
	available, err := lockLoginOTPRecipientCapacity(ctx, tx)
	if err != nil {
		return uuid.Nil, err
	}
	if !available {
		return uuid.Nil, application.ErrLoginOTPUnavailable
	}
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return uuid.Nil, err
	}
	retry, err := loginOTPRecipientRetry(ctx, tx, application.LoginOTPVerify, emailKey, 10)
	if err != nil {
		return uuid.Nil, err
	}
	if retry > 0 {
		return uuid.Nil, &application.LoginOTPRetryAfterError{Seconds: retry}
	}
	// This proof-valid attempt is counted before comparing any code,
	// including malformed or correct inputs. Denials never append an event.
	if _, err = tx.Exec(ctx, `INSERT INTO login_otp_recipient_events(operation,recipient_key,challenge_id,occurred_at) VALUES(2,$1,$2,clock_timestamp())`, emailKey, p.ChallengeID); err != nil {
		return uuid.Nil, err
	}
	if fenced != nil || attempts >= 5 || !expires.After(now) {
		if err = tx.Commit(ctx); err != nil {
			return uuid.Nil, err
		}
		return uuid.Nil, application.ErrLoginOTPInvalid
	}
	if subtle.ConstantTimeCompare(verifier, p.Verifier) != 1 {
		result, err := tx.Exec(ctx, `UPDATE login_otp_fence_records SET attempts=attempts+1 WHERE challenge_id=$1 AND attempts<5 AND fenced_at IS NULL AND expires_at>clock_timestamp()`, p.ChallengeID)
		if err != nil {
			return uuid.Nil, err
		}
		if result.RowsAffected() != 1 {
			if err = tx.Commit(ctx); err != nil {
				return uuid.Nil, err
			}
			return uuid.Nil, application.ErrLoginOTPInvalid
		}
		if err = tx.Commit(ctx); err != nil {
			return uuid.Nil, err
		}
		return uuid.Nil, application.ErrLoginOTPWrongCode
	}
	var target *uuid.UUID
	var redeemed *time.Time
	err = tx.QueryRow(ctx, `SELECT user_id,redeemed_at FROM login_otp_challenges WHERE challenge_id=$1`, p.ChallengeID).Scan(&target, &redeemed)
	if errors.Is(err, pgx.ErrNoRows) {
		if err = tx.Commit(ctx); err != nil {
			return uuid.Nil, err
		}
		return uuid.Nil, application.ErrLoginOTPInvalid
	}
	if err != nil {
		return uuid.Nil, err
	}
	if target == nil || redeemed != nil {
		if err = tx.Commit(ctx); err != nil {
			return uuid.Nil, err
		}
		return uuid.Nil, application.ErrLoginOTPInvalid
	}
	if err = tx.Commit(ctx); err != nil {
		return uuid.Nil, err
	}
	return *target, nil
}

// RedeemLoginOTP creates only an independent head. Wrong verifiers commit an
// attempt; redemption, the new session and access issuance commit together.
func (r *Repository) RedeemLoginOTP(ctx context.Context, p application.RedeemLoginOTPParams, issue func(user.Session) error) error {
	if !validLoginOTPRedeem(p, issue) {
		return application.ErrInvalidInput
	}
	target, err := r.prepareLoginOTPRedeem(ctx, p)
	if err != nil {
		return err
	}
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	create := func(device uuid.UUID, version int64) error {
		return createBrowserSessionLocked(ctx, tx, p.Browser, p.Generation, target, device, p.RefreshHash, version, p.RefreshExpiresAt, issue)
	}
	if err := r.redeemLoginOTPLocked(ctx, tx, p, target, create); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func validLoginOTPRedeem(p application.RedeemLoginOTPParams, issue func(user.Session) error) bool {
	return p.Current == nil && len(p.ChallengeID) == 32 && len(p.Verifier) == 32 && len(p.ProofHash) == 32 &&
		len(p.SourceKey) == 32 && len(p.RefreshHash) == 32 && p.Browser != uuid.Nil && p.Generation != uuid.Nil &&
		len(p.ClientDeviceID) >= 8 && len(p.ClientDeviceID) <= 128 && !p.RefreshExpiresAt.IsZero() && issue != nil
}

func (r *Repository) prepareLoginOTPRedeem(ctx context.Context, p application.RedeemLoginOTPParams) (uuid.UUID, error) {
	// Admission commits independently: a rejected verifier or an issuance
	// failure must not roll back its shared brute-force budget.
	_, err := r.admitLoginOTPVerificationSource(ctx, p.SourceKey, p.ChallengeID)
	if err != nil {
		return uuid.Nil, err
	}
	target, err := r.checkLoginOTP(ctx, p)
	if err != nil {
		return uuid.Nil, err
	}
	if err = r.pruneInactiveOTPFenceBindings(ctx); err != nil {
		return uuid.Nil, err
	}
	return target, nil
}

func (r *Repository) redeemLoginOTPLocked(ctx context.Context, tx pgx.Tx, p application.RedeemLoginOTPParams, target uuid.UUID, create func(uuid.UUID, int64) error) error {
	ids := []uuid.UUID{target}
	rows, err := tx.Query(ctx, `SELECT id,session_version,NOT is_admin AND kyc_status=$2 AND email_verified_at IS NOT NULL
		FROM users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`, ids, user.KYCActive)
	if err != nil {
		return err
	}
	var foundTarget, eligible bool
	var version int64
	for rows.Next() {
		var id uuid.UUID
		var v int64
		var ok bool
		if err = rows.Scan(&id, &v, &ok); err != nil {
			rows.Close()
			return err
		}
		if id == target {
			foundTarget, eligible, version = true, ok, v
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	if !foundTarget || !eligible {
		return application.ErrLoginOTPInvalid
	}
	// Snapshot only: do not lock the challenge while waiting for head/device
	// work. The authoritative record and challenge are rechecked before commit.
	var initialVersion int64
	var initialRedeemed *time.Time
	var initialExpires time.Time
	err = tx.QueryRow(ctx, `SELECT user_session_version,redeemed_at,expires_at FROM login_otp_challenges WHERE challenge_id=$1 AND user_id=$2`, p.ChallengeID, target).Scan(&initialVersion, &initialRedeemed, &initialExpires)
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrLoginOTPInvalid
	}
	if err != nil {
		return err
	}
	var now time.Time
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return err
	}
	if initialVersion != version || initialRedeemed != nil || !initialExpires.After(now) {
		return application.ErrLoginOTPInvalid
	}
	if !p.RefreshExpiresAt.After(now) {
		return application.ErrInvalidInput
	}
	device, err := ensureDevice(ctx, tx, target, p.ClientDeviceID, p.DeviceName)
	if err != nil {
		return err
	}
	// Head/device acquisition can wait too; never redeem after expiry.
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return err
	}
	if !p.RefreshExpiresAt.After(now) {
		return application.ErrInvalidInput
	}
	err = create(device, version)
	if err != nil {
		return err
	}
	// Session inserts, head changes and the issuer may have waited. Check
	// both credentials at the final consumption point, rolling everything
	// back if either expired while the transaction was in flight.
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return err
	}
	if !p.RefreshExpiresAt.After(now) {
		return application.ErrInvalidInput
	}
	// This binding outlives the short-lived challenge row and lets a later
	// fence retire only the session/head minted by this challenge.
	if err = r.markBoundedOTPAccess(ctx, tx); err != nil {
		return err
	}
	if err = lockLoginOTPBindingCapacity(ctx, tx); err != nil {
		return err
	}
	result, err := tx.Exec(ctx, `UPDATE sessions SET otp_challenge_id=$1,otp_proof_hash=$2,otp_browser_id=$3,otp_generation=$4 WHERE refresh_token_hash=$5`, p.ChallengeID, p.ProofHash, p.Browser, p.Generation, p.RefreshHash)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return application.ErrLoginOTPUnavailable
	}
	// This is the first challenge lock in the account transaction: fences can
	// complete while a user/head/issuer is blocked and win by marking it first.
	if err = lockLoginOTPIdentity(ctx, tx, p.ChallengeID); err != nil {
		return err
	}
	var proofHash, stored []byte
	var expires time.Time
	var attempts int
	var fenced *time.Time
	err = tx.QueryRow(ctx, `SELECT proof_hash,verifier,expires_at,attempts,fenced_at FROM login_otp_fence_records WHERE challenge_id=$1 FOR UPDATE`, p.ChallengeID).Scan(&proofHash, &stored, &expires, &attempts, &fenced)
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrLoginOTPInvalid
	}
	if err != nil {
		return err
	}
	var challengeVersion int64
	var redeemed *time.Time
	err = tx.QueryRow(ctx, `SELECT user_session_version,redeemed_at FROM login_otp_challenges WHERE challenge_id=$1 AND user_id=$2 FOR UPDATE`, p.ChallengeID, target).Scan(&challengeVersion, &redeemed)
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrLoginOTPInvalid
	}
	if err != nil {
		return err
	}
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return err
	}
	if subtle.ConstantTimeCompare(proofHash, p.ProofHash) != 1 || subtle.ConstantTimeCompare(stored, p.Verifier) != 1 || fenced != nil || attempts >= 5 || redeemed != nil || challengeVersion != version || !expires.After(now) {
		return application.ErrLoginOTPInvalid
	}
	if _, err = tx.Exec(ctx, `UPDATE browser_auth_heads SET otp_fence_id=$4,otp_access_cleanup_after=clock_timestamp()+interval '71 minutes' WHERE browser_id=$1 AND generation=$2 AND user_id=$3`, p.Browser, p.Generation, target, p.ChallengeID); err != nil {
		return err
	}
	// Repeat expiry predicates at the actual consumption statement. The fence
	// binding write above may itself wait; transaction-start time is not enough.
	result, err = tx.Exec(ctx, `UPDATE login_otp_challenges SET redeemed_at=clock_timestamp(),redeemed_browser_id=$2,redeemed_generation=$3
		WHERE challenge_id=$1 AND expires_at>clock_timestamp() AND $4::timestamptz>clock_timestamp()`, p.ChallengeID, p.Browser, p.Generation, p.RefreshExpiresAt)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return application.ErrLoginOTPInvalid
	}
	return nil
}
