package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

var _ application.BrowserV3SessionRepository = (*Repository)(nil)

func (r *Repository) CreateBrowserV3Session(ctx context.Context, scope application.BrowserCookieScope, request application.BrowserCookieRequest, target application.BrowserV3PasswordTarget, result application.BrowserV3Issue, issue func(user.Session) error) error {
	if request.Purpose != application.BrowserCookiePassword || target.UserID == uuid.Nil || target.SessionVersion <= 0 ||
		target.PasswordHash == "" || target.ClientDeviceID == "" || !validBrowserV3Issue(result, issue) {
		return application.ErrInvalidInput
	}
	return r.ConsumeBrowserCookie(ctx, scope, request, result.Proof, func(tx pgx.Tx) error {
		if err := lockBrowserV3Epoch(ctx, tx); err != nil {
			return err
		}
		var userID uuid.UUID
		err := tx.QueryRow(ctx, `SELECT id FROM users WHERE id=$1 AND session_version=$2
			AND password_hash=$3 AND kyc_status=$4 AND email_verified_at IS NOT NULL FOR UPDATE`,
			target.UserID, target.SessionVersion, target.PasswordHash, user.KYCActive).Scan(&userID)
		if err := browserV3SessionMatch(err); err != nil {
			return err
		}
		deviceID, err := ensureDevice(ctx, tx, userID, target.ClientDeviceID, target.DeviceName)
		if err != nil {
			return err
		}
		if err := createBrowserV3Head(ctx, tx, request.Browser, request.Generation, userID, deviceID, target.SessionVersion, result, issue); err != nil {
			return err
		}
		return browserV3ProofUnexpired(ctx, tx, result.ExpiresAt)
	})
}

func (r *Repository) RotateBrowserV3Session(ctx context.Context, scope application.BrowserCookieScope, request application.BrowserCookieRequest, result application.BrowserV3Issue, issue func(user.Session) error) error {
	if request.Purpose != application.BrowserCookieRotation || !validBrowserV3Issue(result, issue) {
		return application.ErrInvalidInput
	}
	return r.ConsumeBrowserCookie(ctx, scope, request, result.Proof, func(tx pgx.Tx) error {
		if err := lockBrowserV3Epoch(ctx, tx); err != nil {
			return err
		}
		currentHash := request.PriorProofHash[:]
		var userID uuid.UUID
		var version int64
		err := tx.QueryRow(ctx, `SELECT u.id,u.session_version FROM users u JOIN sessions s ON s.user_id=u.id
			WHERE s.refresh_token_hash=$1 AND u.kyc_status=$2 AND u.email_verified_at IS NOT NULL
			FOR UPDATE OF u`, currentHash, user.KYCActive).Scan(&userID, &version)
		if err := browserV3SessionMatch(err); err != nil {
			return err
		}
		var marker []byte
		err = tx.QueryRow(ctx, `SELECT otp_fence_id FROM browser_auth_heads WHERE browser_id=$1 AND generation=$2
			AND user_id=$3 AND current_refresh_hash=$4 AND protocol_epoch=$5 FOR UPDATE`,
			request.Browser, request.Generation, userID, currentHash, application.BrowserCookieScopeEpoch).Scan(&marker)
		if err := browserV3SessionMatch(err); err != nil {
			return err
		}
		var deviceID uuid.UUID
		var previousExpiry time.Time
		err = tx.QueryRow(ctx, `SELECT d.id,s.expires_at FROM sessions s JOIN devices d ON d.id=s.device_id AND d.user_id=s.user_id
			WHERE s.refresh_token_hash=$1 AND s.user_id=$2 AND s.user_session_version=$3
			AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND d.revoked_at IS NULL FOR UPDATE OF d,s`,
			currentHash, userID, version).Scan(&deviceID, &previousExpiry)
		if err := browserV3SessionMatch(err); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE sessions SET revoked_at=clock_timestamp(),last_used_at=clock_timestamp()
			WHERE refresh_token_hash=$1`, currentHash); err != nil {
			return err
		}
		session, err := insertBrowserV3Session(ctx, tx, userID, deviceID, version, result)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE browser_auth_heads SET current_refresh_hash=$2,updated_at=clock_timestamp()
			WHERE browser_id=$1`, request.Browser, result.Proof.Hash[:]); err != nil {
			return err
		}
		if err := issue(session); err != nil {
			return err
		}
		if err := lockOTPFenceForMutation(ctx, tx, marker); err != nil {
			return err
		}
		if err := r.markBoundedOTPAccess(ctx, tx); err != nil {
			return err
		}
		return browserV3ProofUnexpired(ctx, tx, minBrowserV3Expiry(previousExpiry, result.ExpiresAt))
	})
}

func createBrowserV3Head(ctx context.Context, tx pgx.Tx, browser, generation, userID, deviceID uuid.UUID, version int64, result application.BrowserV3Issue, issue func(user.Session) error) error {
	session, err := insertBrowserV3Session(ctx, tx, userID, deviceID, version, result)
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO browser_auth_heads
		(browser_id,generation,user_id,current_refresh_hash,protocol_epoch) VALUES ($1,$2,$3,$4,$5)
		ON CONFLICT (browser_id) DO NOTHING`, browser, generation, userID, result.Proof.Hash[:], application.BrowserCookieScopeEpoch)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return application.ErrBrowserCookieReservation
	}
	return issue(session)
}

func validBrowserV3Issue(result application.BrowserV3Issue, issue func(user.Session) error) bool {
	return issue != nil && result.Proof.Valid() && !result.ExpiresAt.IsZero() &&
		result.Proof == application.BrowserV3RefreshProof(result.Proof.Hash)
}

// Scope -> protocol -> user -> device/session/head. Read the primary epoch
// while holding a row lock until the ledger and session commit together.
func lockBrowserV3Epoch(ctx context.Context, tx pgx.Tx) error {
	var epoch int16
	err := tx.QueryRow(ctx, `SELECT epoch FROM browser_session_protocol WHERE singleton FOR SHARE`).Scan(&epoch)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && epoch != application.BrowserCookieScopeEpoch) {
		return application.ErrBrowserV3Inactive
	}
	return err
}

func insertBrowserV3Session(ctx context.Context, tx pgx.Tx, userID, deviceID uuid.UUID, version int64, result application.BrowserV3Issue) (user.Session, error) {
	var session user.Session
	err := tx.QueryRow(ctx, `INSERT INTO sessions(user_id,device_id,refresh_token_hash,user_session_version,expires_at)
		SELECT $1,$2,$3,$4,$5::timestamptz WHERE $5::timestamptz>clock_timestamp()
		RETURNING id,user_id,device_id,user_session_version`,
		userID, deviceID, result.Proof.Hash[:], version, result.ExpiresAt).Scan(&session.ID, &session.UserID, &session.DeviceID, &session.SessionVersion)
	return session, browserV3SessionMatch(err)
}

func browserV3SessionMatch(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrRefreshToken
	}
	return err
}

func browserV3ProofUnexpired(ctx context.Context, tx pgx.Tx, expiry time.Time) error {
	var live bool
	if err := tx.QueryRow(ctx, `SELECT $1::timestamptz>clock_timestamp()`, expiry).Scan(&live); err != nil {
		return err
	}
	if !live {
		return application.ErrRefreshToken
	}
	return nil
}

func minBrowserV3Expiry(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}
