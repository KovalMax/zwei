package postgres

import (
	"bytes"
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

func (r *Repository) RedeemBrowserV3OTP(ctx context.Context, scope application.BrowserCookieScope, request application.BrowserCookieRequest, p application.RedeemLoginOTPParams, result application.BrowserV3Issue, issue func(user.Session) error) error {
	if request.Validate() != nil || request.Purpose != application.BrowserCookieOTP ||
		!validLoginOTPRedeem(p, issue) || !validBrowserV3Issue(result, issue) ||
		p.Browser != request.Browser || p.Generation != request.Generation ||
		!bytes.Equal(p.RefreshHash, result.Proof.Hash[:]) || !p.RefreshExpiresAt.Equal(result.ExpiresAt) {
		return application.ErrInvalidInput
	}
	if err := r.precheckBrowserV3OTP(ctx, scope, request); err != nil {
		return err
	}
	// Budget admission and wrong-code attempts must not roll back. Their
	// transactions are finished before claiming the cookie ledger row.
	target, err := r.prepareLoginOTPRedeem(ctx, p)
	if err != nil {
		return err
	}
	return r.ConsumeBrowserCookie(ctx, scope, request, result.Proof, func(tx pgx.Tx) error {
		if err := lockBrowserV3Epoch(ctx, tx); err != nil {
			return err
		}
		return r.redeemLoginOTPLocked(ctx, tx, p, target, func(device uuid.UUID, version int64) error {
			return createBrowserV3Head(ctx, tx, p.Browser, p.Generation, target, device, version, result, issue)
		})
	})
}

func (r *Repository) precheckBrowserV3OTP(ctx context.Context, scope application.BrowserCookieScope, request application.BrowserCookieRequest) error {
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := lockBrowserV3Epoch(ctx, tx); err != nil {
		return err
	}
	var id uuid.UUID
	err = tx.QueryRow(ctx, `SELECT request_id FROM browser_cookie_reservations
		WHERE scope_id=$1 AND request_id=$2 AND purpose=$3 AND browser_id=$4 AND generation=$5
		AND NOT expired AND proof_hash IS NULL AND deadline>clock_timestamp()`,
		scope.ID, request.ID, request.Purpose, request.Browser, request.Generation).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrBrowserCookieReservation
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}
