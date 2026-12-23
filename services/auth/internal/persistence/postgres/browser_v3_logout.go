package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

func (r *Repository) LogoutBrowserV3Account(ctx context.Context, scope application.BrowserCookieScope, cmd application.BrowserV3Logout) error {
	if !cmd.Valid() {
		return application.ErrInvalidInput
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := lockBrowserV3Epoch(ctx, tx); err != nil {
		return err
	}
	if err := scopeOwnsLogoutProof(ctx, tx, scope, cmd); err != nil {
		return err
	}
	var version int64
	err = tx.QueryRow(ctx, `SELECT session_version FROM users WHERE id=$1 FOR UPDATE`, cmd.Subject).Scan(&version)
	if err := browserV3SessionMatch(err); err != nil {
		return err
	}
	var fence []byte
	var proofExpiry time.Time
	err = tx.QueryRow(ctx, `SELECT h.otp_fence_id,s.expires_at FROM browser_auth_heads h
		JOIN sessions s ON s.user_id=h.user_id AND s.refresh_token_hash=h.current_refresh_hash
		WHERE h.browser_id=$1 AND h.generation=$2 AND h.protocol_epoch=$3 AND h.user_id=$4
		AND h.current_refresh_hash=$5 AND s.revoked_at IS NULL AND s.user_session_version=$6
		AND s.expires_at>clock_timestamp() FOR UPDATE OF h,s`,
		cmd.Browser, cmd.Generation, application.BrowserCookieScopeEpoch, cmd.Subject, cmd.Proof.Hash[:], version).Scan(&fence, &proofExpiry)
	if err := browserV3SessionMatch(err); err != nil {
		return err
	}
	if err := lockOTPFenceForMutation(ctx, tx, fence); err != nil {
		return err
	}
	// Scope locks are never taken for sibling scopes. The account row is the
	// serialization boundary for all its epoch-3 writers and revocations.
	for _, query := range []string{
		`UPDATE users SET session_version=session_version+1,updated_at=clock_timestamp() WHERE id=$1`,
		`UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL`,
		`UPDATE browser_auth_heads SET user_id=NULL,current_refresh_hash=NULL,updated_at=clock_timestamp() WHERE user_id=$1`,
		`DELETE FROM push_subscriptions WHERE user_id=$1`,
	} {
		if _, err := tx.Exec(ctx, query, cmd.Subject); err != nil {
			return err
		}
	}
	var receiptExpiry time.Time
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp()+interval '24 hours'`).Scan(&receiptExpiry); err != nil {
		return err
	}
	digest := cmd.ReceiptDigest(scope)
	if err := insertLogoutReceipt(ctx, tx, digest[:], cmd.Browser, cmd.Generation, cmd.Subject, receiptExpiry, cmd.Proof.Hash[:]); err != nil {
		return err
	}
	if err := browserV3ProofUnexpired(ctx, tx, proofExpiry); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (r *Repository) ConfirmBrowserV3AccountLogout(ctx context.Context, scope application.BrowserCookieScope, cmd application.BrowserV3Logout) error {
	if !cmd.Valid() {
		return application.ErrInvalidInput
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := lockBrowserV3Epoch(ctx, tx); err != nil {
		return err
	}
	if err := scopeOwnsLogoutProof(ctx, tx, scope, cmd); err != nil {
		return err
	}
	if err := browserV3SessionMatch(matchBrowserV3LogoutReceipt(ctx, tx, scope, cmd)); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func matchBrowserV3LogoutReceipt(ctx context.Context, tx pgx.Tx, scope application.BrowserCookieScope, cmd application.BrowserV3Logout) error {
	digest := cmd.ReceiptDigest(scope)
	var completed bool
	return tx.QueryRow(ctx, `SELECT true FROM browser_logout_receipts WHERE receipt_hash=$1
		AND browser_id=$2 AND generation=$3 AND user_id=$4 AND refresh_hash=$5 AND expires_at>clock_timestamp()`,
		digest[:], cmd.Browser, cmd.Generation, cmd.Subject, cmd.Proof.Hash[:]).Scan(&completed)
}

func scopeOwnsLogoutProof(ctx context.Context, tx pgx.Tx, scope application.BrowserCookieScope, cmd application.BrowserV3Logout) error {
	var id uuid.UUID
	err := tx.QueryRow(ctx, `SELECT request_id FROM browser_cookie_reservations
		WHERE scope_id=$1 AND browser_id=$2 AND generation=$3 AND cookie_name=$4 AND proof_hash=$5
		AND NOT expired AND retired_at IS NULL AND deletion_key_hash IS NULL`,
		scope.ID, cmd.Browser, cmd.Generation, cmd.Proof.Name, cmd.Proof.Hash[:]).Scan(&id)
	return browserV3SessionMatch(err)
}
