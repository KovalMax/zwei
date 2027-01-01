package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestMissingProofRequiresDurableEvidenceAndReceipt(t *testing.T) {
	ctx, repo, replica := browserCookieScopeTestDB(t)
	scope := newCookieScopeForTest(t, ctx, repo)
	req := newCookieRequestForTest()
	proof := application.BrowserV3RefreshProof(sha256.Sum256(req.ID[:]))
	mustReserveCookieForTest(t, ctx, repo, scope, req)
	if err := repo.ConsumeBrowserCookie(ctx, scope, req, proof, noCookieMutation); err != nil {
		t.Fatal(err)
	}
	absent, _ := NewBrowserCookieSnapshot(nil)
	present, _ := NewBrowserCookieSnapshot([]string{proof.Name})
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := repo.db.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	blocked := func(snapshot BrowserCookieSnapshot, receipts ...string) {
		t.Helper()
		if _, err := replica.PrepareMissingBrowserCookieDeletion(ctx, scope, snapshot, receipts); !errors.Is(err, ErrBrowserCookieReservation) {
			t.Fatalf("unexpected missing-proof eligibility: %v", err)
		}
	}
	for range browserCookieCapacity - browserCookieRotationReserve - 2 {
		mustReserveCookieForTest(t, ctx, repo, scope, newCookieRequestForTest())
	}
	last := newCookieRequestForTest()
	mustReserveCookieForTest(t, ctx, repo, scope, last)
	exec(`INSERT INTO sessions VALUES ($1,now()+interval '1 hour',now())`, proof.Hash[:])
	blocked(absent) // Never observed.
	if ok, err := repo.ObserveBrowserCookie(ctx, scope, proof); err != nil || !ok {
		t.Fatal("observation failed", err)
	}
	blocked(BrowserCookieSnapshot{})
	blocked(present)
	blocked(absent, proof.Name)
	exec(`UPDATE browser_cookie_reservations SET deadline=now()-interval '1 second' WHERE request_id=$1`, last.ID)
	blocked(absent) // The next reservation can compact this debit instead.
	mustReserveCookieForTest(t, ctx, repo, scope, newCookieRequestForTest())
	exec(`INSERT INTO browser_auth_heads VALUES ($1)`, proof.Hash[:])
	blocked(absent)
	exec(`DELETE FROM browser_auth_heads WHERE current_refresh_hash=$1`, proof.Hash[:])
	exec(`UPDATE sessions SET revoked_at=NULL, expires_at=now()-interval '1 hour' WHERE refresh_token_hash=$1`, proof.Hash[:])
	blocked(absent) // Expiry alone is not revocation.
	exec(`DELETE FROM sessions WHERE refresh_token_hash=$1`, proof.Hash[:])
	blocked(absent)
	rotation := req
	rotation.ID, rotation.Purpose, rotation.PriorProofHash = uuid.New(), BrowserCookieRotation, proof.Hash
	mustReserveCookieForTest(t, ctx, repo, scope, rotation)
	exec(`INSERT INTO sessions VALUES ($1,now()+interval '1 hour',now())`, proof.Hash[:])
	blocked(absent) // Outstanding rotation still owns the predecessor.
	successor := application.BrowserV3RefreshProof(sha256.Sum256(rotation.ID[:]))
	if err := repo.ConsumeBrowserCookie(ctx, scope, rotation, successor, noCookieMutation); err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE sessions SET revoked_at=NULL WHERE refresh_token_hash=$1`, proof.Hash[:])
	blocked(absent) // A live reference trumps a committed successor.
	exec(`DELETE FROM sessions WHERE refresh_token_hash=$1`, proof.Hash[:])
	exec(`UPDATE browser_cookie_reservations SET cookie_name='invalid' WHERE proof_hash=$1`, proof.Hash[:])
	blocked(absent)
	exec(`UPDATE browser_cookie_reservations SET cookie_name=$2 WHERE proof_hash=$1`, proof.Hash[:], proof.Name)
	// Competing replicas can prepare only one handoff for this predecessor.
	type result struct {
		plan BrowserCookieDeletion
		err  error
	}
	results := make(chan result, 2)
	for _, worker := range []*Repository{repo, replica} {
		go func() {
			plan, err := worker.PrepareMissingBrowserCookieDeletion(ctx, scope, absent, nil)
			results <- result{plan, err}
		}()
	}
	first, second := <-results, <-results
	if first.err != nil {
		first, second = second, first
	}
	if first.err != nil || first.plan.Name != proof.Name || !errors.Is(second.err, ErrBrowserCookieReservation) {
		t.Fatalf("competing preparations: %v, %v", first.err, second.err)
	}
	assertCookieReservationCount(t, ctx, repo.db, scope, browserCookieCapacity)
	exec(`UPDATE browser_cookie_reservations SET deletion_deadline=now()-interval '1 second' WHERE proof_hash=$1`, proof.Hash[:])
	retry, err := replica.PrepareMissingBrowserCookieDeletion(ctx, scope, absent, nil)
	if err != nil || retry.Key != first.plan.Key {
		t.Fatal("lost response invalidated the original receipt", err)
	}
	if err := repo.ConfirmBrowserCookieDeletion(ctx, scope, proof.Name, retry.Key, present); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatal("receipt with proof present accepted", err)
	}
	for _, worker := range []*Repository{repo, replica} {
		if err := worker.ConfirmBrowserCookieDeletion(ctx, scope, proof.Name, first.plan.Key, absent); err != nil {
			t.Fatal(err)
		}
	}
	assertCookieReservationCount(t, ctx, repo.db, scope, browserCookieCapacity-1)
}

func TestBrowserCookieCapacityEvidence(t *testing.T) {
	ctx, repo, replica := browserCookieScopeTestDB(t)
	scope := newCookieScopeForTest(t, ctx, repo)
	var presented BrowserCookieProof
	var rotation BrowserCookieRequest
	for i := 0; i < 15; i++ {
		req := newCookieRequestForTest()
		mustReserveCookieForTest(t, ctx, repo, scope, req)
		if i == 6 {
			continue
		}
		proof := cookieProofForTest(req.ID)
		if err := repo.ConsumeBrowserCookie(ctx, scope, req, proof, noCookieMutation); err != nil {
			t.Fatal(err)
		}
		if i == 5 {
			continue
		}
		if ok, err := repo.ObserveBrowserCookie(ctx, scope, proof); err != nil || !ok {
			t.Fatal("observation failed", err)
		}
		switch i {
		case 0:
			presented = proof
			rotation = req
			rotation.ID, rotation.Purpose, rotation.PriorProofHash = uuid.New(), BrowserCookieRotation, proof.Hash
		case 2:
			if _, err := repo.db.Exec(ctx, `INSERT INTO browser_auth_heads VALUES ($1)`, proof.Hash[:]); err != nil {
				t.Fatal(err)
			}
		case 3:
			if _, err := repo.db.Exec(ctx, `INSERT INTO sessions VALUES ($1,now()+interval '1 hour',NULL)`, proof.Hash[:]); err != nil {
				t.Fatal(err)
			}
		case 4:
			if _, err := repo.PrepareBrowserCookieDeletion(ctx, scope, proof); err != nil {
				t.Fatal(err)
			}
		}
	}
	req := newCookieRequestForTest()
	req.Evidence = application.NewBrowserCookieEvidence([]BrowserCookieProof{presented})
	_, err := replica.ReserveBrowserCookie(ctx, scope, req)
	var counts *application.BrowserCookieCapacityReport
	if !errors.Is(err, ErrBrowserCookieCapacity) || !errors.As(err, &counts) {
		t.Fatal("missing capacity breakdown")
	}
	want := application.BrowserCookieCapacityReport{Pending: 1, Unseen: 1, Protected: 2, Present: 1, Missing: 9, Deleting: 1}
	if *counts != want {
		t.Fatalf("unexpected capacity counts: %+v", *counts)
	}
	mustReserveCookieForTest(t, ctx, repo, scope, rotation)
	want.Present, want.Rotating, want.Pending = 0, 1, 2
	_, err = replica.ReserveBrowserCookie(ctx, scope, req)
	if !errors.As(err, &counts) || *counts != want {
		t.Fatal("outstanding rotation must protect its source")
	}
	if _, err := repo.db.Exec(ctx, `UPDATE browser_cookie_reservations SET deadline=now()-interval '1 second'
		WHERE scope_id=$1 AND request_id=$2`, scope.ID, rotation.ID); err != nil {
		t.Fatal(err)
	}
	want.Present, want.Rotating, want.Pending, want.ExpiredUnissued = 1, 0, 1, 1
	_, err = replica.ReserveBrowserCookie(ctx, scope, req)
	if !errors.As(err, &counts) || *counts != want {
		t.Fatal("expired reservation should be counted separately from active debits")
	}
	assertCookieReservationCount(t, ctx, repo.db, scope, 16)
}

func TestBrowserCookieScopeConcurrentCapacity(t *testing.T) {
	ctx, primary, replica := browserCookieScopeTestDB(t)
	scope := newCookieScopeForTest(t, ctx, primary)
	requests := make([]BrowserCookieRequest, 20)
	for i := range requests {
		requests[i] = newCookieRequestForTest()
	}
	admitted := reserveCookieConcurrently(t, ctx, primary, replica, scope, requests)
	if len(admitted) != 15 {
		t.Fatalf("ordinary reservations admitted: %d, want 15", len(admitted))
	}

	var rotations []BrowserCookieRequest
	for _, request := range admitted {
		proof := cookieProofForTest(request.ID)
		if err := primary.ConsumeBrowserCookie(ctx, scope, request, proof, noCookieMutation); err != nil {
			t.Fatal(err)
		}
		rotations = append(rotations, BrowserCookieRequest{
			ID: uuid.New(), Purpose: BrowserCookieRotation, Browser: request.Browser,
			Generation: request.Generation, PriorProofHash: proof.Hash,
		})
	}
	admitted = reserveCookieConcurrently(t, ctx, primary, replica, scope, rotations)
	if len(admitted) != 1 {
		t.Fatalf("rotation reservations admitted: %d, want 1", len(admitted))
	}
	request := admitted[0]
	if err := replica.ConsumeBrowserCookie(ctx, scope, request, cookieProofForTest(request.ID), noCookieMutation); err != nil {
		t.Fatal(err)
	}
	assertCookieReservationCount(t, ctx, primary.db, scope, 16)
}

func TestBrowserCookieAdmissionLimitsAreSerializedAcrossPools(t *testing.T) {
	ctx, primary, replica := browserCookieScopeTestDB(t)
	if _, err := primary.db.Exec(ctx, `UPDATE browser_cookie_admission SET provisional_limit=2,confirmed_limit=1,
		reservation_limit=2 WHERE singleton=true`); err != nil {
		t.Fatal(err)
	}

	type result struct {
		bootstrap uuid.UUID
		result    BrowserCookieBootstrap
		err       error
	}
	start := make(chan struct{})
	results := make(chan result, 12)
	for i := range 12 {
		repo := primary
		if i%2 == 0 {
			repo = replica
		}
		bootstrap := uuid.New()
		go func() {
			<-start
			got, err := repo.BootstrapBrowserCookieScopeWithDisposition(ctx, cookieScopeKeyForTest, bootstrap, "chat.test", BrowserCookieScopeEpoch)
			results <- result{bootstrap: bootstrap, result: got, err: err}
		}()
	}
	close(start)
	admitted := make([]result, 0, 2)
	for range 12 {
		got := <-results
		if got.err == nil {
			admitted = append(admitted, got)
		} else if !errors.Is(got.err, ErrBrowserCookieLedgerCapacity) {
			t.Fatalf("bootstrap admission error: %v", got.err)
		}
	}
	if len(admitted) != 2 {
		t.Fatalf("provisional scopes admitted=%d, want exact ceiling 2", len(admitted))
	}
	var provisionalCount int64
	if err := primary.db.QueryRow(ctx, `SELECT provisional_count FROM browser_cookie_admission WHERE singleton=true`).Scan(&provisionalCount); err != nil || provisionalCount != 2 {
		t.Fatalf("provisional admission counter=%d, err=%v; want 2", provisionalCount, err)
	}
	// A retry of an already-created bootstrap remains usable at capacity.
	retry, err := replica.BootstrapBrowserCookieScopeWithDisposition(ctx, cookieScopeKeyForTest, admitted[0].bootstrap, "chat.test", BrowserCookieScopeEpoch)
	if err != nil || retry.Disposition != BrowserCookieBootstrapProvisional {
		t.Fatalf("existing bootstrap retry at capacity: %v, %v", retry.Disposition, err)
	}
	if err := primary.ConfirmBrowserCookieScope(ctx, admitted[0].result.Scope); err != nil {
		t.Fatal(err)
	}
	// Bootstrap retry and confirmation both need admission and scope locks.
	// Exercise that pair repeatedly through separate pools with bounded
	// cancellation so a lock-order regression fails as a deadlock, not a hang.
	for i := 0; i < 40; i++ {
		opCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		start := make(chan struct{})
		errs := make(chan error, 2)
		go func() {
			<-start
			_, err := replica.BootstrapBrowserCookieScopeWithDisposition(opCtx, cookieScopeKeyForTest,
				admitted[0].bootstrap, "chat.test", BrowserCookieScopeEpoch)
			errs <- err
		}()
		go func() {
			<-start
			errs <- primary.ConfirmBrowserCookieScope(opCtx, admitted[0].result.Scope)
		}()
		close(start)
		for range 2 {
			if err := <-errs; err != nil {
				cancel()
				t.Fatalf("concurrent bootstrap retry/confirmation deadlocked or failed: %v", err)
			}
		}
		cancel()
	}
	if err := replica.ConfirmBrowserCookieScope(ctx, admitted[1].result.Scope); !errors.Is(err, ErrBrowserCookieLedgerCapacity) {
		t.Fatalf("confirmed scope ceiling: %v", err)
	}
	var confirmedCount int64
	if err := primary.db.QueryRow(ctx, `SELECT confirmed_count FROM browser_cookie_admission WHERE singleton=true`).Scan(&confirmedCount); err != nil || confirmedCount != 1 {
		t.Fatalf("denied confirmation changed counter to %d, err=%v; want 1", confirmedCount, err)
	}
	if _, err := primary.db.Exec(ctx, `UPDATE browser_cookie_admission SET confirmed_limit=2 WHERE singleton=true`); err != nil {
		t.Fatal(err)
	}
	if err := replica.ConfirmBrowserCookieScope(ctx, admitted[1].result.Scope); err != nil {
		t.Fatalf("existing provisional scope confirmation after capacity increase: %v", err)
	}

	scope := admitted[0].result.Scope
	request := newCookieRequestForTest()
	if _, err := primary.ReserveBrowserCookie(ctx, scope, request); err != nil {
		t.Fatal(err)
	}
	other := admitted[1].result.Scope
	if _, err := replica.ReserveBrowserCookie(ctx, other, newCookieRequestForTest()); err != nil {
		t.Fatalf("existing scope could not reserve within total allowance: %v", err)
	}
	if _, err := primary.ReserveBrowserCookie(ctx, other, newCookieRequestForTest()); !errors.Is(err, ErrBrowserCookieLedgerCapacity) {
		t.Fatalf("total reservation ceiling: %v", err)
	}
	var reservationCount int64
	if err := primary.db.QueryRow(ctx, `SELECT reservation_count FROM browser_cookie_admission WHERE singleton=true`).Scan(&reservationCount); err != nil || reservationCount != 2 {
		t.Fatalf("denied reservation changed counter to %d, err=%v; want 2", reservationCount, err)
	}
}

func TestBrowserCookieConfirmationTransfersProvisionalBudgetAndTombstoneRetainsIt(t *testing.T) {
	ctx, primary, replica := browserCookieScopeTestDB(t)
	if _, err := primary.db.Exec(ctx, `UPDATE browser_cookie_admission SET provisional_limit=1,confirmed_limit=2
		WHERE singleton=true`); err != nil {
		t.Fatal(err)
	}

	firstBootstrap := uuid.New()
	first, err := primary.BootstrapBrowserCookieScopeWithDisposition(ctx, cookieScopeKeyForTest,
		firstBootstrap, "chat.test", BrowserCookieScopeEpoch)
	if err != nil {
		t.Fatal(err)
	}
	if err := replica.ConfirmBrowserCookieScope(ctx, first.Scope); err != nil {
		t.Fatal(err)
	}
	var provisional, confirmed int64
	if err := primary.db.QueryRow(ctx, `SELECT provisional_count,confirmed_count
		FROM browser_cookie_admission WHERE singleton=true`).Scan(&provisional, &confirmed); err != nil {
		t.Fatal(err)
	}
	if provisional != 0 || confirmed != 1 {
		t.Fatalf("confirmation counters provisional=%d confirmed=%d, want 0 and 1", provisional, confirmed)
	}

	second, err := replica.BootstrapBrowserCookieScopeWithDisposition(ctx, cookieScopeKeyForTest,
		uuid.New(), "chat.test", BrowserCookieScopeEpoch)
	if err != nil || second.Disposition != BrowserCookieBootstrapProvisional {
		t.Fatalf("new bootstrap after confirmation: disposition=%v err=%v", second.Disposition, err)
	}
	// Expiring and scrubbing does not refund the provisional/tombstone budget.
	if _, err := primary.db.Exec(ctx, `UPDATE browser_cookie_scopes SET bootstrap_deadline=clock_timestamp()-interval '1 second'
		WHERE scope_id=$1`, second.Scope.ID); err != nil {
		t.Fatal(err)
	}
	if swept, err := primary.ExpireUnconfirmedBrowserCookieScopes(ctx); err != nil || swept != 1 {
		t.Fatalf("scrub expired provisional: swept=%d err=%v", swept, err)
	}
	if _, err := primary.BootstrapBrowserCookieScopeWithDisposition(ctx, cookieScopeKeyForTest,
		uuid.New(), "chat.test", BrowserCookieScopeEpoch); !errors.Is(err, ErrBrowserCookieLedgerCapacity) {
		t.Fatalf("new bootstrap bypassed tombstone budget: %v", err)
	}
	if err := primary.db.QueryRow(ctx, `SELECT provisional_count,confirmed_count
		FROM browser_cookie_admission WHERE singleton=true`).Scan(&provisional, &confirmed); err != nil {
		t.Fatal(err)
	}
	if provisional != 1 || confirmed != 1 {
		t.Fatalf("tombstone counters provisional=%d confirmed=%d, want 1 and 1", provisional, confirmed)
	}
}

func TestBrowserCookieAdmissionCounterFailureRollsBackScopeConfirmation(t *testing.T) {
	ctx, repo, _ := browserCookieScopeTestDB(t)
	scope, err := repo.BootstrapBrowserCookieScope(ctx, cookieScopeKeyForTest, uuid.New(), "chat.test", BrowserCookieScopeEpoch)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.db.Exec(ctx, `CREATE FUNCTION fail_cookie_confirmation_counter() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF NEW.confirmed_count > OLD.confirmed_count THEN
				RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='forced admission counter failure';
			END IF;
			RETURN NEW;
		END $$;
		CREATE TRIGGER fail_cookie_confirmation_counter BEFORE UPDATE ON browser_cookie_admission
		FOR EACH ROW EXECUTE FUNCTION fail_cookie_confirmation_counter()`); err != nil {
		t.Fatal(err)
	}
	if err := repo.ConfirmBrowserCookieScope(ctx, scope); err == nil {
		t.Fatal("confirmation unexpectedly succeeded with a failing admission counter")
	}
	var confirmed, abandoned bool
	if err := repo.db.QueryRow(ctx, `SELECT confirmed_at IS NOT NULL, abandoned_at IS NOT NULL
		FROM browser_cookie_scopes WHERE scope_id=$1`, scope.ID).Scan(&confirmed, &abandoned); err != nil {
		t.Fatal(err)
	}
	var provisionalCount, confirmedCount int64
	if err := repo.db.QueryRow(ctx, `SELECT provisional_count,confirmed_count FROM browser_cookie_admission WHERE singleton=true`).
		Scan(&provisionalCount, &confirmedCount); err != nil {
		t.Fatal(err)
	}
	if confirmed || abandoned || provisionalCount != 1 || confirmedCount != 0 {
		t.Fatalf("rolled-back confirmation state confirmed=%v abandoned=%v provisional=%d confirmedCount=%d",
			confirmed, abandoned, provisionalCount, confirmedCount)
	}
	if _, err := repo.db.Exec(ctx, `DROP TRIGGER fail_cookie_confirmation_counter ON browser_cookie_admission;
		DROP FUNCTION fail_cookie_confirmation_counter()`); err != nil {
		t.Fatal(err)
	}
}

func TestBrowserCookieScopeExpiredReservationsOnly(t *testing.T) {
	ctx, repo, _ := browserCookieScopeTestDB(t)
	scope := newCookieScopeForTest(t, ctx, repo)
	committed, pending := newCookieRequestForTest(), newCookieRequestForTest()
	for _, request := range []BrowserCookieRequest{committed, pending} {
		mustReserveCookieForTest(t, ctx, repo, scope, request)
	}
	proof := cookieProofForTest(committed.ID)
	if err := repo.ConsumeBrowserCookie(ctx, scope, committed, proof, noCookieMutation); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.db.Exec(ctx, `UPDATE browser_cookie_reservations SET deadline=clock_timestamp()-interval '1 second'
		WHERE scope_id=$1`, scope.ID); err != nil {
		t.Fatal(err)
	}
	neverMutate := func(pgx.Tx) error { t.Fatal("expired reservation reached issuance"); return nil }
	if err := repo.ConsumeBrowserCookie(ctx, scope, pending, cookieProofForTest(pending.ID), neverMutate); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("expired consume: %v", err)
	}
	for range 14 {
		mustReserveCookieForTest(t, ctx, repo, scope, newCookieRequestForTest())
	}
	assertCookieReservationCount(t, ctx, repo.db, scope, 15)
	if _, err := repo.ReserveBrowserCookie(ctx, scope, newCookieRequestForTest()); !errors.Is(err, ErrBrowserCookieCapacity) {
		t.Fatalf("committed, never-observed proof released by expiry: %v", err)
	}
	if _, err := repo.ReserveBrowserCookie(ctx, scope, pending); !errors.Is(err, ErrBrowserCookieRequestUsed) {
		t.Fatalf("expired request ID reused: %v", err)
	}
	var compact bool
	if err := repo.db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM browser_cookie_expired_requests WHERE scope_id=$1 AND request_id=$2)
		AND NOT EXISTS (SELECT 1 FROM browser_cookie_reservations WHERE scope_id=$1 AND request_id=$2)`,
		scope.ID, pending.ID).Scan(&compact); err != nil || !compact {
		t.Fatalf("expired request was not compacted to a tombstone: %v, %v", compact, err)
	}
}

func TestBrowserCookieScopeDeadlineDuringIssuanceRollsBack(t *testing.T) {
	ctx, repo, _ := browserCookieScopeTestDB(t)
	scope := newCookieScopeForTest(t, ctx, repo)
	request := newCookieRequestForTest()
	mustReserveCookieForTest(t, ctx, repo, scope, request)
	var deadline time.Time
	if err := repo.db.QueryRow(ctx, `UPDATE browser_cookie_reservations SET deadline=clock_timestamp()+interval '1 second'
		WHERE scope_id=$1 AND request_id=$2 RETURNING deadline`, scope.ID, request.ID).Scan(&deadline); err != nil {
		t.Fatal(err)
	}
	mutationRan := false
	proof := cookieProofForTest(request.ID)
	err := repo.ConsumeBrowserCookie(ctx, scope, request, proof, func(tx pgx.Tx) error {
		mutationRan = true
		if _, err := tx.Exec(ctx, `INSERT INTO cookie_test_issuance (id) VALUES ($1)`, request.ID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `SELECT pg_sleep_until($1)`, deadline)
		return err
	})
	if !mutationRan || !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("issuance before expiry did not roll back after DB deadline: ran=%v err=%v", mutationRan, err)
	}
	var persisted bool
	if err := repo.db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM cookie_test_issuance)
		OR EXISTS (SELECT 1 FROM browser_cookie_reservations WHERE proof_hash=$1)`, proof.Hash[:]).Scan(&persisted); err != nil || persisted {
		t.Fatalf("expired issuance or proof persisted: %v, %v", persisted, err)
	}
}

func TestBrowserCookieScopeOwnershipAndRollback(t *testing.T) {
	ctx, repo, replica := browserCookieScopeTestDB(t)
	scope := newCookieScopeForTest(t, ctx, repo)
	other := newCookieScopeForTest(t, ctx, replica)
	request := newCookieRequestForTest()
	proof := cookieProofForTest(request.ID)
	mustReserveCookieForTest(t, ctx, repo, scope, request)
	neverMutate := func(pgx.Tx) error { t.Fatal("invalid reservation reached issuance"); return nil }

	unknown, forged := scope, scope
	unknown.ID, forged.Secret = uuid.New(), other.Secret
	for _, invalid := range []BrowserCookieScope{{}, unknown, forged} {
		if _, err := replica.ReserveBrowserCookie(ctx, invalid, request); !errors.Is(err, ErrBrowserCookieScope) {
			t.Fatalf("invalid scope reserve: %v", err)
		}
		if err := replica.ConsumeBrowserCookie(ctx, invalid, request, proof, neverMutate); !errors.Is(err, ErrBrowserCookieScope) {
			t.Fatalf("invalid scope consume: %v", err)
		}
	}
	wrongID, wrongBrowser, wrongGeneration, wrongPurpose := request, request, request, request
	wrongID.ID = uuid.New()
	wrongBrowser.Browser = uuid.New()
	wrongGeneration.Generation = uuid.New()
	wrongPurpose.Purpose = BrowserCookieInvitation
	for _, invalid := range []BrowserCookieRequest{wrongID, wrongBrowser, wrongGeneration, wrongPurpose} {
		if err := replica.ConsumeBrowserCookie(ctx, scope, invalid, proof, neverMutate); !errors.Is(err, ErrBrowserCookieReservation) {
			t.Fatalf("wrong reservation binding: %v", err)
		}
	}
	if err := replica.ConsumeBrowserCookie(ctx, other, request, proof, neverMutate); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("other scope consume: %v", err)
	}
	if _, err := replica.ReserveBrowserCookie(ctx, scope, request); !errors.Is(err, ErrBrowserCookieRequestUsed) {
		t.Fatalf("duplicate request: %v", err)
	}

	failed := errors.New("issuance failed")
	write := func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO cookie_test_issuance (id) VALUES ($1)`, request.ID)
		return err
	}
	err := repo.ConsumeBrowserCookie(ctx, scope, request, proof, func(tx pgx.Tx) error {
		if err := write(tx); err != nil {
			return err
		}
		return failed
	})
	if !errors.Is(err, failed) {
		t.Fatalf("expected issuer failure: %v", err)
	}
	var issued int
	if err := repo.db.QueryRow(ctx, `SELECT count(*) FROM cookie_test_issuance`).Scan(&issued); err != nil || issued != 0 {
		t.Fatalf("failed issuance persisted: %d, %v", issued, err)
	}
	if err := replica.ConsumeBrowserCookie(ctx, scope, request, proof, write); err != nil {
		t.Fatalf("rolled-back reservation should remain usable: %v", err)
	}
	if err := repo.ConsumeBrowserCookie(ctx, scope, request, cookieProofForTest(uuid.New()), neverMutate); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("committed request consumed twice: %v", err)
	}

	mustReserveCookieForTest(t, ctx, replica, other, request)
	if err := replica.ConsumeBrowserCookie(ctx, other, request, proof, neverMutate); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("proof reused across scopes: %v", err)
	}
	rotation := request
	rotation.ID, rotation.Purpose, rotation.PriorProofHash = uuid.New(), BrowserCookieRotation, proof.Hash
	if _, err := replica.ReserveBrowserCookie(ctx, other, rotation); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("other scope reserved rotation: %v", err)
	}
	wrongRotation := rotation
	wrongRotation.Generation = uuid.New()
	if _, err := replica.ReserveBrowserCookie(ctx, scope, wrongRotation); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("wrong generation reserved rotation: %v", err)
	}
	mustReserveCookieForTest(t, ctx, repo, scope, rotation)
	wrongRotation = rotation
	wrongRotation.PriorProofHash = cookieProofForTest(uuid.New()).Hash
	if err := replica.ConsumeBrowserCookie(ctx, scope, wrongRotation, cookieProofForTest(rotation.ID), neverMutate); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("wrong selected proof consumed rotation: %v", err)
	}
	if err := replica.ConsumeBrowserCookie(ctx, scope, rotation, cookieProofForTest(rotation.ID), noCookieMutation); err != nil {
		t.Fatal(err)
	}
	rotation.ID = uuid.New()
	if _, err := repo.ReserveBrowserCookie(ctx, scope, rotation); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("old proof reserved another rotation: %v", err)
	}
}

func browserCookieScopeTestDB(t *testing.T) (context.Context, *Repository, *Repository) {
	t.Helper()
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL for PostgreSQL integration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	schema := "cookie_scope_" + uuid.New().String()
	identifier := pgx.Identifier{schema}.Sanitize()
	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+identifier); err != nil {
		conn.Close(context.Background())
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		defer conn.Close(cleanup)
		if _, err := conn.Exec(cleanup, "DROP SCHEMA "+identifier+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	if _, err := conn.Exec(ctx, "SET search_path TO "+identifier); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `CREATE TABLE schema_migrations(version text PRIMARY KEY);
		CREATE TABLE cookie_test_issuance(id uuid PRIMARY KEY);
		CREATE TABLE sessions(refresh_token_hash bytea PRIMARY KEY, expires_at timestamptz NOT NULL, revoked_at timestamptz);
		CREATE TABLE browser_auth_heads(current_refresh_hash bytea PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		for _, name := range []string{"0048_browser_cookie_scope_capacity.sql", "0049_browser_cookie_scope_lifecycle.sql", "0051_browser_cookie_ledger_admission.sql"} {
			migration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", name))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := conn.Exec(ctx, string(migration)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := conn.Exec(ctx, `INSERT INTO browser_cookie_admission(singleton,provisional_limit,confirmed_limit,reservation_limit)
		VALUES (true,10000,10000,10000000) ON CONFLICT DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	newRepo := func() *Repository {
		config, err := pgxpool.ParseConfig(url)
		if err != nil {
			t.Fatal(err)
		}
		config.ConnConfig.RuntimeParams["search_path"] = identifier
		db, err := pgxpool.NewWithConfig(ctx, config)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(db.Close)
		return NewRepository(db, nil)
	}
	return ctx, newRepo(), newRepo()
}

func newCookieScopeForTest(t *testing.T, ctx context.Context, repo *Repository) BrowserCookieScope {
	t.Helper()
	scope, err := repo.BootstrapBrowserCookieScope(ctx, cookieScopeKeyForTest, uuid.New(), "chat.test", BrowserCookieScopeEpoch)
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.ConfirmBrowserCookieScope(ctx, scope); err != nil {
		t.Fatal(err)
	}
	return scope
}

func newCookieRequestForTest() BrowserCookieRequest {
	return BrowserCookieRequest{ID: uuid.New(), Purpose: BrowserCookiePassword, Browser: uuid.New(), Generation: uuid.New()}
}

func mustReserveCookieForTest(t *testing.T, ctx context.Context, repo *Repository, scope BrowserCookieScope, request BrowserCookieRequest) {
	t.Helper()
	if _, err := repo.ReserveBrowserCookie(ctx, scope, request); err != nil {
		t.Fatal(err)
	}
}

func reserveCookieConcurrently(t *testing.T, ctx context.Context, primary, replica *Repository, scope BrowserCookieScope, requests []BrowserCookieRequest) []BrowserCookieRequest {
	t.Helper()
	start := make(chan struct{})
	type result struct {
		request BrowserCookieRequest
		err     error
	}
	results := make(chan result, len(requests))
	for i, request := range requests {
		repo := primary
		if i%2 == 0 {
			repo = replica
		}
		go func() {
			<-start
			_, err := repo.ReserveBrowserCookie(ctx, scope, request)
			results <- result{request, err}
		}()
	}
	close(start)
	var admitted []BrowserCookieRequest
	for range requests {
		result := <-results
		switch {
		case result.err == nil:
			admitted = append(admitted, result.request)
		case !errors.Is(result.err, ErrBrowserCookieCapacity):
			t.Error(result.err)
		}
	}
	return admitted
}

func assertCookieReservationCount(t *testing.T, ctx context.Context, db *pgxpool.Pool, scope BrowserCookieScope, expected int) {
	t.Helper()
	var count int
	err := db.QueryRow(ctx, `SELECT count(*) FROM browser_cookie_reservations
		WHERE scope_id=$1 AND NOT expired AND retired_at IS NULL`, scope.ID).Scan(&count)
	if err != nil || count != expected {
		t.Fatalf("scope debits=%d, want %d: %v", count, expected, err)
	}
}

func noCookieMutation(pgx.Tx) error { return nil }

var cookieScopeKeyForTest = sha256.Sum256([]byte("test-only cookie scope key"))

func cookieProofForTest(id uuid.UUID) BrowserCookieProof {
	return BrowserCookieProof{Name: "zwei_refresh_v3_" + id.String(), Hash: sha256.Sum256(id[:])}
}
