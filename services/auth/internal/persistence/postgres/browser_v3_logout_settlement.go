package postgres

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

func (r *Repository) SettleBrowserV3Logout(ctx context.Context, scope application.BrowserCookieScope, cmd application.BrowserV3LogoutSettlement) (application.BrowserV3LogoutOutcome, error) {
	if !cmd.Valid() {
		return application.BrowserV3LogoutOutcome{}, application.ErrInvalidInput
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return application.BrowserV3LogoutOutcome{}, err
	}
	defer tx.Rollback(ctx)
	if err := lockBrowserV3Epoch(ctx, tx); err != nil {
		return application.BrowserV3LogoutOutcome{}, err
	}
	outcome, err := settleBrowserV3Logout(ctx, tx, scope, cmd)
	if err != nil {
		return application.BrowserV3LogoutOutcome{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return application.BrowserV3LogoutOutcome{}, err
	}
	return outcome, nil
}

func settleBrowserV3Logout(ctx context.Context, tx pgx.Tx, scope application.BrowserCookieScope, cmd application.BrowserV3LogoutSettlement) (application.BrowserV3LogoutOutcome, error) {
	var hash []byte
	var retired, deleting bool
	// The issuance reservation and the logout command have separate request IDs.
	// The cookie name is unique in the ledger and continues to identify its row after retirement.
	err := tx.QueryRow(ctx, `SELECT proof_hash,retired_at IS NOT NULL,deletion_key_hash IS NOT NULL
		FROM browser_cookie_reservations WHERE scope_id=$1 AND browser_id=$2 AND generation=$3
		AND cookie_name=$4 AND observed_at IS NOT NULL AND NOT expired`, scope.ID, cmd.Browser, cmd.Generation, cmd.CookieName).
		Scan(&hash, &retired, &deleting)
	if err := browserV3SessionMatch(err); err != nil {
		return application.BrowserV3LogoutOutcome{}, err
	}
	if len(hash) != 32 {
		return application.BrowserV3LogoutOutcome{}, application.ErrRefreshToken
	}
	proof := application.BrowserV3RefreshProof([32]byte(hash))
	if proof.Name != cmd.CookieName || (cmd.Proof != nil && *cmd.Proof != proof) {
		return application.BrowserV3LogoutOutcome{}, application.ErrRefreshToken
	}
	var version int64
	err = tx.QueryRow(ctx, `SELECT session_version FROM users WHERE id=$1 FOR UPDATE`, cmd.Subject).Scan(&version)
	if err := browserV3SessionMatch(err); err != nil {
		return application.BrowserV3LogoutOutcome{}, err
	}
	// Inspect the whole selected head under lock to distinguish a detached head
	// from a different proof occupying the same browser selector after rotation.
	var matchingHead, attached bool
	var fence []byte
	err = tx.QueryRow(ctx, `SELECT generation=$2 AND protocol_epoch=$3
		AND (current_refresh_hash IS NULL OR COALESCE(user_id=$4 AND current_refresh_hash=$5,false)),
		current_refresh_hash IS NOT NULL,otp_fence_id FROM browser_auth_heads WHERE browser_id=$1 FOR UPDATE`,
		cmd.Browser, cmd.Generation, application.BrowserCookieScopeEpoch, cmd.Subject, hash).Scan(&matchingHead, &attached, &fence)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return application.BrowserV3LogoutOutcome{}, err
	}
	if err == nil && !matchingHead {
		return application.BrowserV3LogoutOutcome{}, application.ErrRefreshToken
	}
	var id uuid.UUID
	var device *uuid.UUID
	var sessionVersion int64
	var ended bool
	err = tx.QueryRow(ctx, `SELECT id,device_id,user_session_version,(revoked_at IS NOT NULL OR expires_at<=clock_timestamp())
		FROM sessions WHERE user_id=$1 AND refresh_token_hash=$2 FOR UPDATE`, cmd.Subject, hash).
		Scan(&id, &device, &sessionVersion, &ended)
	if err := browserV3SessionMatch(err); err != nil {
		return application.BrowserV3LogoutOutcome{}, err
	}
	outcome := application.BrowserV3LogoutOutcome{State: application.BrowserV3SessionEnded, RetirementRequired: !retired}
	if ended && !attached {
		if cmd.Proof != nil {
			original := application.BrowserV3Logout{
				RequestID: cmd.RequestID, Subject: cmd.Subject, Browser: cmd.Browser, Generation: cmd.Generation, Proof: proof,
			}
			err := matchBrowserV3LogoutReceipt(ctx, tx, scope, original)
			if err == nil {
				outcome.State = application.BrowserV3AccountConfirmed
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return application.BrowserV3LogoutOutcome{}, err
			}
		}
		return outcome, nil
	}
	if deleting || (!ended && (!matchingHead || cmd.Proof == nil || sessionVersion > version)) {
		return application.BrowserV3LogoutOutcome{}, application.ErrRefreshToken
	}
	if !ended {
		// A version bump or an OTP fence can invalidate access before revoking
		// the stored session. OTP reclamation can also detach the matching head.
		// Its proof still permits revoking the exact session in either case.
		if fence != nil {
			var locked bool
			err := tx.QueryRow(ctx, `SELECT true FROM login_otp_fence_records WHERE challenge_id=$1 FOR SHARE`, fence).Scan(&locked)
			if err := browserV3SessionMatch(err); err != nil {
				return application.BrowserV3LogoutOutcome{}, err
			}
		}
		tag, err := tx.Exec(ctx, `UPDATE sessions SET revoked_at=clock_timestamp()
			WHERE id=$1 AND expires_at>clock_timestamp()`, id)
		if err != nil {
			return application.BrowserV3LogoutOutcome{}, err
		}
		if tag.RowsAffected() != 1 {
			return application.BrowserV3LogoutOutcome{}, application.ErrRefreshToken
		}
	}
	if attached {
		// Detaching the exact locked head also allows an expired proof to be retired.
		tag, err := tx.Exec(ctx, `UPDATE browser_auth_heads SET user_id=NULL,current_refresh_hash=NULL,updated_at=clock_timestamp()
			WHERE browser_id=$1 AND generation=$2 AND protocol_epoch=$3 AND user_id=$4 AND current_refresh_hash=$5`,
			cmd.Browser, cmd.Generation, application.BrowserCookieScopeEpoch, cmd.Subject, hash)
		if err != nil {
			return application.BrowserV3LogoutOutcome{}, err
		}
		if tag.RowsAffected() != 1 {
			return application.BrowserV3LogoutOutcome{}, application.ErrRefreshToken
		}
	}
	if device != nil {
		if _, err := tx.Exec(ctx, `DELETE FROM push_subscriptions p WHERE p.user_id=$1 AND p.device_id=$2
			AND NOT EXISTS (SELECT 1 FROM browser_auth_heads h JOIN sessions s ON s.user_id=h.user_id
				AND s.refresh_token_hash=h.current_refresh_hash
				WHERE h.user_id=p.user_id AND s.device_id=p.device_id AND h.protocol_epoch=$3
				AND s.user_session_version=$4 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
				AND (h.otp_fence_id IS NULL OR EXISTS (SELECT 1 FROM login_otp_fence_records f
					WHERE f.challenge_id=h.otp_fence_id AND f.fenced_at IS NULL)))`,
			cmd.Subject, *device, application.BrowserCookieScopeEpoch, version); err != nil {
			return application.BrowserV3LogoutOutcome{}, err
		}
	}
	return outcome, nil
}
