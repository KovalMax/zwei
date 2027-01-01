package postgres

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

const BrowserCookieScopeEpoch = application.BrowserCookieScopeEpoch

var _ application.BrowserCookieLedger = (*Repository)(nil)

type BrowserCookieProof = application.BrowserCookieProof
type BrowserCookieStatus = application.BrowserCookieStatus
type BrowserCookieDeletion = application.BrowserCookieDeletion
type BrowserCookieSnapshot = application.BrowserCookieSnapshot

func NewBrowserCookieSnapshot(names []string) (BrowserCookieSnapshot, error) {
	return application.NewBrowserCookieSnapshot(names)
}

const (
	BrowserCookieBootstrapProvisional   = application.BrowserCookieBootstrapProvisional
	BrowserCookieBootstrapProofRequired = application.BrowserCookieBootstrapProofRequired
	BrowserCookieBootstrapExpired       = application.BrowserCookieBootstrapExpired
)

type BrowserCookieBootstrap = application.BrowserCookieBootstrap

// BootstrapBrowserCookieScope keeps the existing ledger port fail-closed:
// only a provisional bootstrap returns a value suitable for Set-Cookie.
func (r *Repository) BootstrapBrowserCookieScope(ctx context.Context, key [32]byte, bootstrap uuid.UUID, authority string, epoch int16) (BrowserCookieScope, error) {
	result, err := r.BootstrapBrowserCookieScopeWithDisposition(ctx, key, bootstrap, authority, epoch)
	if err != nil {
		return BrowserCookieScope{}, err
	}
	if result.Disposition != BrowserCookieBootstrapProvisional {
		return BrowserCookieScope{}, ErrBrowserCookieScope
	}
	return result.Scope, nil
}

// BootstrapBrowserCookieScopeWithDisposition provisionally creates one scope for a
// cryptographically random v4 bootstrap UUID. That UUID cannot mint a scope
// for a second authority. Only Provisional allows a scope Set-Cookie response;
// this binds a durable bootstrap attempt, not a physical browser.
// Use a stable, dedicated server key on every replica. On key mismatch an
// existing bootstrap fails closed rather than allocating another scope.
func (r *Repository) BootstrapBrowserCookieScopeWithDisposition(ctx context.Context, key [32]byte, bootstrap uuid.UUID, authority string, epoch int16) (BrowserCookieBootstrap, error) {
	if key == [32]byte{} || bootstrap.Version() != 4 || bootstrap.Variant() != uuid.RFC4122 ||
		!validBrowserCookieScopeBinding(authority, epoch) {
		return BrowserCookieBootstrap{}, application.ErrInvalidInput
	}
	binding := []byte("zwei/browser-cookie-scope/v3\x00" + authority + "\x00")
	binding = append(binding, bootstrap[:]...)
	scope := BrowserCookieScope{ID: application.BrowserCookieBootstrapSelector(bootstrap), Authority: authority, Epoch: epoch}
	mac := hmac.New(sha256.New, key[:])
	mac.Write(binding)
	copy(scope.Secret[:], mac.Sum(nil))
	hash := sha256.Sum256(scope.Secret[:])

	tx, err := r.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return BrowserCookieBootstrap{}, err
	}
	defer tx.Rollback(ctx)
	var configured bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM browser_cookie_admission WHERE singleton=true)`).Scan(&configured); err != nil {
		return BrowserCookieBootstrap{}, err
	}
	if !configured {
		return BrowserCookieBootstrap{}, ErrBrowserCookieAdmissionUnavailable
	}
	var admissionLocked bool
	err = tx.QueryRow(ctx, `SELECT singleton FROM browser_cookie_admission WHERE singleton=true FOR UPDATE`).Scan(&admissionLocked)
	if err != nil {
		return BrowserCookieBootstrap{}, err
	}
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM browser_cookie_scopes WHERE scope_id=$1)`, scope.ID).Scan(&exists); err != nil {
		return BrowserCookieBootstrap{}, err
	}
	if !exists {
		var count, limit int
		err = tx.QueryRow(ctx, `SELECT provisional_count,provisional_limit FROM browser_cookie_admission
			WHERE singleton=true`).Scan(&count, &limit)
		if err != nil {
			return BrowserCookieBootstrap{}, err
		}
		if count >= limit {
			return BrowserCookieBootstrap{}, application.ErrBrowserCookieLedgerCapacity
		}
	}
	inserted, err := tx.Exec(ctx, `INSERT INTO browser_cookie_scopes(scope_id,secret_hash,authority,epoch,bootstrap_deadline)
		VALUES ($1,$2,$3,$4,clock_timestamp()+interval '10 minutes') ON CONFLICT (scope_id) DO NOTHING`,
		scope.ID, hash[:], authority, epoch)
	if err != nil {
		return BrowserCookieBootstrap{}, err
	}
	if inserted.RowsAffected() == 1 {
		if _, err := tx.Exec(ctx, `UPDATE browser_cookie_admission SET provisional_count=provisional_count+1 WHERE singleton=true`); err != nil {
			return BrowserCookieBootstrap{}, err
		}
	}
	var authenticated, confirmed, abandoned bool
	var deadline time.Time
	err = tx.QueryRow(ctx, `SELECT COALESCE(secret_hash=$2,false), confirmed_at IS NOT NULL, abandoned_at IS NOT NULL, bootstrap_deadline
		FROM browser_cookie_scopes WHERE scope_id=$1 AND authority=$3 AND epoch=$4 FOR UPDATE`,
		scope.ID, hash[:], authority, epoch).Scan(&authenticated, &confirmed, &abandoned, &deadline)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !abandoned && !authenticated) {
		return BrowserCookieBootstrap{}, ErrBrowserCookieScope
	}
	if err != nil {
		return BrowserCookieBootstrap{}, err
	}
	if confirmed {
		return BrowserCookieBootstrap{Disposition: BrowserCookieBootstrapProofRequired}, tx.Commit(ctx)
	}
	var expired bool
	if err := tx.QueryRow(ctx, `SELECT $1::timestamptz<=clock_timestamp()`, deadline).Scan(&expired); err != nil {
		return BrowserCookieBootstrap{}, err
	}
	if abandoned || expired {
		return BrowserCookieBootstrap{Disposition: BrowserCookieBootstrapExpired}, tx.Commit(ctx)
	}
	if err := tx.Commit(ctx); err != nil {
		return BrowserCookieBootstrap{}, err
	}
	return BrowserCookieBootstrap{Disposition: BrowserCookieBootstrapProvisional, Scope: scope, Deadline: deadline}, nil
}

func validBrowserCookieScopeBinding(authority string, epoch int16) bool {
	if epoch != BrowserCookieScopeEpoch || authority == "" || len(authority) > 253 {
		return false
	}
	// The transport must supply the exact configured HTTPS authority, never
	// an untrusted forwarded host or an authority decoded from the cookie.
	return strings.IndexFunc(authority, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.ContainsRune(".-:[]", c))
	}) == -1
}

// ConfirmBrowserCookieScope accepts the scope only after a separate request
// echoes the issued scope cookie. Existing confirmation is idempotent.
func (r *Repository) ConfirmBrowserCookieScope(ctx context.Context, scope BrowserCookieScope) error {
	tx, err := r.beginBrowserCookieAdmissionScope(ctx, scope, false)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var already bool
	if err := tx.QueryRow(ctx, `SELECT confirmed_at IS NOT NULL FROM browser_cookie_scopes WHERE scope_id=$1`, scope.ID).Scan(&already); err != nil {
		return err
	}
	if !already {
		var count, limit int
		if err := tx.QueryRow(ctx, `SELECT confirmed_count,confirmed_limit
			FROM browser_cookie_admission WHERE singleton=true`).Scan(&count, &limit); err != nil {
			return err
		}
		if count >= limit {
			return application.ErrBrowserCookieLedgerCapacity
		}
	}
	result, err := tx.Exec(ctx, `UPDATE browser_cookie_scopes SET confirmed_at=COALESCE(confirmed_at,clock_timestamp())
		WHERE scope_id=$1 AND (confirmed_at IS NOT NULL OR bootstrap_deadline>clock_timestamp())`, scope.ID)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return ErrBrowserCookieScope
	}
	if !already {
		result, err := tx.Exec(ctx, `UPDATE browser_cookie_admission
			SET provisional_count=provisional_count-1,confirmed_count=confirmed_count+1
			WHERE singleton=true AND provisional_count>0`)
		if err != nil {
			return err
		}
		if result.RowsAffected() != 1 {
			return errors.New("browser cookie admission counters inconsistent")
		}
	}
	return tx.Commit(ctx)
}

// ExpireUnconfirmedBrowserCookieScopes scrubs at most 128 expired provisional
// credentials, retaining each durable bootstrap ID as a permanent tombstone.
// Confirmed scopes are never expired by a time-based job.
func (r *Repository) ExpireUnconfirmedBrowserCookieScopes(ctx context.Context) (int64, error) {
	result, err := r.db.Exec(ctx, `WITH batch AS (
		SELECT scope_id FROM browser_cookie_scopes
		WHERE confirmed_at IS NULL AND abandoned_at IS NULL AND bootstrap_deadline<=statement_timestamp()
		ORDER BY bootstrap_deadline, scope_id LIMIT 128 FOR UPDATE SKIP LOCKED
	) UPDATE browser_cookie_scopes s SET abandoned_at=clock_timestamp(),secret_hash=NULL
	FROM batch WHERE s.scope_id=batch.scope_id`)
	return result.RowsAffected(), err
}

// ObserveBrowserCookie records the first request echo for the exact issued
// pair. A repeated echo is harmless and reports false. Observation alone
// never refunds a debit and does not check or authorize session access.
func (r *Repository) ObserveBrowserCookie(ctx context.Context, scope BrowserCookieScope, proof BrowserCookieProof) (bool, error) {
	if !proof.Valid() {
		return false, application.ErrInvalidInput
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	result, err := tx.Exec(ctx, `UPDATE browser_cookie_reservations SET observed_at=clock_timestamp()
		WHERE scope_id=$1 AND proof_hash=$2 AND cookie_name=$3 AND observed_at IS NULL AND retired_at IS NULL`,
		scope.ID, proof.Hash[:], proof.Name)
	if err != nil {
		return false, err
	}
	return result.RowsAffected() == 1, tx.Commit(ctx)
}

// BrowserCookieScopeStatus returns only aggregate occupancy. An expired
// deletion handoff stays charged; a lost response is not proof of absence.
func (r *Repository) BrowserCookieScopeStatus(ctx context.Context, scope BrowserCookieScope) (BrowserCookieStatus, error) {
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return BrowserCookieStatus{}, err
	}
	defer tx.Rollback(ctx)
	var status BrowserCookieStatus
	err = tx.QueryRow(ctx, `SELECT
		count(*) FILTER (WHERE proof_hash IS NULL AND deadline>clock_timestamp()),
		count(*) FILTER (WHERE proof_hash IS NOT NULL AND observed_at IS NULL),
		count(*) FILTER (WHERE observed_at IS NOT NULL AND deletion_key_hash IS NULL),
		count(*) FILTER (WHERE deletion_key_hash IS NOT NULL)
		FROM browser_cookie_reservations
		WHERE scope_id=$1 AND NOT expired AND retired_at IS NULL`, scope.ID).
		Scan(&status.Pending, &status.Unseen, &status.Observed, &status.Deleting)
	if err != nil {
		return BrowserCookieStatus{}, err
	}
	return status, tx.Commit(ctx)
}

// Any current head reference protects a proof, even if its session is
// missing or stale. All v3 writers must take the same scope lock before
// changing the primary session/head; retired proof hashes cannot be reused.
const browserCookieUnreferenced = `
	AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.refresh_token_hash=c.proof_hash
		AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())
	AND NOT EXISTS (SELECT 1 FROM browser_auth_heads h WHERE h.current_refresh_hash=c.proof_hash)`

// PrepareBrowserCookieDeletion authorizes clearing only the exact cookie
// present in this request, after an earlier observation. After success the
// transport sends the exact-name deletion and hands off Key in that response.
// A retry recovers the original receipt from the authenticated scope
// capability and a private database nonce; the raw receipt is never stored.
func (r *Repository) PrepareBrowserCookieDeletion(ctx context.Context, scope BrowserCookieScope, proof BrowserCookieProof) (BrowserCookieDeletion, error) {
	if !proof.Valid() {
		return BrowserCookieDeletion{}, application.ErrInvalidInput
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return BrowserCookieDeletion{}, err
	}
	defer tx.Rollback(ctx)
	return prepareDeletionAndCommit(ctx, tx, scope, proof)
}

// PrepareMissingBrowserCookieDeletion is the last resort for a full confirmed
// scope. Absence alone never proves revocation, and preparation never refunds.
func (r *Repository) PrepareMissingBrowserCookieDeletion(ctx context.Context, scope BrowserCookieScope, snapshot BrowserCookieSnapshot, receipts []string) (BrowserCookieDeletion, error) {
	if !snapshot.Valid() {
		return BrowserCookieDeletion{}, ErrBrowserCookieReservation
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return BrowserCookieDeletion{}, err
	}
	defer tx.Rollback(ctx)
	// Count only charges that would survive reservation-time compaction.
	// A committed successor remains evidence even if it has itself retired.
	rows, err := tx.Query(ctx, `SELECT c.cookie_name,c.proof_hash FROM browser_cookie_reservations c
		WHERE c.scope_id=$1 AND NOT c.expired AND c.retired_at IS NULL AND c.observed_at IS NOT NULL
		AND (SELECT count(*) FROM browser_cookie_reservations d
			WHERE d.scope_id=$1 AND NOT d.expired AND d.retired_at IS NULL
			AND (d.proof_hash IS NOT NULL OR d.deadline>statement_timestamp())) >= $2
		AND (c.deletion_deadline IS NULL OR c.deletion_deadline<=statement_timestamp())
		AND (EXISTS (SELECT 1 FROM sessions s WHERE s.refresh_token_hash=c.proof_hash AND s.revoked_at IS NOT NULL)
			OR EXISTS (SELECT 1 FROM browser_cookie_reservations successor
				WHERE successor.prior_proof_hash=c.proof_hash AND NOT successor.expired
				AND successor.scope_id=c.scope_id AND successor.browser_id=c.browser_id
				AND successor.generation=c.generation AND successor.purpose='rotation' AND successor.proof_hash IS NOT NULL))
		AND NOT EXISTS (SELECT 1 FROM browser_cookie_reservations rotation WHERE rotation.prior_proof_hash=c.proof_hash
			AND NOT rotation.expired AND rotation.proof_hash IS NULL AND rotation.deadline>statement_timestamp())`+
		browserCookieUnreferenced+` ORDER BY c.observed_at,c.request_id LIMIT $3`,
		scope.ID, browserCookieCapacity-browserCookieRotationReserve, browserCookieCapacity)
	if err != nil {
		return BrowserCookieDeletion{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		var hash []byte
		if err := rows.Scan(&name, &hash); err != nil {
			return BrowserCookieDeletion{}, err
		}
		if len(hash) != 32 {
			continue
		}
		proof := application.BrowserV3RefreshProof([32]byte(hash))
		if !proof.Valid() || proof.Name != name || snapshot.Contains(name) || slices.Contains(receipts, name) {
			continue
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return BrowserCookieDeletion{}, err
		}
		return prepareDeletionAndCommit(ctx, tx, scope, proof)
	}
	if err := rows.Err(); err != nil {
		return BrowserCookieDeletion{}, err
	}
	return BrowserCookieDeletion{}, ErrBrowserCookieReservation
}

func prepareDeletionAndCommit(ctx context.Context, tx pgx.Tx, scope BrowserCookieScope, proof BrowserCookieProof) (BrowserCookieDeletion, error) {
	plan := BrowserCookieDeletion{Name: proof.Name}
	var nonce []byte
	err := tx.QueryRow(ctx, `SELECT deletion_nonce FROM browser_cookie_reservations
		WHERE scope_id=$1 AND proof_hash=$2 AND cookie_name=$3 AND observed_at IS NOT NULL AND retired_at IS NULL`,
		scope.ID, proof.Hash[:], proof.Name).Scan(&nonce)
	if errors.Is(err, pgx.ErrNoRows) {
		return BrowserCookieDeletion{}, ErrBrowserCookieReservation
	}
	if err != nil {
		return BrowserCookieDeletion{}, err
	}
	if nonce == nil {
		nonce = make([]byte, 32)
		if _, err := rand.Read(nonce); err != nil {
			return BrowserCookieDeletion{}, err
		}
	}
	mac := hmac.New(sha256.New, scope.Secret[:])
	mac.Write([]byte("zwei/browser-cookie-deletion/v3\x00"))
	mac.Write(proof.Hash[:])
	mac.Write(nonce)
	copy(plan.Key[:], mac.Sum(nil))
	keyHash := sha256.Sum256(plan.Key[:])
	err = tx.QueryRow(ctx, `UPDATE browser_cookie_reservations c
		SET deletion_key_hash=$4,deletion_nonce=$5,deletion_deadline=clock_timestamp()+interval '5 minutes'
		WHERE c.scope_id=$1 AND c.proof_hash=$2 AND c.cookie_name=$3 AND c.observed_at IS NOT NULL AND c.retired_at IS NULL
		AND (c.deletion_deadline IS NULL OR c.deletion_deadline<=clock_timestamp())
		AND (c.deletion_key_hash IS NULL OR c.deletion_key_hash=$4)
		AND NOT EXISTS (SELECT 1 FROM browser_cookie_reservations rotation WHERE rotation.prior_proof_hash=c.proof_hash
			AND NOT rotation.expired AND rotation.proof_hash IS NULL AND rotation.deadline>clock_timestamp())`+
		browserCookieUnreferenced+` RETURNING deletion_deadline`,
		scope.ID, proof.Hash[:], proof.Name, keyHash[:], nonce).Scan(&plan.Deadline)
	if errors.Is(err, pgx.ErrNoRows) {
		return BrowserCookieDeletion{}, ErrBrowserCookieReservation
	}
	if err != nil {
		return BrowserCookieDeletion{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return BrowserCookieDeletion{}, err
	}
	return plan, nil
}

// ConfirmBrowserCookieDeletion refunds only a prior exact deletion whose
// handoff key was echoed on a later request with the target name absent.
// Repeating the same verified acknowledgment is idempotent and still rechecks
// primary references. The send window does not expire acknowledgments.
func (r *Repository) ConfirmBrowserCookieDeletion(ctx context.Context, scope BrowserCookieScope, name string, key [32]byte, snapshot BrowserCookieSnapshot) error {
	if !application.ValidBrowserProofName(name) || key == [32]byte{} || !snapshot.Valid() {
		return application.ErrInvalidInput
	}
	if snapshot.Contains(name) {
		return ErrBrowserCookieReservation
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	hash := sha256.Sum256(key[:])
	result, err := tx.Exec(ctx, `UPDATE browser_cookie_reservations c
		SET deletion_nonce=NULL,deletion_deadline=NULL,retired_at=COALESCE(retired_at,clock_timestamp())
		WHERE c.scope_id=$1 AND c.cookie_name=$2 AND c.deletion_key_hash=$3
		AND c.observed_at IS NOT NULL`+
		browserCookieUnreferenced, scope.ID, name, hash[:])
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return ErrBrowserCookieReservation
	}
	return tx.Commit(ctx)
}
