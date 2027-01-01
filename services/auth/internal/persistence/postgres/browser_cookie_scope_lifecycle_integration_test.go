package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestBrowserCookieScopeBootstrapAndEcho(t *testing.T) {
	ctx, primary, replica := browserCookieScopeTestDB(t)
	bootstrap := uuid.New()
	type result struct {
		scope BrowserCookieScope
		err   error
	}
	start, results := make(chan struct{}), make(chan result, 12)
	for i := range cap(results) {
		repo := primary
		if i%2 == 0 {
			repo = replica
		}
		go func() {
			<-start
			scope, err := repo.BootstrapBrowserCookieScope(ctx, cookieScopeKeyForTest, bootstrap, "chat.test", BrowserCookieScopeEpoch)
			results <- result{scope, err}
		}()
	}
	close(start)
	first := <-results
	if first.err != nil {
		t.Fatal(first.err)
	}
	for range cap(results) - 1 {
		got := <-results
		if got.err != nil || got.scope != first.scope {
			t.Fatalf("concurrent bootstrap did not recover the same capability: %v", got.err)
		}
	}
	scope := first.scope
	var digestMatches bool
	hash := sha256.Sum256(scope.Secret[:])
	if err := primary.db.QueryRow(ctx, `SELECT count(*)=1 AND bool_and(secret_hash=$1 AND confirmed_at IS NULL)
		FROM browser_cookie_scopes`, hash[:]).Scan(&digestMatches); err != nil || !digestMatches {
		t.Fatalf("bootstrap storage state: %v, %v", digestMatches, err)
	}
	if _, err := replica.BootstrapBrowserCookieScope(ctx, hash, bootstrap, "chat.test", BrowserCookieScopeEpoch); !errors.Is(err, ErrBrowserCookieScope) {
		t.Fatalf("different key replaced existing bootstrap: %v", err)
	}
	request := newCookieRequestForTest()
	if _, err := primary.ReserveBrowserCookie(ctx, scope, request); !errors.Is(err, ErrBrowserCookieScope) {
		t.Fatalf("bootstrap alone permitted issuance: %v", err)
	}
	if _, err := primary.BrowserCookieScopeStatus(ctx, scope); !errors.Is(err, ErrBrowserCookieScope) {
		t.Fatalf("bootstrap alone permitted status: %v", err)
	}
	wrong := scope
	wrong.Authority = "kyc.test"
	if err := replica.ConfirmBrowserCookieScope(ctx, wrong); !errors.Is(err, ErrBrowserCookieScope) {
		t.Fatalf("wrong authority confirmed scope: %v", err)
	}
	other, err := replica.BootstrapBrowserCookieScope(ctx, cookieScopeKeyForTest, bootstrap, wrong.Authority, BrowserCookieScopeEpoch)
	if !errors.Is(err, ErrBrowserCookieScope) || other != (BrowserCookieScope{}) {
		t.Fatalf("bootstrap crossed authority binding: %v", err)
	}
	for range 2 {
		if err := replica.ConfirmBrowserCookieScope(ctx, scope); err != nil {
			t.Fatal(err)
		}
	}
	mustReserveCookieForTest(t, ctx, primary, scope, request)
	replay, err := replica.BootstrapBrowserCookieScopeWithDisposition(ctx, cookieScopeKeyForTest, bootstrap, scope.Authority, scope.Epoch)
	if err != nil || replay != (BrowserCookieBootstrap{Disposition: BrowserCookieBootstrapProofRequired}) {
		t.Fatalf("confirmed replay returned a cookie or wrong disposition: %v, %v", replay.Disposition, err)
	}
	if _, err := replica.BrowserCookieScopeStatus(ctx, replay.Scope); !errors.Is(err, ErrBrowserCookieScope) {
		t.Fatalf("confirmed replay could observe scope: %v", err)
	}
	if replayScope, err := replica.BootstrapBrowserCookieScope(ctx, cookieScopeKeyForTest, bootstrap, scope.Authority, scope.Epoch); !errors.Is(err, ErrBrowserCookieScope) || replayScope != (BrowserCookieScope{}) {
		t.Fatalf("legacy port exposed scope cookie after confirmation: %v", err)
	}
}

func TestBrowserCookieScopeExpiredBootstrapRetention(t *testing.T) {
	ctx, primary, replica := browserCookieScopeTestDB(t)
	confirmed := newCookieScopeForTest(t, ctx, primary)
	bootstrap := uuid.New()
	provisional, err := primary.BootstrapBrowserCookieScopeWithDisposition(ctx, cookieScopeKeyForTest, bootstrap, "chat.test", BrowserCookieScopeEpoch)
	if err != nil || provisional.Disposition != BrowserCookieBootstrapProvisional {
		t.Fatalf("provisional bootstrap: %v, %v", provisional.Disposition, err)
	}
	if _, err := primary.db.Exec(ctx, `UPDATE browser_cookie_scopes SET bootstrap_deadline=clock_timestamp()-interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	if err := primary.ConfirmBrowserCookieScope(ctx, provisional.Scope); !errors.Is(err, ErrBrowserCookieScope) {
		t.Fatalf("expired scope confirmed: %v", err)
	}
	lock, err := primary.lockBrowserCookieScope(ctx, provisional.Scope, false)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback(ctx)
	if n, err := replica.ExpireUnconfirmedBrowserCookieScopes(ctx); err != nil || n != 0 {
		t.Fatalf("sweeper took a held row: %d, %v", n, err)
	}
	if err := lock.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if n, err := replica.ExpireUnconfirmedBrowserCookieScopes(ctx); err != nil || n != 1 {
		t.Fatalf("sweeper did not expire only the provisional scope: %d, %v", n, err)
	}
	var tombstone bool
	if err := primary.db.QueryRow(ctx, `SELECT secret_hash IS NULL AND abandoned_at IS NOT NULL
		FROM browser_cookie_scopes WHERE scope_id=$1`, provisional.Scope.ID).Scan(&tombstone); err != nil || !tombstone {
		t.Fatalf("expired bootstrap digest not scrubbed with identity preserved: %v, %v", tombstone, err)
	}
	replay, err := primary.BootstrapBrowserCookieScopeWithDisposition(ctx, cookieScopeKeyForTest, bootstrap, "chat.test", BrowserCookieScopeEpoch)
	if err != nil || replay != (BrowserCookieBootstrap{Disposition: BrowserCookieBootstrapExpired}) {
		t.Fatalf("swept bootstrap was reopened: %v, %v", replay.Disposition, err)
	}
	if _, err := replica.BrowserCookieScopeStatus(ctx, confirmed); err != nil {
		t.Fatalf("confirmed scope expired: %v", err)
	}
}

func TestBrowserCookieScopeObservationAndRetirement(t *testing.T) {
	ctx, primary, replica := browserCookieScopeTestDB(t)
	scope := newCookieScopeForTest(t, ctx, primary)
	other := newCookieScopeForTest(t, ctx, primary)
	request := newCookieRequestForTest()
	proof := cookieProofForTest(request.ID)
	mustReserveCookieForTest(t, ctx, primary, scope, request)
	assertStatus := func(want BrowserCookieStatus) {
		t.Helper()
		got, err := primary.BrowserCookieScopeStatus(ctx, scope)
		if err != nil || got != want {
			t.Fatalf("scope status=%+v, want %+v: %v", got, want, err)
		}
	}
	assertStatus(BrowserCookieStatus{Pending: 1})
	if err := primary.ConsumeBrowserCookie(ctx, scope, request, proof, noCookieMutation); err != nil {
		t.Fatal(err)
	}
	assertStatus(BrowserCookieStatus{Unseen: 1})
	if _, err := replica.PrepareBrowserCookieDeletion(ctx, scope, proof); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("unseen proof could be cleared: %v", err)
	}
	wrong := proof
	wrong.Name = cookieProofForTest(uuid.New()).Name
	if observed, err := replica.ObserveBrowserCookie(ctx, scope, wrong); err != nil || observed {
		t.Fatalf("wrong name observed: %v, %v", observed, err)
	}
	if observed, err := replica.ObserveBrowserCookie(ctx, other, proof); err != nil || observed {
		t.Fatalf("other scope observed: %v, %v", observed, err)
	}
	if observed, err := replica.ObserveBrowserCookie(ctx, scope, proof); err != nil || !observed {
		t.Fatalf("exact echo not observed: %v, %v", observed, err)
	}
	if observed, err := primary.ObserveBrowserCookie(ctx, scope, proof); err != nil || observed {
		t.Fatalf("duplicate observation changed state: %v, %v", observed, err)
	}
	assertStatus(BrowserCookieStatus{Observed: 1})

	exec := func(sql string) {
		t.Helper()
		if _, err := primary.db.Exec(ctx, sql, proof.Hash[:]); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO sessions VALUES ($1,clock_timestamp()+interval '1 hour',NULL)`)
	if _, err := primary.PrepareBrowserCookieDeletion(ctx, scope, proof); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("live session could be cleared: %v", err)
	}
	exec(`UPDATE sessions SET revoked_at=clock_timestamp() WHERE refresh_token_hash=$1`)
	exec(`INSERT INTO browser_auth_heads VALUES ($1)`)
	if _, err := primary.PrepareBrowserCookieDeletion(ctx, scope, proof); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("referenced proof could be cleared: %v", err)
	}
	exec(`DELETE FROM browser_auth_heads WHERE current_refresh_hash=$1`)

	present, err := NewBrowserCookieSnapshot([]string{proof.Name})
	if err != nil {
		t.Fatal(err)
	}
	absent, err := NewBrowserCookieSnapshot([]string{wrong.Name})
	if err != nil {
		t.Fatal(err)
	}
	plan, err := primary.PrepareBrowserCookieDeletion(ctx, scope, proof)
	if err != nil || plan.Name != proof.Name {
		t.Fatalf("exact stale proof not eligible: %v", err)
	}
	if _, err := replica.PrepareBrowserCookieDeletion(ctx, scope, proof); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("duplicate prepare replaced the live handoff: %v", err)
	}
	assertStatus(BrowserCookieStatus{Deleting: 1})
	for _, invalid := range []struct {
		scope   BrowserCookieScope
		name    string
		key     [32]byte
		cookies BrowserCookieSnapshot
	}{
		{scope, proof.Name, plan.Key, present},
		{other, proof.Name, plan.Key, absent},
		{scope, wrong.Name, plan.Key, absent},
		{scope, proof.Name, sha256.Sum256(plan.Key[:]), absent},
	} {
		if err := replica.ConfirmBrowserCookieDeletion(ctx, invalid.scope, invalid.name, invalid.key, invalid.cookies); !errors.Is(err, ErrBrowserCookieReservation) {
			t.Fatalf("invalid deletion confirmation: %v", err)
		}
	}
	exec(`INSERT INTO browser_auth_heads VALUES ($1)`)
	if err := replica.ConfirmBrowserCookieDeletion(ctx, scope, plan.Name, plan.Key, absent); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("confirm failed to recheck primary refs: %v", err)
	}
	exec(`DELETE FROM browser_auth_heads WHERE current_refresh_hash=$1`)
	exec(`UPDATE browser_cookie_reservations SET deletion_deadline=clock_timestamp()-interval '1 second' WHERE proof_hash=$1`)
	assertStatus(BrowserCookieStatus{Deleting: 1})
	reissued, err := replica.PrepareBrowserCookieDeletion(ctx, scope, proof)
	if err != nil || reissued.Key != plan.Key {
		t.Fatalf("reissuing changed the original receipt: %v", err)
	}
	if err := primary.ConfirmBrowserCookieDeletion(ctx, scope, plan.Name, plan.Key, absent); err != nil {
		t.Fatal(err)
	}
	assertStatus(BrowserCookieStatus{})
	if err := replica.ConfirmBrowserCookieDeletion(ctx, scope, plan.Name, plan.Key, absent); err != nil {
		t.Fatalf("acknowledgment replay was not idempotent: %v", err)
	}
	fresh := newCookieRequestForTest()
	mustReserveCookieForTest(t, ctx, primary, scope, fresh)
	conflict := cookieProofForTest(fresh.ID)
	conflict.Name = proof.Name
	if err := primary.ConsumeBrowserCookie(ctx, scope, fresh, conflict, noCookieMutation); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("retired name reused: %v", err)
	}
}

func TestBrowserCookieScopeAppliedDeletionAcknowledgedAfterExpiryAtCap(t *testing.T) {
	databaseURL := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to use the fully migrated disposable PostgreSQL database")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	db, primary := browserCookieAdmissionPolicyTestDB(t, ctx, databaseURL)
	replica := NewRepository(db, nil)
	var epoch int
	if err := db.QueryRow(ctx, `SELECT epoch FROM browser_session_protocol WHERE singleton`).Scan(&epoch); err != nil || epoch != 2 {
		t.Fatalf("full schema must retain the epoch 2 rollout hold: %d, %v", epoch, err)
	}
	scope := newCookieScopeForTest(t, ctx, primary)
	userID, deviceID := createPushTestUser(t, ctx, primary, db)
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, fixture := range []struct {
			query string
			id    uuid.UUID
		}{
			{`DELETE FROM browser_cookie_reservations WHERE scope_id=$1`, scope.ID},
			{`DELETE FROM browser_cookie_scopes WHERE scope_id=$1`, scope.ID},
			{`DELETE FROM users WHERE id=$1`, userID},
		} {
			if _, err := db.Exec(cleanup, fixture.query, fixture.id); err != nil {
				t.Error(err)
			}
		}
	}()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	endpoint := &url.URL{Scheme: "https", Host: scope.Authority, Path: "/api/auth/v3/scope"}
	var target BrowserCookieProof
	for range browserCookieCapacity - browserCookieRotationReserve {
		request := newCookieRequestForTest()
		mustReserveCookieForTest(t, ctx, primary, scope, request)
		proof := cookieProofForTest(request.ID)
		value := request.ID.String()
		proof.Hash = sha256.Sum256([]byte(value))
		if err := primary.ConsumeBrowserCookie(ctx, scope, request, proof, noCookieMutation); err != nil {
			t.Fatal(err)
		}
		jar.SetCookies(endpoint, []*http.Cookie{{Name: proof.Name, Value: value, Path: "/api/auth/v3", Secure: true}})
		target = proof
	}
	var echoed BrowserCookieProof
	for _, cookie := range jar.Cookies(endpoint) {
		if cookie.Name == target.Name {
			echoed = BrowserCookieProof{Name: cookie.Name, Hash: sha256.Sum256([]byte(cookie.Value))}
		}
	}
	if got, err := primary.ObserveBrowserCookie(ctx, scope, echoed); err != nil || !got {
		t.Fatalf("observation: %v, %v", got, err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO sessions (user_id,device_id,refresh_token_hash,user_session_version,expires_at)
		SELECT id,$2,$3,session_version,clock_timestamp()+interval '1 hour' FROM users WHERE id=$1`,
		userID, deviceID, echoed.Hash[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := primary.PrepareBrowserCookieDeletion(ctx, scope, echoed); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("retirement bypassed a real live session: %v", err)
	}
	if _, err := db.Exec(ctx, `UPDATE sessions SET revoked_at=clock_timestamp() WHERE refresh_token_hash=$1`, echoed.Hash[:]); err != nil {
		t.Fatal(err)
	}
	plan, err := primary.PrepareBrowserCookieDeletion(ctx, scope, echoed)
	if err != nil {
		t.Fatal(err)
	}
	// Apply the exact-name Set-Cookie deletion, then let its send window
	// expire before the next request, without issuing any second deletion.
	jar.SetCookies(endpoint, []*http.Cookie{{Name: plan.Name, Path: "/api/auth/v3", Secure: true, MaxAge: -1}})
	if _, err := primary.db.Exec(ctx, `UPDATE browser_cookie_reservations
		SET deletion_deadline=clock_timestamp()-interval '1 second' WHERE scope_id=$1 AND cookie_name=$2`, scope.ID, target.Name); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, cookie := range jar.Cookies(endpoint) {
		names = append(names, cookie.Name)
	}
	snapshot, err := NewBrowserCookieSnapshot(names)
	if err != nil || snapshot.Contains(plan.Name) || len(names) != 14 {
		t.Fatalf("cookie jar did not apply only the exact deletion: %v, %v", names, err)
	}
	pending := newCookieRequestForTest()
	if err := replica.ConfirmBrowserCookieDeletion(ctx, scope, plan.Name, sha256.Sum256(plan.Key[:]), snapshot); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("absence with the wrong receipt: %v", err)
	}
	if _, err := replica.ReserveBrowserCookie(ctx, scope, pending); !errors.Is(err, ErrBrowserCookieCapacity) {
		t.Fatalf("expiry and absence freed a slot without the original receipt: %v", err)
	}
	if _, err := db.Exec(ctx, `UPDATE browser_auth_heads SET current_refresh_hash=$2 WHERE browser_id=$1`, userID, echoed.Hash[:]); err != nil {
		t.Fatal(err)
	}
	if err := replica.ConfirmBrowserCookieDeletion(ctx, scope, plan.Name, plan.Key, snapshot); !errors.Is(err, ErrBrowserCookieReservation) {
		t.Fatalf("acknowledgment bypassed a newly referenced real head: %v", err)
	}
	if _, err := db.Exec(ctx, `DELETE FROM browser_auth_heads WHERE browser_id=$1`, userID); err != nil {
		t.Fatal(err)
	}
	if err := replica.ConfirmBrowserCookieDeletion(ctx, scope, plan.Name, plan.Key, snapshot); err != nil {
		t.Fatalf("expired send window prevented acknowledging the applied deletion: %v", err)
	}
	mustReserveCookieForTest(t, ctx, primary, scope, pending)
	if err := replica.ConfirmBrowserCookieDeletion(ctx, scope, plan.Name, plan.Key, snapshot); err != nil {
		t.Fatalf("retry was not idempotent: %v", err)
	}
	if _, err := primary.ReserveBrowserCookie(ctx, scope, newCookieRequestForTest()); !errors.Is(err, ErrBrowserCookieCapacity) {
		t.Fatalf("acknowledgment retry freed another slot: %v", err)
	}
}

// The admission row is a global singleton in a normal database. Put a
// test-owned shadow in a private schema so this capacity scenario cannot
// rewrite another test process's configured ledger policy.
func browserCookieAdmissionPolicyTestDB(t *testing.T, ctx context.Context, databaseURL string) (*pgxpool.Pool, *Repository) {
	t.Helper()
	conn, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	schema := "cookie_admission_" + uuid.NewString()
	identifier := pgx.Identifier{schema}.Sanitize()
	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+identifier); err != nil {
		conn.Close(context.Background())
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `CREATE TABLE `+identifier+`.browser_cookie_admission (
		singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
		provisional_limit integer NOT NULL CHECK (provisional_limit > 0),
		confirmed_limit integer NOT NULL CHECK (confirmed_limit > 0),
		reservation_limit integer NOT NULL CHECK (reservation_limit > 0),
		provisional_count bigint NOT NULL DEFAULT 0 CHECK (provisional_count >= 0),
		confirmed_count bigint NOT NULL DEFAULT 0 CHECK (confirmed_count >= 0),
		reservation_count bigint NOT NULL DEFAULT 0 CHECK (reservation_count >= 0)
	)`); err != nil {
		_, _ = conn.Exec(context.Background(), "DROP SCHEMA "+identifier+" CASCADE")
		_ = conn.Close(context.Background())
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `INSERT INTO `+identifier+`.browser_cookie_admission
		(singleton,provisional_limit,confirmed_limit,reservation_limit)
		VALUES (true,10000,10000,10000000)`); err != nil {
		_, _ = conn.Exec(context.Background(), "DROP SCHEMA "+identifier+" CASCADE")
		_ = conn.Close(context.Background())
		t.Fatal(err)
	}
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		_, _ = conn.Exec(context.Background(), "DROP SCHEMA "+identifier+" CASCADE")
		_ = conn.Close(context.Background())
		t.Fatal(err)
	}
	config.ConnConfig.RuntimeParams["search_path"] = identifier + ",public"
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		_, _ = conn.Exec(context.Background(), "DROP SCHEMA "+identifier+" CASCADE")
		_ = conn.Close(context.Background())
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Close()
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := conn.Exec(cleanup, "DROP SCHEMA "+identifier+" CASCADE"); err != nil {
			t.Error(err)
		}
		if err := conn.Close(cleanup); err != nil {
			t.Error(err)
		}
	})
	return db, NewRepository(db, nil)
}
