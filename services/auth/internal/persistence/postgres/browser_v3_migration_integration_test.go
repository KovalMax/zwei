package postgres

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func TestBrowserV3OTPPurposeMigrationUpgrade(t *testing.T) {
	raw := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if raw == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL to an isolated PostgreSQL integration database")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, raw)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	schema := pgx.Identifier{"v3_upgrade_" + uuid.NewString()[:8]}.Sanitize()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := conn.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE SCHEMA " + schema)
	defer conn.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE")
	exec("SET search_path TO " + schema)
	exec(`CREATE TABLE schema_migrations(version text PRIMARY KEY);
		CREATE TABLE browser_auth_heads(browser_id uuid PRIMARY KEY,generation uuid,user_id uuid,current_refresh_hash bytea)`)
	migrate := func(name string) {
		t.Helper()
		data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", name))
		if err != nil {
			t.Fatal(err)
		}
		exec(string(data))
	}
	for _, file := range []string{"0047_browser_session_epoch.sql", "0048_browser_cookie_scope_capacity.sql", "0049_browser_cookie_scope_lifecycle.sql"} {
		migrate(file)
	}
	scope, browser, gen, legacyRequest := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	exec(`INSERT INTO browser_cookie_scopes(scope_id,secret_hash) VALUES ($1,decode(repeat('11',32),'hex'))`, scope)
	const reserve = `INSERT INTO browser_cookie_reservations
		(scope_id,request_id,browser_id,generation,purpose,deadline,prior_proof_hash) VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 minute',$6)`
	exec(reserve, scope, legacyRequest, browser, gen, "password", nil)
	expectCheck := func(purpose string, hash any) {
		t.Helper()
		_, err := conn.Exec(ctx, reserve, scope, uuid.New(), browser, gen, purpose, hash)
		var failure *pgconn.PgError
		if !errors.As(err, &failure) || failure.Code != "23514" {
			t.Fatalf("reservation with invalid purpose/proof must fail the check: %v", err)
		}
	}
	expectCheck("otp", nil)
	for range 2 {
		migrate("0050_browser_cookie_otp_reservation_purpose.sql")
	}
	exec(reserve, scope, uuid.New(), browser, gen, "otp", nil)
	expectCheck("otp", make([]byte, 32))
	expectCheck("rotation", nil)
	expectCheck("unknown", nil)
	var epoch int16
	var legacy, validated bool
	err = conn.QueryRow(ctx, `SELECT p.epoch,
		EXISTS(SELECT 1 FROM browser_cookie_reservations WHERE request_id=$1 AND purpose='password'),
		(SELECT convalidated FROM pg_constraint WHERE conrelid='browser_cookie_reservations'::regclass
			AND conname='browser_cookie_reservations_purpose_v3_check')
		FROM browser_session_protocol p WHERE p.singleton`, legacyRequest).Scan(&epoch, &legacy, &validated)
	if err != nil || epoch != 2 || !legacy || !validated {
		t.Fatalf("upgrade changed epoch, lost old debit, or left validation incomplete: %v", err)
	}
}
