package postgres

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/token"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

func browserEpochMigration(t *testing.T) string {
	t.Helper()
	sql, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0047_browser_session_epoch.sql"))
	if err != nil {
		t.Fatal(err)
	}
	return string(sql)
}

func TestBrowserSessionEpochBoundary(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL for PostgreSQL integration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	admin, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	schema := "browser_epoch_" + uuid.New().String()[:8]
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE")
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	assertSQLState := func(err error, state string) {
		t.Helper()
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != state {
			t.Fatalf("expected PostgreSQL error %s, got %v", state, err)
		}
	}
	exec(`CREATE TABLE schema_migrations(version text PRIMARY KEY);
		CREATE TABLE users(id uuid PRIMARY KEY, session_version bigint NOT NULL, display_name text NOT NULL);
		CREATE TABLE sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, device_id uuid NOT NULL,
			refresh_token_hash bytea UNIQUE NOT NULL, user_session_version bigint NOT NULL, expires_at timestamptz NOT NULL,
			revoked_at timestamptz, last_used_at timestamptz);
		CREATE TABLE browser_auth_heads(browser_id uuid PRIMARY KEY, generation uuid NOT NULL, user_id uuid,
			current_refresh_hash bytea UNIQUE, updated_at timestamptz, otp_fence_id bytea);
		CREATE TABLE login_otp_fence_records(challenge_id bytea PRIMARY KEY, fenced_at timestamptz);`)
	id, device, browser, generation := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	first, next, staleWrite := testRefreshHash(), testRefreshHash(), testRefreshHash()
	expiry := time.Now().Add(time.Hour)
	exec(`INSERT INTO users VALUES ($1,1,'epoch test')`, id)
	exec(`INSERT INTO sessions (user_id,device_id,refresh_token_hash,user_session_version,expires_at) VALUES ($1,$2,$3,1,$4)`,
		id, device, first, expiry)
	exec(`INSERT INTO browser_auth_heads (browser_id,generation,user_id,current_refresh_hash) VALUES ($1,$2,$3,$4)`,
		browser, generation, id, first)
	migration := browserEpochMigration(t)
	exec(migration)
	exec(migration)

	secret := []byte("01234567890123456789012345678901")
	issuer, validator := token.NewJWTIssuer(secret), sharedauth.NewSessionValidator(db, secret)
	checkCredentials := func(identity sharedauth.Identity, wantValid bool) {
		t.Helper()
		access, err := issuer.IssueAccess(identity, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		ticket, err := issuer.IssueWebSocketTicket(identity, 30*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		_, accessErr := validator.AuthenticateBearer(ctx, "Bearer "+access)
		_, wsErr := validator.AuthenticateWebSocketTicket(ctx, ticket)
		socketErr := validator.Validate(ctx, identity, true)
		for _, err := range []error{accessErr, wsErr, socketErr} {
			if (wantValid && err != nil) || (!wantValid && !errors.Is(err, sharedauth.ErrSessionInvalid)) {
				t.Fatalf("epoch=%d wantValid=%v: %v", identity.BrowserEpoch, wantValid, err)
			}
		}
	}
	identity := sharedauth.Identity{UserID: id, SessionVersion: 1, DeviceID: device.String(), BrowserID: browser, BrowserGeneration: generation}
	checkCredentials(identity, true)
	v3 := identity
	v3.BrowserEpoch = sharedauth.BrowserEpochV3
	checkCredentials(v3, false)

	repo := NewRepository(db, nil)
	if active, err := repo.BrowserV2EpochActive(ctx); err != nil || !active {
		t.Fatalf("v2 not active after migration replay: %v", err)
	}
	if err := repo.RotateBrowserSession(ctx, browser, generation, first, next, expiry, func(user.Session) error {
		_, err := db.Exec(ctx, `SELECT epoch FROM browser_session_protocol WHERE singleton FOR UPDATE NOWAIT`)
		assertSQLState(err, "55P03")
		return nil
	}); err != nil {
		t.Fatalf("v2 rotation before cutover: %v", err)
	}
	if _, err := repo.DiscoverBrowserHead(ctx, [][]byte{next}); err != nil {
		t.Fatalf("v2 discovery before cutover: %v", err)
	}
	_, err = db.Exec(ctx, `UPDATE browser_session_protocol SET epoch=3`)
	assertSQLState(err, "23514")
	_, err = db.Exec(ctx, `UPDATE browser_auth_heads SET protocol_epoch=3 WHERE browser_id=$1`, browser)
	assertSQLState(err, "23514")

	// Simulate a future reviewed cutover only inside this disposable schema.
	exec(`ALTER TABLE browser_session_protocol DROP CONSTRAINT browser_session_v3_rollout_blocked`)
	inFlight, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer inFlight.Rollback(ctx)
	var oldEpoch int16
	if err := inFlight.QueryRow(ctx, `SELECT epoch FROM browser_session_protocol`).Scan(&oldEpoch); err != nil || oldEpoch != sharedauth.BrowserEpochV2 {
		t.Fatalf("in-flight request did not start before cutover: epoch=%d err=%v", oldEpoch, err)
	}
	exec(`UPDATE browser_session_protocol SET epoch=3`)
	_, err = inFlight.Exec(ctx, `UPDATE browser_auth_heads SET current_refresh_hash=$2 WHERE browser_id=$1`, browser, staleWrite)
	assertSQLState(err, "23514")
	if err := inFlight.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(ctx, `UPDATE browser_session_protocol SET epoch=2`)
	assertSQLState(err, "23514")
	if active, err := repo.BrowserV2EpochActive(ctx); err != nil || active {
		t.Fatalf("v2 is active after cutover: %v", err)
	}
	checkCredentials(identity, false)
	checkCredentials(v3, false)

	v3.BrowserID, v3.BrowserGeneration = uuid.New(), uuid.New()
	v3Proof := testRefreshHash()
	exec(`INSERT INTO sessions (user_id,device_id,refresh_token_hash,user_session_version,expires_at) VALUES ($1,$2,$3,1,$4)`,
		id, device, v3Proof, expiry)
	exec(`INSERT INTO browser_auth_heads (browser_id,generation,user_id,current_refresh_hash,protocol_epoch) VALUES ($1,$2,$3,$4,3)`,
		v3.BrowserID, v3.BrowserGeneration, id, v3Proof)
	checkCredentials(v3, true)
	withoutEpoch := v3
	withoutEpoch.BrowserEpoch = 0
	checkCredentials(withoutEpoch, false)

	for _, proof := range []struct {
		browser, generation uuid.UUID
		hash                []byte
	}{{browser, generation, next}, {v3.BrowserID, v3.BrowserGeneration, v3Proof}} {
		if _, err := repo.DiscoverBrowserHead(ctx, [][]byte{proof.hash}); !errors.Is(err, application.ErrNoLiveBrowserHead) {
			t.Fatalf("v2 single discovery accepted a proof post-cutover: %v", err)
		}
		if heads, err := repo.DiscoverBrowserCandidates(ctx, [][]byte{proof.hash}); err != nil || len(heads) != 0 {
			t.Fatalf("v2 candidate discovery returned %d heads post-cutover: %v", len(heads), err)
		}
		err := repo.RotateBrowserSession(ctx, proof.browser, proof.generation, proof.hash, staleWrite, expiry, func(user.Session) error {
			t.Error("v2 refresh reached token issuance after cutover")
			return nil
		})
		if !errors.Is(err, application.ErrRefreshToken) {
			t.Fatalf("v2 refresh after cutover: %v", err)
		}
	}
}
