package postgres

import (
	"context"
	"crypto/subtle"
	"errors"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/jackc/pgx/v5"
)

// FenceLoginOTP updates only the authoritative proof-bound record. Access,
// refresh and periodic WebSocket validation reject the tagged generation.
// It never waits on or mutates a user, browser head, session or account.
func (r *Repository) FenceLoginOTP(ctx context.Context, challenge, proof, source []byte) error {
	if len(challenge) != 32 || len(proof) != 32 || len(source) != 32 {
		return application.ErrInvalidInput
	}
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	return fenceLoginOTP(ctx, tx, challenge, proof, source)
}

// fenceLoginOTP finishes the transaction on successful or budgeted outcomes.
// The caller owns rollback if work cannot be committed.
func fenceLoginOTP(ctx context.Context, tx pgx.Tx, challenge, proof, source []byte) error {
	// An already-fenced proof is routed to its own bounded lane before taking
	// the challenge or marker write lock. Recheck after admission: reclamation
	// can remove a marker while this request waits for the lane.
	var knownProof []byte
	var knownFenced, knownCurrent bool
	err := tx.QueryRow(ctx, `SELECT proof_hash,fenced_at IS NOT NULL,GREATEST(created_at+interval '1 hour',expires_at)>clock_timestamp() FROM login_otp_fence_records WHERE challenge_id=$1`, challenge).Scan(&knownProof, &knownFenced, &knownCurrent)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if err == nil && knownFenced && knownCurrent && subtle.ConstantTimeCompare(knownProof, proof) == 1 {
		// One marker-owned replay slot per minute guarantees a lost successful
		// response can be confirmed even when the shared replay lane is full.
		reserved, err := tx.Exec(ctx, `UPDATE login_otp_fence_records SET fence_replay_reserved_at=clock_timestamp() WHERE challenge_id=$1 AND proof_hash=$2 AND fenced_at IS NOT NULL AND GREATEST(created_at+interval '1 hour',expires_at)>clock_timestamp() AND (fence_replay_reserved_at IS NULL OR fence_replay_reserved_at<=clock_timestamp()-interval '1 minute')`, challenge, proof)
		if err != nil {
			return err
		}
		if reserved.RowsAffected() == 1 {
			return tx.Commit(ctx)
		}
		if err = admitLoginOTPRecovery(ctx, tx, otpRecoveryReplay, source); err != nil {
			return err
		}
		var currentProof []byte
		var stillFenced, stillCurrent bool
		err = tx.QueryRow(ctx, `SELECT proof_hash,fenced_at IS NOT NULL,GREATEST(created_at+interval '1 hour',expires_at)>clock_timestamp() FROM login_otp_fence_records WHERE challenge_id=$1`, challenge).Scan(&currentProof, &stillFenced, &stillCurrent)
		if errors.Is(err, pgx.ErrNoRows) {
			return application.ErrLoginOTPUnavailable
		}
		if err != nil {
			return err
		}
		if !stillFenced || !stillCurrent || subtle.ConstantTimeCompare(currentProof, proof) != 1 {
			return application.ErrLoginOTPUnavailable
		}
		return tx.Commit(ctx)
	}
	if err = lockLoginOTPIdentity(ctx, tx, challenge); err != nil {
		return err
	}
	var stored []byte
	var created, expires time.Time
	var fenced *time.Time
	err = tx.QueryRow(ctx, `SELECT proof_hash,created_at,expires_at,fenced_at FROM login_otp_fence_records WHERE challenge_id=$1 FOR UPDATE`, challenge).Scan(&stored, &created, &expires, &fenced)
	if errors.Is(err, pgx.ErrNoRows) {
		if err = admitLoginOTPRecovery(ctx, tx, otpRecoveryInvalid, source); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		return application.ErrLoginOTPUnavailable
	}
	if err != nil {
		return err
	}
	var now time.Time
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return err
	}
	if !created.Add(time.Hour).After(now) && !expires.After(now) {
		if err = admitLoginOTPRecovery(ctx, tx, otpRecoveryInvalid, source); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		return application.ErrLoginOTPUnavailable
	}
	if subtle.ConstantTimeCompare(stored, proof) != 1 {
		if err = admitLoginOTPRecovery(ctx, tx, otpRecoveryInvalid, source); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		return application.ErrLoginOTPInvalid
	}
	// The marker may have been fenced after the initial unlocked read.
	if fenced != nil {
		reserved, err := tx.Exec(ctx, `UPDATE login_otp_fence_records SET fence_replay_reserved_at=clock_timestamp() WHERE challenge_id=$1 AND GREATEST(created_at+interval '1 hour',expires_at)>clock_timestamp() AND (fence_replay_reserved_at IS NULL OR fence_replay_reserved_at<=clock_timestamp()-interval '1 minute')`, challenge)
		if err != nil {
			return err
		}
		if reserved.RowsAffected() == 1 {
			return tx.Commit(ctx)
		}
		if err = admitLoginOTPRecovery(ctx, tx, otpRecoveryReplay, source); err != nil {
			return err
		}
		var current bool
		if err = tx.QueryRow(ctx, `SELECT GREATEST(created_at+interval '1 hour',expires_at)>clock_timestamp() FROM login_otp_fence_records WHERE challenge_id=$1`, challenge).Scan(&current); err != nil {
			return err
		}
		if !current {
			return application.ErrLoginOTPUnavailable
		}
		return tx.Commit(ctx)
	}
	// Each issued marker can transition only once. This capability-bound
	// operation needs no exhaustible shared quota: decoy fences must not
	// prevent a different proof-holder from completing first-time recovery.
	result, err := tx.Exec(ctx, `UPDATE login_otp_fence_records SET fenced_at=COALESCE(fenced_at,clock_timestamp()) WHERE challenge_id=$1 AND GREATEST(created_at+interval '1 hour',expires_at)>clock_timestamp()`, challenge)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return application.ErrLoginOTPUnavailable
	}
	return tx.Commit(ctx)
}
