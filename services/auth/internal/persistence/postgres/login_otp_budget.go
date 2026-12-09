package postgres

import (
	"context"
	"crypto/sha256"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Source/global admission is committed before any challenge lookup. Recipient
// accounting is separate and requires a proof-bound challenge marker.
func (r *Repository) admitLoginOTPVerificationSource(ctx context.Context, source, challenge []byte) (int64, error) {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	if err := preflightLoginOTP(ctx, tx, application.LoginOTPVerify, source); err != nil {
		return 0, err
	}
	key := sha256.Sum256(append([]byte("zwei/login-otp/verify-source/v1\x00"), challenge...))
	var id int64
	if err = tx.QueryRow(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,admitted,occurred_at) VALUES($1,$2,$3,false,clock_timestamp()) RETURNING id`, int16(application.LoginOTPVerify), source, key[:]).Scan(&id); err != nil {
		return 0, err
	}
	if err = tx.Commit(ctx); err != nil {
		return 0, err
	}
	return id, nil
}

const (
	otpRecoveryProof   = 1
	otpRecoveryInvalid = 2
	otpRecoveryRestart = 3
	otpRecoveryReplay  = 4
)

// Every recovery lane has independent locks, retention and storage caps.
// Invalid proofs and unauthenticated restarts cannot exhaust the proof lane.
func admitLoginOTPRecovery(ctx context.Context, tx pgx.Tx, kind int, source []byte) error {
	if len(source) != 32 || kind < otpRecoveryProof || kind > otpRecoveryReplay {
		return application.ErrInvalidInput
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1::integer,$2::integer)`, 1515149647, 10+kind); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM login_otp_recovery_events WHERE id IN (SELECT id FROM login_otp_recovery_events WHERE kind=$1 AND occurred_at<=clock_timestamp()-interval '1 minute' ORDER BY occurred_at LIMIT 256 FOR UPDATE SKIP LOCKED)`, kind); err != nil {
		return err
	}
	var recent, perSource, total int
	if err := tx.QueryRow(ctx, `SELECT count(*) FILTER(WHERE occurred_at>clock_timestamp()-interval '1 minute'),count(*) FILTER(WHERE source_key=$2 AND occurred_at>clock_timestamp()-interval '1 minute'),count(*) FROM login_otp_recovery_events WHERE kind=$1`, kind, source).Scan(&recent, &perSource, &total); err != nil {
		return err
	}
	if recent >= 120 || perSource >= 30 || total >= 512 {
		return application.ErrLoginOTPSourceLimited
	}
	_, err := tx.Exec(ctx, `INSERT INTO login_otp_recovery_events(kind,source_key,occurred_at) VALUES($1,$2,clock_timestamp())`, kind, source)
	return err
}

// Request admission takes this lock without looking up a user. Real and decoy
// reservations spend capacity equally; a held account cannot block admission.
func lockLoginOTPDeliveryCapacity(ctx context.Context, tx pgx.Tx) (bool, error) {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1::integer,$2::integer)`, 1515149647, 5); err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM login_otp_delivery_events WHERE id IN (SELECT id FROM login_otp_delivery_events WHERE occurred_at<=clock_timestamp()-interval '15 minutes' ORDER BY occurred_at LIMIT 256 FOR UPDATE SKIP LOCKED)`); err != nil {
		return false, err
	}
	var recent, total int
	if err := tx.QueryRow(ctx, `SELECT count(*) FILTER(WHERE occurred_at>clock_timestamp()-interval '1 minute'),count(*) FROM login_otp_delivery_events`).Scan(&recent, &total); err != nil {
		return false, err
	}
	return recent < 24 && total < 512, nil
}

// Recipient admission is globally serialized only around bounded indexed
// accounting; neither issuance nor verification holds an account lock here.
func lockLoginOTPRecipientCapacity(ctx context.Context, tx pgx.Tx) (bool, error) {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1::integer,$2::integer)`, 1515149647, 6); err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM login_otp_recipient_events WHERE id IN (SELECT id FROM login_otp_recipient_events WHERE occurred_at<=clock_timestamp()-interval '1 hour' ORDER BY occurred_at LIMIT 256 FOR UPDATE SKIP LOCKED)`); err != nil {
		return false, err
	}
	var count int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events`).Scan(&count); err != nil {
		return false, err
	}
	return count < 16384, nil
}

func loginOTPRecipientRetry(ctx context.Context, tx pgx.Tx, operation application.LoginOTPOperation, key []byte, limit int) (int, error) {
	var count, retry int
	err := tx.QueryRow(ctx, `SELECT count(*),COALESCE(GREATEST(1,CEIL(EXTRACT(EPOCH FROM (min(occurred_at)+interval '1 hour'-clock_timestamp())))::integer),0) FROM login_otp_recipient_events WHERE operation=$1 AND recipient_key=$2 AND occurred_at>clock_timestamp()-interval '1 hour'`, int16(operation), key).Scan(&count, &retry)
	if err != nil {
		return 0, err
	}
	if count < limit {
		return 0, nil
	}
	if retry > 3600 {
		retry = 3600
	}
	return retry, nil
}

func loginOTPRecipientCutoverRetry(ctx context.Context, tx pgx.Tx) (int, error) {
	var retry int
	err := tx.QueryRow(ctx, `SELECT COALESCE((SELECT GREATEST(1,CEIL(EXTRACT(EPOCH FROM (not_before-clock_timestamp())))::integer) FROM login_otp_recipient_cutover WHERE singleton AND not_before>clock_timestamp()),0)`).Scan(&retry)
	if err != nil {
		return 0, err
	}
	if retry > 3600 {
		retry = 3600
	}
	return retry, nil
}

// A binding is safe to remove when its generation is gone, its current
// session has an obsolete account version, or no refresh can rotate and the
// tracked last-access horizon has passed. Never infer this from the original
// session expiry: a current generation can have a rotated refresh credential.
const otpFenceJoins = ` LEFT JOIN browser_auth_heads h ON h.browser_id=s.otp_browser_id AND h.generation=s.otp_generation AND h.user_id=s.user_id AND h.current_refresh_hash IS NOT NULL
	LEFT JOIN users u ON u.id=s.user_id
	LEFT JOIN sessions current_session ON current_session.refresh_token_hash=h.current_refresh_hash `
const otpFencePrunable = `(h.browser_id IS NULL OR h.otp_fence_id IS DISTINCT FROM s.otp_challenge_id
	OR (current_session.id IS NOT NULL AND current_session.user_session_version<>u.session_version)
	OR (h.otp_access_cleanup_after IS NOT NULL AND h.otp_access_cleanup_after<=clock_timestamp() AND (current_session.id IS NULL OR current_session.revoked_at IS NOT NULL OR current_session.expires_at<=clock_timestamp())))`

// Reclamation runs separately from admission. It acquires candidate account
// locks in UUID order with SKIP LOCKED, then rechecks under those locks, so a
// concurrent refresh cannot reactivate a generation after its fence is pruned.
func (r *Repository) pruneInactiveOTPFenceBindings(ctx context.Context) error {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	after, cursorLocked, err := lockOTPReclaimCursor(ctx, tx, "bindings")
	if err != nil {
		return err
	}
	if !cursorLocked {
		return tx.Commit(ctx)
	}
	// Limit only after SKIP LOCKED: a full page of locked early users must not
	// starve eligible users later in UUID order.
	rows, err := tx.Query(ctx, otpFenceCandidateLockSQL, after)
	if err != nil {
		return err
	}
	var locked []uuid.UUID
	for rows.Next() {
		var id uuid.UUID
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		locked = append(locked, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	if len(locked) == 0 {
		if after != nil {
			if err = advanceOTPReclaimCursor(ctx, tx, "bindings", nil); err != nil {
				return err
			}
		}
		return tx.Commit(ctx)
	}
	if err = advanceOTPReclaimCursor(ctx, tx, "bindings", locked); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, otpFencePruneUpdateSQL, locked)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

const otpFenceCandidateLockSQL = `WITH candidates AS MATERIALIZED (
	SELECT DISTINCT s.user_id FROM sessions s ` + otpFenceJoins + ` WHERE s.otp_challenge_id IS NOT NULL AND ` + otpFencePrunable + `
) SELECT u.id FROM users u JOIN candidates c ON c.user_id=u.id WHERE ($1::uuid IS NULL OR u.id>$1) ORDER BY u.id LIMIT 256 FOR UPDATE OF u SKIP LOCKED`

const otpFencePruneUpdateSQL = `UPDATE sessions SET otp_challenge_id=NULL,otp_proof_hash=NULL,otp_browser_id=NULL,otp_generation=NULL WHERE id IN (
	SELECT s.id FROM sessions s ` + otpFenceJoins + ` WHERE s.otp_challenge_id IS NOT NULL AND s.user_id=ANY($1::uuid[]) AND ` + otpFencePrunable + ` ORDER BY s.id LIMIT 256 FOR UPDATE OF s SKIP LOCKED)`

// Every caller commits its source/global event or credential reservation
// while holding these shared locks. Denied sources allocate no event.
func preflightLoginOTP(ctx context.Context, tx pgx.Tx, operation application.LoginOTPOperation, sourceKey []byte) error {
	if len(sourceKey) != 32 {
		return application.ErrInvalidInput
	}
	var globalLimit, sourceLimit int
	switch operation {
	case application.LoginOTPRequest:
		globalLimit, sourceLimit = 24, 24
	case application.LoginOTPVerify:
		globalLimit, sourceLimit = 120, 30
	default:
		return application.ErrInvalidInput
	}
	// The shared storage lock makes absolute caps safe across both operations.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1::integer,$2::integer)`, 1515149647, 0); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1::integer,$2::integer)`, 1515149647, int32(operation)); err != nil {
		return err
	}
	var now time.Time
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return err
	}
	// SKIP LOCKED prevents cleanup from blocking an in-flight redemption.
	if _, err := tx.Exec(ctx, `DELETE FROM login_otp_budget_events WHERE id IN
		(SELECT id FROM login_otp_budget_events WHERE occurred_at <= $1 ORDER BY occurred_at LIMIT 256 FOR UPDATE SKIP LOCKED)`,
		now.Add(-15*time.Minute)); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM login_otp_reservation_cooldowns WHERE (browser_key,recipient_key) IN (SELECT browser_key,recipient_key FROM login_otp_reservation_cooldowns WHERE created_at<=clock_timestamp()-interval '10 minutes' ORDER BY created_at LIMIT 256 FOR UPDATE SKIP LOCKED)`); err != nil {
		return err
	}
	// Unsettled reservations that timed out can never be delivered. Remove their
	// challenge and its verifier in bounded batches. Keep only the proof marker
	// needed for recovery and the independent public/abuse tombstones. A keyed
	// recipient digest replaces the verifier to preserve uniform wrong-code paths.
	if _, err := tx.Exec(ctx, `WITH expired AS MATERIALIZED (
		SELECT c.challenge_id FROM login_otp_challenges c JOIN login_otp_fence_records f ON f.challenge_id=c.challenge_id
		WHERE c.delivery_pending_until<=clock_timestamp() AND c.user_id IS NULL AND c.redeemed_at IS NULL
		AND f.fenced_at IS NULL
		AND NOT EXISTS(SELECT 1 FROM browser_auth_heads h WHERE h.otp_fence_id=f.challenge_id)
		ORDER BY c.delivery_pending_until LIMIT 256 FOR UPDATE OF c SKIP LOCKED FOR UPDATE OF f SKIP LOCKED
	), removed AS (DELETE FROM login_otp_challenges c USING expired e WHERE c.challenge_id=e.challenge_id RETURNING c.challenge_id)
	UPDATE login_otp_fence_records f SET verifier=f.email_key FROM removed r WHERE f.challenge_id=r.challenge_id`); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM login_otp_challenges WHERE challenge_id IN
		(SELECT challenge_id FROM login_otp_challenges WHERE created_at <= $1 AND expires_at<=clock_timestamp() ORDER BY created_at LIMIT 256 FOR UPDATE SKIP LOCKED)`, now.Add(-time.Hour)); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM login_otp_fence_records WHERE challenge_id IN (
		SELECT f.challenge_id FROM login_otp_fence_records f WHERE f.created_at<=$1 AND f.expires_at<=clock_timestamp() AND (f.restart_blocked_until IS NULL OR f.restart_blocked_until<=clock_timestamp()) AND NOT EXISTS(SELECT 1 FROM login_otp_challenges c WHERE c.challenge_id=f.challenge_id AND c.expires_at>clock_timestamp()) AND NOT EXISTS(SELECT 1 FROM browser_auth_heads h WHERE h.otp_fence_id=f.challenge_id)
		ORDER BY f.created_at LIMIT 256 FOR UPDATE OF f SKIP LOCKED)`, now.Add(-time.Hour)); err != nil {
		return err
	}
	var global, source, total int
	if err := tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE operation=$1 AND occurred_at>$2), count(*) FILTER (WHERE operation=$1 AND occurred_at>$2 AND source_key=$3), count(*) FROM login_otp_budget_events`, int16(operation), now.Add(-time.Minute), sourceKey).Scan(&global, &source, &total); err != nil {
		return err
	}
	// Denied sources do not allocate events or consume global capacity.
	if source >= sourceLimit || global >= globalLimit || total >= 4096 {
		return application.ErrLoginOTPSourceLimited
	}
	return nil
}
