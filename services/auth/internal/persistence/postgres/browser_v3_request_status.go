package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

func (r *Repository) BrowserV3RequestStatus(ctx context.Context, scope application.BrowserCookieScope, request application.BrowserCookieRequest) (application.BrowserV3WriteStatus, error) {
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return application.BrowserV3WriteStatus{}, err
	}
	defer tx.Rollback(ctx)
	if err := lockBrowserV3Epoch(ctx, tx); err != nil {
		return application.BrowserV3WriteStatus{}, err
	}
	var status application.BrowserV3WriteStatus
	var proofHash []byte
	var name string
	err = tx.QueryRow(ctx, `SELECT CASE
		WHEN proof_hash IS NOT NULL AND deletion_key_hash IS NULL THEN 'committed'
		WHEN proof_hash IS NULL AND deadline>clock_timestamp() THEN 'pending'
		ELSE 'unavailable' END, proof_hash, COALESCE(cookie_name, '')
		FROM browser_cookie_reservations
		WHERE scope_id=$1 AND request_id=$2 AND purpose=$3 AND browser_id=$4 AND generation=$5
		AND NOT expired AND retired_at IS NULL`, scope.ID, request.ID, request.Purpose, request.Browser, request.Generation).
		Scan(&status.State, &proofHash, &name)
	if errors.Is(err, pgx.ErrNoRows) {
		status.State = application.BrowserV3WriteUnavailable
	} else if err != nil {
		return application.BrowserV3WriteStatus{}, err
	}
	if status.State == application.BrowserV3WriteCommitted {
		if len(proofHash) != len(status.Proof.Hash) {
			return application.BrowserV3WriteStatus{}, application.ErrBrowserCookieReservation
		}
		copy(status.Proof.Hash[:], proofHash)
		status.Proof.Name = name
	}
	return status, tx.Commit(ctx)
}
