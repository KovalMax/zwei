package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

var (
	ErrBrowserCookieScope                = application.ErrBrowserCookieScope
	ErrBrowserCookieCapacity             = application.ErrBrowserCookieCapacity
	ErrBrowserCookieLedgerCapacity       = application.ErrBrowserCookieLedgerCapacity
	ErrBrowserCookieReservation          = application.ErrBrowserCookieReservation
	ErrBrowserCookieRequestUsed          = application.ErrBrowserCookieRequestUsed
	ErrBrowserCookieAdmissionUnavailable = errors.New("browser cookie admission unavailable")
)

const (
	browserCookieCapacity        = 16
	browserCookieRotationReserve = 1
	browserCookieReservationTTL  = time.Minute
)

const (
	BrowserCookiePassword   = application.BrowserCookiePassword
	BrowserCookieInvitation = application.BrowserCookieInvitation
	BrowserCookieSetup      = application.BrowserCookieSetup
	BrowserCookieRotation   = application.BrowserCookieRotation
)

type BrowserCookieScope = application.BrowserCookieScope
type BrowserCookieRequest = application.BrowserCookieRequest

func browserCookiePriorProof(request BrowserCookieRequest) []byte {
	if request.Purpose == BrowserCookieRotation {
		return request.PriorProofHash[:]
	}
	return nil
}

// Use READ COMMITTED so statements following a lock wait see the prior
// holder's committed debits. All reservation changes take this lock first;
// future callers must take it before their user/session/head locks.
func (r *Repository) beginBrowserCookieScope(ctx context.Context, scope BrowserCookieScope) (pgx.Tx, error) {
	return r.lockBrowserCookieScope(ctx, scope, true)
}

// Admission-backed operations always acquire the global admission row before
// the scope row, matching bootstrap's order and serializing all replica writes.
func (r *Repository) beginBrowserCookieAdmissionScope(ctx context.Context, scope BrowserCookieScope, confirmedOnly bool) (pgx.Tx, error) {
	if scope.ID == uuid.Nil || scope.Secret == [32]byte{} || !validBrowserCookieScopeBinding(scope.Authority, scope.Epoch) {
		return nil, ErrBrowserCookieScope
	}
	tx, err := r.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return nil, err
	}
	var locked bool
	if err := tx.QueryRow(ctx, `SELECT singleton FROM browser_cookie_admission WHERE singleton=true FOR UPDATE`).Scan(&locked); err != nil {
		tx.Rollback(ctx)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrBrowserCookieAdmissionUnavailable
		}
		return nil, err
	}
	if err := lockBrowserCookieScopeTx(ctx, tx, scope, confirmedOnly); err != nil {
		tx.Rollback(ctx)
		return nil, err
	}
	return tx, nil
}

func (r *Repository) lockBrowserCookieScope(ctx context.Context, scope BrowserCookieScope, confirmedOnly bool) (pgx.Tx, error) {
	if scope.ID == uuid.Nil || scope.Secret == [32]byte{} || !validBrowserCookieScopeBinding(scope.Authority, scope.Epoch) {
		return nil, ErrBrowserCookieScope
	}
	tx, err := r.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return nil, err
	}
	err = lockBrowserCookieScopeTx(ctx, tx, scope, confirmedOnly)
	if err == nil {
		return tx, nil
	}
	tx.Rollback(ctx)
	return nil, err
}

func lockBrowserCookieScopeTx(ctx context.Context, tx pgx.Tx, scope BrowserCookieScope, confirmedOnly bool) error {
	hash := sha256.Sum256(scope.Secret[:])
	var locked uuid.UUID
	err := tx.QueryRow(ctx, `SELECT scope_id FROM browser_cookie_scopes
		WHERE scope_id=$1 AND secret_hash=$2 AND authority=$3 AND epoch=$4
		AND (NOT $5::boolean OR confirmed_at IS NOT NULL)
		FOR UPDATE`, scope.ID, hash[:], scope.Authority, scope.Epoch, confirmedOnly).Scan(&locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrBrowserCookieScope
	}
	return err
}

// ReserveBrowserCookie reserves one potential Set-Cookie debit. Only rotation
// of a committed proof for this exact scope and selector can use the final slot.
// Callers must not emit a cookie from a reservation alone.
func (r *Repository) ReserveBrowserCookie(ctx context.Context, scope BrowserCookieScope, request BrowserCookieRequest) (time.Time, error) {
	if err := request.Validate(); err != nil {
		return time.Time{}, err
	}
	tx, err := r.beginBrowserCookieAdmissionScope(ctx, scope, true)
	if err != nil {
		return time.Time{}, err
	}
	defer tx.Rollback(ctx)
	var duplicate bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM browser_cookie_reservations
		WHERE scope_id=$1 AND request_id=$2)
		OR EXISTS (SELECT 1 FROM browser_cookie_expired_requests
			WHERE scope_id=$1 AND request_id=$2)`, scope.ID, request.ID).Scan(&duplicate)
	if err != nil {
		return time.Time{}, err
	}
	if duplicate {
		return time.Time{}, ErrBrowserCookieRequestUsed
	}
	var total, totalLimit int
	if err := tx.QueryRow(ctx, `SELECT reservation_count,reservation_limit FROM browser_cookie_admission WHERE singleton=true`).
		Scan(&total, &totalLimit); err != nil {
		return time.Time{}, err
	}
	if total >= totalLimit {
		return time.Time{}, ErrBrowserCookieLedgerCapacity
	}
	expired, err := tx.Exec(ctx, `WITH expired AS (
		DELETE FROM browser_cookie_reservations
		WHERE scope_id=$1 AND NOT expired AND retired_at IS NULL AND proof_hash IS NULL AND deadline<=clock_timestamp()
		RETURNING scope_id, request_id
	) INSERT INTO browser_cookie_expired_requests (scope_id, request_id)
	SELECT scope_id, request_id FROM expired`, scope.ID)
	if err != nil {
		return time.Time{}, err
	}
	limit := browserCookieCapacity - browserCookieRotationReserve
	if request.Purpose == BrowserCookieRotation {
		limit = browserCookieCapacity
		var owned bool
		err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM browser_cookie_reservations
			WHERE scope_id=$1 AND browser_id=$2 AND generation=$3 AND proof_hash=$4 AND retired_at IS NULL
			AND deletion_key_hash IS NULL)
			AND NOT EXISTS (SELECT 1 FROM browser_cookie_reservations
			WHERE prior_proof_hash=$4 AND NOT expired)`, scope.ID, request.Browser, request.Generation, browserCookiePriorProof(request)).Scan(&owned)
		if err != nil {
			return time.Time{}, err
		}
		if !owned {
			return time.Time{}, ErrBrowserCookieReservation
		}
	}
	var debits int
	err = tx.QueryRow(ctx, `SELECT count(*) FROM browser_cookie_reservations
		WHERE scope_id=$1 AND NOT expired AND retired_at IS NULL`, scope.ID).Scan(&debits)
	if err != nil {
		return time.Time{}, err
	}
	if debits >= limit {
		if request.Evidence != nil {
			return time.Time{}, capacityReport(ctx, tx, scope, request.Evidence, int(expired.RowsAffected()))
		}
		return time.Time{}, ErrBrowserCookieCapacity
	}
	var deadline time.Time
	err = tx.QueryRow(ctx, `INSERT INTO browser_cookie_reservations
		(scope_id, request_id, purpose, browser_id, generation, deadline, prior_proof_hash)
		VALUES ($1,$2,$3,$4,$5,clock_timestamp()+make_interval(secs => $6),$7) RETURNING deadline`,
		scope.ID, request.ID, request.Purpose, request.Browser, request.Generation, browserCookieReservationTTL.Seconds(), browserCookiePriorProof(request)).Scan(&deadline)
	if err != nil {
		return time.Time{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE browser_cookie_admission SET reservation_count=reservation_count+1 WHERE singleton=true`); err != nil {
		return time.Time{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return time.Time{}, err
	}
	return deadline, nil
}

// Inspect only active debits while holding the existing scope lock. On denial
// the transaction rolls back, including the tentative unissued expirations.
// A diagnostic failure must not change the reservation outcome.
func capacityReport(ctx context.Context, tx pgx.Tx, scope BrowserCookieScope, evidence *application.BrowserCookieEvidence, expired int) error {
	rows, err := tx.Query(ctx, `SELECT CASE
		WHEN c.proof_hash IS NULL THEN 'pending'
		WHEN c.deletion_key_hash IS NOT NULL THEN 'deleting'
		WHEN EXISTS (SELECT 1 FROM browser_cookie_reservations rotation
			WHERE rotation.prior_proof_hash=c.proof_hash AND NOT rotation.expired
			AND rotation.proof_hash IS NULL AND rotation.deadline>statement_timestamp()) THEN 'rotating'
		WHEN NOT (true `+browserCookieUnreferenced+`) THEN 'protected'
		WHEN c.observed_at IS NULL THEN 'unseen'
		ELSE 'observed' END, COALESCE(c.cookie_name,''), c.proof_hash
		FROM browser_cookie_reservations c
		WHERE c.scope_id=$1 AND NOT c.expired AND c.retired_at IS NULL`, scope.ID)
	if err != nil {
		return ErrBrowserCookieCapacity
	}
	defer rows.Close()
	report := &application.BrowserCookieCapacityReport{ExpiredUnissued: expired}
	for rows.Next() {
		var kind, name string
		var hash []byte
		if err := rows.Scan(&kind, &name, &hash); err != nil {
			return ErrBrowserCookieCapacity
		}
		switch kind {
		case "pending":
			report.Pending++
		case "deleting":
			report.Deleting++
		case "rotating":
			report.Rotating++
		case "protected":
			report.Protected++
		case "unseen":
			report.Unseen++
		case "observed":
			if len(hash) != 32 {
				return ErrBrowserCookieCapacity
			}
			if evidence.Contains(BrowserCookieProof{Name: name, Hash: [32]byte(hash)}) {
				report.Present++
			} else {
				report.Missing++
			}
		}
	}
	if rows.Err() != nil {
		return ErrBrowserCookieCapacity
	}
	return report
}

// VoidBrowserCookieReservation fences the exact unconsumed request under the
// same scope lock as issuance. The normal compaction path keeps its replay ID.
func (r *Repository) VoidBrowserCookieReservation(ctx context.Context, scope BrowserCookieScope, request BrowserCookieRequest) error {
	if request.Validate() != nil || request.Purpose != BrowserCookieRotation {
		return application.ErrInvalidInput
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// An absolute expiry keeps the request terminal across clock changes.
	tag, err := tx.Exec(ctx, `UPDATE browser_cookie_reservations SET deadline='-infinity'
		WHERE scope_id=$1 AND request_id=$2 AND purpose=$3 AND browser_id=$4 AND generation=$5
		AND prior_proof_hash IS NOT DISTINCT FROM $6::bytea AND NOT expired AND proof_hash IS NULL`,
		scope.ID, request.ID, request.Purpose, request.Browser, request.Generation, browserCookiePriorProof(request))
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		// The row could have been consumed after the rejection rolled back.
		return ErrBrowserCookieReservation
	}
	return tx.Commit(ctx)
}

// ConsumeBrowserCookie records the new proof hash and runs its issuance
// mutation in the same transaction. mutate must use this transaction for all
// persistent changes and must neither finish it nor emit any credentials.
// The caller may send Set-Cookie only after success, and must never retry a
// committed request by emitting another cookie. Losing the response does not
// release its debit.
func (r *Repository) ConsumeBrowserCookie(ctx context.Context, scope BrowserCookieScope, request BrowserCookieRequest, proof BrowserCookieProof, mutate func(pgx.Tx) error) error {
	if err := request.Validate(); err != nil {
		return err
	}
	if mutate == nil || !proof.Valid() || proof.Hash == request.PriorProofHash {
		return application.ErrInvalidInput
	}
	tx, err := r.beginBrowserCookieScope(ctx, scope)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	var deadline time.Time
	// Claim before invoking the mutation. The unique constraint also covers
	// proofs allocated by other scopes, including competing transactions.
	err = tx.QueryRow(ctx, `UPDATE browser_cookie_reservations SET proof_hash=$7,cookie_name=$8
		WHERE scope_id=$1 AND request_id=$2 AND purpose=$3 AND browser_id=$4 AND generation=$5
		AND prior_proof_hash IS NOT DISTINCT FROM $6::bytea
		AND NOT expired AND proof_hash IS NULL AND deadline>clock_timestamp() RETURNING deadline`,
		scope.ID, request.ID, request.Purpose, request.Browser, request.Generation, browserCookiePriorProof(request), proof.Hash[:], proof.Name).Scan(&deadline)
	var conflict *pgconn.PgError
	if errors.Is(err, pgx.ErrNoRows) || (errors.As(err, &conflict) && conflict.Code == "23505" &&
		(conflict.ConstraintName == "browser_cookie_proof_once" || conflict.ConstraintName == "browser_cookie_name_once")) {
		return ErrBrowserCookieReservation
	}
	if err != nil {
		return err
	}
	var timely bool
	if err := tx.QueryRow(ctx, `SELECT $1::timestamptz>clock_timestamp()`, deadline).Scan(&timely); err != nil {
		return err
	}
	if !timely {
		return ErrBrowserCookieReservation
	}
	if err := mutate(tx); err != nil {
		return err
	}
	if err := tx.QueryRow(ctx, `SELECT $1::timestamptz>clock_timestamp()`, deadline).Scan(&timely); err != nil {
		return err
	}
	if !timely {
		return ErrBrowserCookieReservation
	}
	return tx.Commit(ctx)
}
