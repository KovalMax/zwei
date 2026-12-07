package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"math"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

// RestartLoginOTP is a non-session-mutating barrier. A 204-equivalent result
// means a later redemption cannot commit, not that any existing head was
// revoked. Every reserve/redeem/fence/restart takes the same challenge lock.
func (r *Repository) RestartLoginOTP(ctx context.Context, challenge, source []byte) (int, error) {
	if len(challenge) != 32 || len(source) != 32 {
		return 0, application.ErrInvalidInput
	}
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	if err = lockLoginOTPIdentity(ctx, tx, challenge); err != nil {
		return 0, err
	}
	deadline := time.Unix(int64(binary.BigEndian.Uint32(challenge[:4])), 0).UTC()
	var now time.Time
	var expires time.Time
	var restarted *time.Time
	err = tx.QueryRow(ctx, `SELECT expires_at,restart_blocked_until FROM login_otp_fence_records WHERE challenge_id=$1 FOR UPDATE`, challenge).Scan(&expires, &restarted)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}
	missing := errors.Is(err, pgx.ErrNoRows)
	guardHash := sha256.Sum256(challenge)
	var guardedExpiry time.Time
	err = tx.QueryRow(ctx, `SELECT actual_expires_at FROM login_otp_legacy_id_guards WHERE challenge_hash=$1`, guardHash[:]).Scan(&guardedExpiry)
	guarded := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}
	// Row-lock waits can cross expiry; only the database time observed after
	// the wait determines whether restart is safe.
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return 0, err
	}
	if (!missing && expires.After(now)) || (missing && guarded && guardedExpiry.After(now)) {
		actualExpiry := expires
		if missing {
			actualExpiry = guardedExpiry
		}
		seconds := int(math.Ceil(actualExpiry.Sub(now).Seconds()))
		if seconds < 1 {
			seconds = 1
		}
		if seconds > 660 {
			seconds = 660
		}
		// A non-authenticating active-challenge probe cannot consume the lane
		// reserved by the marker's eventual first expiry barrier.
		if err = admitLoginOTPRecovery(ctx, tx, otpRecoveryReplay, source); err != nil {
			return 0, err
		}
		if err = tx.Commit(ctx); err != nil {
			return 0, err
		}
		return seconds, application.ErrLoginOTPNotExpired
	}
	if !missing {
		// A real issued marker is its own bounded non-session-mutating barrier.
		// Other decoy markers cannot consume this marker's first restart.
		if restarted != nil {
			// Restart intentionally has no proof. A caller knowing a challenge ID
			// must not be able to consume a marker-owned recovery reservation.
			// Idempotent repeats use only the shared bounded replay lane.
			if err = admitLoginOTPRecovery(ctx, tx, otpRecoveryReplay, source); err != nil {
				return 0, err
			}
			return 0, tx.Commit(ctx)
		}
		if guarded {
			deadline = now
		}
		if _, err = tx.Exec(ctx, `UPDATE login_otp_fence_records SET restart_blocked_until=GREATEST($2::timestamptz,clock_timestamp()) WHERE challenge_id=$1`, challenge, deadline); err != nil {
			return 0, err
		}
		return 0, tx.Commit(ctx)
	}
	if guarded {
		// The immutable cutover guard prevents reissuance even after the marker
		// has been reclaimed. Confirmation remains an unauthenticated replay.
		if err = admitLoginOTPRecovery(ctx, tx, otpRecoveryRestart, source); err != nil {
			return 0, err
		}
		return 0, tx.Commit(ctx)
	}
	// Unknown IDs use an isolated bounded lane and barrier store. They cannot
	// exhaust recovery capacity for a known issued challenge.
	// Legacy known markers use opaque identifiers, so only unknown IDs may be
	// rejected based on the timestamp prefix used by newer issuers.
	if deadline.After(now.Add(11 * time.Minute)) {
		return 0, application.ErrInvalidInput
	}
	if err = admitLoginOTPRecovery(ctx, tx, otpRecoveryRestart, source); err != nil {
		return 0, err
	}
	if deadline.After(now) {
		// Serializing the bounded barrier store prevents a flood of absent IDs
		// from allocating unbounded persistent rows across replicas.
		if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1::integer,$2::integer)`, 1515149647, 98); err != nil {
			return 0, err
		}
		if _, err = tx.Exec(ctx, `DELETE FROM login_otp_restart_barriers WHERE challenge_id IN (SELECT challenge_id FROM login_otp_restart_barriers WHERE expires_at<=clock_timestamp() ORDER BY expires_at LIMIT 256 FOR UPDATE SKIP LOCKED)`); err != nil {
			return 0, err
		}
		var already bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM login_otp_restart_barriers WHERE challenge_id=$1)`, challenge).Scan(&already); err != nil {
			return 0, err
		}
		if already {
			return 0, tx.Commit(ctx)
		}
		var count int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM login_otp_restart_barriers`).Scan(&count); err != nil {
			return 0, err
		}
		if count >= 2048 {
			return 0, application.ErrLoginOTPUnavailable
		}
		if _, err = tx.Exec(ctx, `INSERT INTO login_otp_restart_barriers(challenge_id,expires_at) VALUES($1,$2) ON CONFLICT(challenge_id) DO NOTHING`, challenge, deadline); err != nil {
			return 0, err
		}
	}
	return 0, tx.Commit(ctx)
}
