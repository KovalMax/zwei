package postgres

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

// AbandonDormantBrowserV3Scope permanently rejects an explicitly discarded
// scope, not its reservations. Never discard a scope that may have issued a
// proof, even if a credential has since expired or left the requesting jar.
func (r *Repository) AbandonDormantBrowserV3Scope(ctx context.Context, keep, drop application.BrowserCookieScope) error {
	if keep.ID == uuid.Nil || drop.ID == uuid.Nil || keep.ID == drop.ID ||
		keep.Secret == [32]byte{} || drop.Secret == [32]byte{} ||
		keep.Authority != drop.Authority || keep.Epoch != drop.Epoch ||
		!validBrowserCookieScopeBinding(keep.Authority, keep.Epoch) {
		return application.ErrBrowserCookieScope
	}
	tx, err := r.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `SELECT scope_id,secret_hash,confirmed_at IS NOT NULL,abandoned_at IS NOT NULL
		FROM browser_cookie_scopes WHERE scope_id=ANY($1::uuid[]) AND authority=$2 AND epoch=$3
		ORDER BY scope_id FOR UPDATE`, []uuid.UUID{keep.ID, drop.ID}, keep.Authority, keep.Epoch)
	if err != nil {
		return err
	}
	var kept, dropped, abandoned bool
	keepHash, dropHash := sha256.Sum256(keep.Secret[:]), sha256.Sum256(drop.Secret[:])
	for rows.Next() {
		var id uuid.UUID
		var hash []byte
		var confirmed, discarded bool
		if err := rows.Scan(&id, &hash, &confirmed, &discarded); err != nil {
			rows.Close()
			return err
		}
		switch id {
		case keep.ID:
			kept = confirmed && !discarded && subtle.ConstantTimeCompare(hash, keepHash[:]) == 1
		case drop.ID:
			abandoned = discarded
			dropped = confirmed && !discarded && subtle.ConstantTimeCompare(hash, dropHash[:]) == 1
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if !kept || (!dropped && !abandoned) {
		return application.ErrBrowserCookieScope
	}
	if err := lockBrowserV3Epoch(ctx, tx); err != nil {
		return err
	}
	if abandoned {
		return tx.Commit(ctx)
	}
	tag, err := tx.Exec(ctx, `UPDATE browser_cookie_scopes s
		SET confirmed_at=NULL,secret_hash=NULL,abandoned_at=clock_timestamp()
		WHERE s.scope_id=$1 AND NOT EXISTS (SELECT 1 FROM browser_cookie_reservations r WHERE r.scope_id=s.scope_id
			AND (r.proof_hash IS NOT NULL OR (NOT r.expired AND r.deadline>clock_timestamp())))`, drop.ID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return application.ErrBrowserCookieReservation
	}
	return tx.Commit(ctx)
}
