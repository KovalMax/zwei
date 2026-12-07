package postgres

import (
	"context"
	"crypto/rand"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

// RecoverExpiredBrowserV3Proof retires the exact known-expired credential.
// Observation proves its only issuance response was applied before this
// request. Unseen proofs never qualify, regardless of expiry or absence.
func (r *Repository) RecoverExpiredBrowserV3Proof(ctx context.Context, scope application.BrowserCookieScope, name string, snapshot application.BrowserCookieSnapshot) error {
	if !application.ValidBrowserProofName(name) || !snapshot.Valid() || snapshot.Contains(name) {
		return application.ErrBrowserCookieReservation
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := lockBrowserV3Epoch(ctx, tx); err != nil {
		return err
	}
	var hash [32]byte
	var rawHash []byte
	var browser, generation, account uuid.UUID
	err = tx.QueryRow(ctx, `SELECT c.proof_hash,c.browser_id,c.generation,s.user_id
		FROM browser_cookie_reservations c JOIN sessions s ON s.refresh_token_hash=c.proof_hash
		WHERE c.scope_id=$1 AND c.cookie_name=$2 AND c.observed_at IS NOT NULL
		AND c.retired_at IS NULL AND c.deletion_key_hash IS NULL AND s.expires_at<=clock_timestamp()`,
		scope.ID, name).Scan(&rawHash, &browser, &generation, &account)
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrBrowserCookieReservation
	}
	if err != nil {
		return err
	}
	if len(rawHash) != len(hash) {
		return application.ErrBrowserCookieReservation
	}
	copy(hash[:], rawHash)
	if application.BrowserV3RefreshProof(hash).Name != name {
		return application.ErrBrowserCookieReservation
	}
	var locked uuid.UUID
	err = tx.QueryRow(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, account).Scan(&locked)
	if err := browserV3SessionMatch(err); err != nil {
		return err
	}
	// Match the exact expired head only. Never detach a head that rotated or
	// belongs to a different proof, browser generation, or account.
	if _, err := tx.Exec(ctx, `UPDATE browser_auth_heads SET user_id=NULL,current_refresh_hash=NULL,updated_at=clock_timestamp()
		WHERE browser_id=$1 AND generation=$2 AND user_id=$3 AND current_refresh_hash=$4 AND protocol_epoch=$5
		AND EXISTS (SELECT 1 FROM sessions WHERE user_id=$3 AND refresh_token_hash=$4 AND expires_at<=clock_timestamp())`,
		browser, generation, account, hash[:], application.BrowserCookieScopeEpoch); err != nil {
		return err
	}
	// Record a terminal commitment, not a deletion receipt. There is no
	// browser handoff for a cookie already expired and absent.
	var tombstone [32]byte
	if _, err := rand.Read(tombstone[:]); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `UPDATE browser_cookie_reservations c
		SET retired_at=clock_timestamp(),deletion_key_hash=$3
		WHERE c.scope_id=$1 AND c.cookie_name=$2 AND c.retired_at IS NULL
		AND EXISTS (SELECT 1 FROM sessions s WHERE s.refresh_token_hash=c.proof_hash AND s.expires_at<=clock_timestamp())
		AND NOT EXISTS (SELECT 1 FROM browser_cookie_reservations rotation WHERE rotation.prior_proof_hash=c.proof_hash
			AND NOT rotation.expired AND rotation.proof_hash IS NULL AND rotation.deadline>clock_timestamp())`+
		browserCookieUnreferenced, scope.ID, name, tombstone[:])
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return application.ErrBrowserCookieReservation
	}
	return tx.Commit(ctx)
}
