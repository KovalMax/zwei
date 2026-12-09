package postgres

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"math"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

func (r *Repository) FenceBrowserV3OTP(ctx context.Context, scope application.BrowserCookieScope, challenge, proof, source [32]byte) error {
	if challenge == [32]byte{} || proof == [32]byte{} || source == [32]byte{} {
		return application.ErrInvalidInput
	}
	tx, err := r.beginBrowserV3OTPRecovery(ctx, scope)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var stored []byte
	err = tx.QueryRow(ctx, `SELECT proof_hash FROM login_otp_fence_records WHERE challenge_id=$1`, challenge[:]).Scan(&stored)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if subtle.ConstantTimeCompare(stored, proof[:]) != 1 {
		return denyBrowserV3OTPRecovery(ctx, tx, source)
	}
	return fenceLoginOTP(ctx, tx, challenge[:], proof[:], source[:])
}

func (r *Repository) RestartBrowserV3OTP(ctx context.Context, scope application.BrowserCookieScope, challenge, proof, source [32]byte) (int, error) {
	if challenge == [32]byte{} || proof == [32]byte{} || source == [32]byte{} {
		return 0, application.ErrInvalidInput
	}
	tx, err := r.beginBrowserV3OTPRecovery(ctx, scope)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	if err := lockLoginOTPIdentity(ctx, tx, challenge[:]); err != nil {
		return 0, err
	}
	var stored []byte
	var expires, retention time.Time
	var restarted *time.Time
	err = tx.QueryRow(ctx, `SELECT proof_hash,expires_at,GREATEST(created_at+interval '1 hour',expires_at),restart_blocked_until
		FROM login_otp_fence_records WHERE challenge_id=$1 FOR UPDATE`, challenge[:]).Scan(&stored, &expires, &retention, &restarted)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}
	if subtle.ConstantTimeCompare(stored, proof[:]) != 1 {
		// In contrast to v2, absence of the marker is never a successful
		// proof-bound confirmation, even for an old timestamped identifier.
		return 0, denyBrowserV3OTPRecovery(ctx, tx, source)
	}
	var now time.Time
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return 0, err
	}
	if !retention.After(now) {
		return 0, denyBrowserV3OTPRecovery(ctx, tx, source)
	}
	if expires.After(now) || restarted != nil {
		if err := admitLoginOTPRecovery(ctx, tx, otpRecoveryReplay, source[:]); err != nil {
			return 0, err
		}
		if err := tx.Commit(ctx); err != nil {
			return 0, err
		}
		if expires.After(now) {
			return min(660, max(1, int(math.Ceil(expires.Sub(now).Seconds())))), application.ErrLoginOTPNotExpired
		}
		return 0, nil
	}
	if _, err := tx.Exec(ctx, `UPDATE login_otp_fence_records SET restart_blocked_until=clock_timestamp()
		WHERE challenge_id=$1`, challenge[:]); err != nil {
		return 0, err
	}
	return 0, tx.Commit(ctx)
}

func denyBrowserV3OTPRecovery(ctx context.Context, tx pgx.Tx, source [32]byte) error {
	if err := admitLoginOTPRecovery(ctx, tx, otpRecoveryInvalid, source[:]); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	return application.ErrLoginOTPInvalid
}

func (r *Repository) beginBrowserV3OTPRecovery(ctx context.Context, scope application.BrowserCookieScope) (pgx.Tx, error) {
	if !validBrowserCookieScopeBinding(scope.Authority, scope.Epoch) || scope.Secret == [32]byte{} {
		return nil, application.ErrBrowserCookieScope
	}
	tx, err := r.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return nil, err
	}
	if err := lockBrowserV3Epoch(ctx, tx); err != nil {
		tx.Rollback(ctx)
		return nil, err
	}
	hash := sha256.Sum256(scope.Secret[:])
	var ok bool
	// Deliberately do not lock the scope row: a fence must be able to win
	// while a verifier holds that row awaiting session writes. A concurrent
	// discard cannot remove a scope whose request may issue or has issued.
	err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM browser_cookie_scopes
		WHERE scope_id=$1 AND secret_hash=$2 AND authority=$3 AND epoch=$4 AND confirmed_at IS NOT NULL)`,
		scope.ID, hash[:], scope.Authority, scope.Epoch).Scan(&ok)
	if err != nil || !ok {
		tx.Rollback(ctx)
		if err != nil {
			return nil, err
		}
		return nil, application.ErrBrowserCookieScope
	}
	return tx, nil
}
