package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/email"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/otp"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/password"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/token"
	httptransport "github.com/KovalMax/zwei/services/auth/internal/transport/http"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

type otpIntegrationDispatcher struct {
	mu    sync.Mutex
	codes []string
}

type otpCapturedCode struct{ recipient, code string }
type otpCaptureSender struct{ recipients chan otpCapturedCode }

type otpRejectHandoff struct{}

type otpFailCancelRepo struct {
	application.LoginOTPRepository
	challenge []byte
}

func (r *otpFailCancelRepo) ReserveLoginOTP(ctx context.Context, id, verifier, proof, source, recipient, browser []byte, others ...[]byte) error {
	err := r.LoginOTPRepository.ReserveLoginOTP(ctx, id, verifier, proof, source, recipient, browser, others...)
	if err == nil {
		r.challenge = append([]byte(nil), id...)
	}
	return err
}
func (*otpFailCancelRepo) CancelLoginOTPReservation(context.Context, []byte) error {
	return errors.New("simulated cleanup failure")
}

type otpBlockingSender struct{ started chan struct{} }

func (s otpBlockingSender) SendLoginCode(ctx context.Context, _, _ string) error {
	close(s.started)
	<-ctx.Done()
	return ctx.Err()
}

func (otpRejectHandoff) Reserve() (application.LoginOTPReservation, bool) {
	return otpRejectHandoff{}, true
}
func (otpRejectHandoff) Cancel() {}
func (otpRejectHandoff) Submit(string, string, func(context.Context) (bool, error)) bool {
	return false
}

func (s otpCaptureSender) SendLoginCode(ctx context.Context, recipient, code string) error {
	select {
	case s.recipients <- otpCapturedCode{recipient, code}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (d *otpIntegrationDispatcher) Reserve() (application.LoginOTPReservation, bool) { return d, true }
func (d *otpIntegrationDispatcher) Cancel()                                          {}
func (d *otpIntegrationDispatcher) Submit(_, code string, prepare func(context.Context) (bool, error)) bool {
	deliver, _ := prepare(context.Background())
	if deliver {
		d.mu.Lock()
		d.codes = append(d.codes, code)
		d.mu.Unlock()
	}
	return true
}

func TestLoginOTPPersistenceAtomicity(t *testing.T) {
	url := os.Getenv("ZWEI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set ZWEI_TEST_DATABASE_URL for PostgreSQL integration")
	}
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	schema := pgx.Identifier{"otp_" + uuid.NewString()[:8]}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE")
	if _, err = admin.Exec(ctx, "SET search_path TO "+schema); err != nil {
		t.Fatal(err)
	}
	_, err = admin.Exec(ctx, `CREATE TABLE schema_migrations(version text PRIMARY KEY);
CREATE TABLE users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL DEFAULT (gen_random_uuid()::text || '@example.test'), password_hash text,display_name text NOT NULL DEFAULT '',updated_at timestamptz NOT NULL DEFAULT now(), is_admin boolean NOT NULL DEFAULT false, kyc_status smallint NOT NULL DEFAULT 1, email_verified_at timestamptz, session_version bigint NOT NULL DEFAULT 1);
CREATE TABLE devices(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id), client_device_id text NOT NULL, name text, last_seen_at timestamptz, revoked_at timestamptz, UNIQUE(user_id,client_device_id));
CREATE TABLE sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id), device_id uuid NOT NULL REFERENCES devices(id), refresh_token_hash bytea UNIQUE NOT NULL, user_session_version bigint NOT NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz, last_used_at timestamptz);
CREATE TABLE browser_auth_heads(browser_id uuid PRIMARY KEY, generation uuid NOT NULL, user_id uuid REFERENCES users(id), current_refresh_hash bytea UNIQUE, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE push_subscriptions(user_id uuid NOT NULL, device_id uuid NOT NULL);
CREATE TABLE invitation_codes(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),email text NOT NULL,code_hash bytea NOT NULL,created_by uuid,expires_at timestamptz NOT NULL,redeemed_at timestamptz,revoked_at timestamptz);
CREATE TABLE browser_logout_receipts(receipt_hash bytea PRIMARY KEY,browser_id uuid NOT NULL,generation uuid NOT NULL,user_id uuid NOT NULL,expires_at timestamptz NOT NULL,refresh_hash bytea NOT NULL);`)
	if err != nil {
		t.Fatal(err)
	}
	migration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0031_login_otp.sql"))
	if err != nil {
		t.Fatal(err)
	}
	migrationConnections := make([]*pgx.Conn, 2)
	for i := range migrationConnections {
		migrationConnections[i], err = pgx.Connect(ctx, url)
		if err != nil {
			t.Fatal(err)
		}
		defer migrationConnections[i].Close(ctx)
		if _, err = migrationConnections[i].Exec(ctx, "SET search_path TO "+schema); err != nil {
			t.Fatal(err)
		}
	}
	start := make(chan struct{})
	results := make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) {
			<-start
			_, err := conn.Exec(ctx, string(migration))
			results <- err
		}(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(migration)); err != nil {
		t.Fatalf("migration rerun: %v", err)
	}
	upgrade, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0032_login_otp_fence_upgrade.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(upgrade)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent upgrade: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(upgrade)); err != nil {
		t.Fatalf("upgrade rerun: %v", err)
	}
	decoys, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0033_login_otp_decoys_retention.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(decoys)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent decoy migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(decoys)); err != nil {
		t.Fatalf("decoy migration rerun: %v", err)
	}
	restartMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0034_login_otp_restart.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(restartMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent restart migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(restartMigration)); err != nil {
		t.Fatalf("restart migration rerun: %v", err)
	}
	fenceMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0035_login_otp_authoritative_fence.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(fenceMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent fence migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(fenceMigration)); err != nil {
		t.Fatalf("fence migration rerun: %v", err)
	}
	cursorMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0036_login_otp_reclaim_cursors.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(cursorMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent cursor migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(cursorMigration)); err != nil {
		t.Fatalf("cursor migration rerun: %v", err)
	}
	browserMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0037_login_otp_browser_budget.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(browserMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent browser budget migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(browserMigration)); err != nil {
		t.Fatalf("browser budget migration rerun: %v", err)
	}
	deliveryMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0038_login_otp_delivery_budget.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(deliveryMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent delivery migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(deliveryMigration)); err != nil {
		t.Fatalf("delivery migration rerun: %v", err)
	}
	safetyMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0039_login_otp_upgrade_safety.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(safetyMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent upgrade safety migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(safetyMigration)); err != nil {
		t.Fatalf("upgrade safety migration rerun: %v", err)
	}
	reservationMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0040_login_otp_delivery_reservations.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(reservationMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent reservation migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(reservationMigration)); err != nil {
		t.Fatalf("reservation migration rerun: %v", err)
	}
	recipientMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0041_login_otp_recipient_limits.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(recipientMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent recipient migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(recipientMigration)); err != nil {
		t.Fatalf("recipient migration rerun: %v", err)
	}
	pendingMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0042_login_otp_pending_delivery.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(pendingMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent pending migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(pendingMigration)); err != nil {
		t.Fatalf("pending migration rerun: %v", err)
	}
	recoveryMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0043_login_otp_recovery_budget.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(recoveryMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent recovery migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(recoveryMigration)); err != nil {
		t.Fatalf("recovery migration rerun: %v", err)
	}
	fairMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0044_login_otp_recovery_fairness.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(fairMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent fairness migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(fairMigration)); err != nil {
		t.Fatalf("fairness migration rerun: %v", err)
	}
	cooldownMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0045_login_otp_reservation_cooldowns.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(cooldownMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent cooldown migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(cooldownMigration)); err != nil {
		t.Fatalf("cooldown migration rerun: %v", err)
	}
	legacyGuardMigration, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "migrations", "0046_login_otp_legacy_id_guards.sql"))
	if err != nil {
		t.Fatal(err)
	}
	start = make(chan struct{})
	results = make(chan error, 2)
	for _, conn := range migrationConnections {
		go func(conn *pgx.Conn) { <-start; _, err := conn.Exec(ctx, string(legacyGuardMigration)); results <- err }(conn)
	}
	close(start)
	for range migrationConnections {
		if err := <-results; err != nil {
			t.Fatalf("concurrent legacy guard migration: %v", err)
		}
	}
	if _, err = admin.Exec(ctx, string(legacyGuardMigration)); err != nil {
		t.Fatalf("legacy guard migration rerun: %v", err)
	}
	epochMigration := browserEpochMigration(t)
	if _, err = admin.Exec(ctx, epochMigration); err != nil {
		t.Fatalf("browser session epoch migration: %v", err)
	}
	var freshCooldownCutover int
	if err = admin.QueryRow(ctx, `SELECT count(*) FROM login_otp_cooldown_cutover`).Scan(&freshCooldownCutover); err != nil || freshCooldownCutover != 0 {
		t.Fatal("fresh install unexpectedly paused cooldown cutover")
	}
	var freshCutover int
	if err = admin.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_cutover`).Scan(&freshCutover); err != nil || freshCutover != 0 {
		t.Fatal("fresh empty schema unexpectedly paused OTP")
	}
	var freshWarmup int
	if err = admin.QueryRow(ctx, `SELECT count(*) FROM login_otp_delivery_events`).Scan(&freshWarmup); err != nil || freshWarmup != 0 {
		t.Fatal("fresh migration unexpectedly created warm-up reservations")
	}
	legacySchema := pgx.Identifier{"otp_old_" + uuid.NewString()[:8]}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE SCHEMA "+legacySchema); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(ctx, "DROP SCHEMA "+legacySchema+" CASCADE")
	old, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close(ctx)
	if _, err = old.Exec(ctx, "SET search_path TO "+legacySchema); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `CREATE TABLE schema_migrations(version text PRIMARY KEY);
		CREATE TABLE users(id uuid PRIMARY KEY,session_version bigint NOT NULL);
		CREATE TABLE sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid);
		CREATE TABLE browser_auth_heads(browser_id uuid PRIMARY KEY,generation uuid,user_id uuid,current_refresh_hash bytea);
		CREATE TABLE login_otp_budget_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,operation smallint,source_key bytea,email_key bytea,admitted boolean,occurred_at timestamptz);
		CREATE TABLE login_otp_challenges(challenge_id bytea PRIMARY KEY,user_id uuid NOT NULL,user_session_version bigint NOT NULL,verifier bytea NOT NULL,expires_at timestamptz NOT NULL,redeemed_at timestamptz,attempts smallint NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now());
		INSERT INTO sessions DEFAULT VALUES;
		INSERT INTO login_otp_challenges(challenge_id,user_id,user_session_version,verifier,expires_at) VALUES (decode(repeat('01',32),'hex'),gen_random_uuid(),1,decode(repeat('02',32),'hex'),now()+interval '10 minutes')`); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, string(upgrade)); err != nil {
		t.Fatalf("upgrade old schema: %v", err)
	}
	if _, err = old.Exec(ctx, string(upgrade)); err != nil {
		t.Fatalf("rerun old schema upgrade: %v", err)
	}
	legacyUser, legacyBrowser, legacyGeneration := uuid.New(), uuid.New(), uuid.New()
	legacyID, legacyProof, legacyRefresh := bytes.Repeat([]byte{222}, 32), bytes.Repeat([]byte{223}, 32), bytes.Repeat([]byte{224}, 32)
	legacyChallenge, legacyEmailKey := bytes.Repeat([]byte{225}, 32), bytes.Repeat([]byte{226}, 32)
	if _, err = old.Exec(ctx, `INSERT INTO users(id,session_version) VALUES($1,1)`, legacyUser); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `INSERT INTO sessions(user_id,otp_challenge_id,otp_proof_hash,otp_browser_id,otp_generation) VALUES($1,$2,$3,$4,$5)`, legacyUser, legacyID, legacyProof, legacyBrowser, legacyGeneration); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `INSERT INTO browser_auth_heads(browser_id,generation,user_id,current_refresh_hash) VALUES($1,$2,$3,$4)`, legacyBrowser, legacyGeneration, legacyUser, legacyRefresh); err != nil {
		t.Fatal(err)
	}
	// This is the actual 0031/0032 shape: a proof-bearing challenge and an
	// admitted event with no challenge_id or browser_key columns at all.
	if _, err = old.Exec(ctx, `INSERT INTO login_otp_challenges(challenge_id,user_id,user_session_version,verifier,proof_hash,email_key,expires_at) VALUES($1,$2,1,$3,$4,$5,clock_timestamp()+interval '2 minutes')`, legacyChallenge, legacyUser, bytes.Repeat([]byte{227}, 32), legacyProof, legacyEmailKey); err != nil {
		t.Fatal(err)
	}
	// 0031/0032 IDs were opaque. Exercise past and near-future prefixes in
	// addition to the far-future prefix of legacyChallenge above.
	legacyPast, legacyNear := bytes.Repeat([]byte{201}, 32), bytes.Repeat([]byte{202}, 32)
	binary.BigEndian.PutUint32(legacyPast[:4], uint32(time.Now().Add(-time.Hour).Unix()))
	binary.BigEndian.PutUint32(legacyNear[:4], uint32(time.Now().Add(5*time.Minute).Unix()))
	for _, id := range [][]byte{legacyPast, legacyNear} {
		if _, err = old.Exec(ctx, `INSERT INTO login_otp_challenges(challenge_id,user_id,user_session_version,verifier,proof_hash,email_key,expires_at) VALUES($1,$2,1,$3,$4,$5,clock_timestamp()+interval '2 minutes')`, id, legacyUser, bytes.Repeat([]byte{227}, 32), legacyProof, legacyEmailKey); err != nil {
			t.Fatal(err)
		}
	}
	longVerify, longFence := bytes.Repeat([]byte{203}, 32), bytes.Repeat([]byte{204}, 32)
	for _, id := range [][]byte{longVerify, longFence} {
		if _, err = old.Exec(ctx, `INSERT INTO login_otp_challenges(challenge_id,user_id,user_session_version,verifier,proof_hash,email_key,created_at,expires_at) VALUES($1,$2,1,$3,$4,$5,clock_timestamp()-interval '61 minutes',clock_timestamp()+interval '5 minutes')`, id, legacyUser, bytes.Repeat([]byte{227}, 32), legacyProof, legacyEmailKey); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = old.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,admitted,occurred_at) VALUES(1,$1,$2,true,clock_timestamp())`, bytes.Repeat([]byte{228}, 32), legacyEmailKey); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, string(decoys)); err != nil {
		t.Fatalf("upgrade old schema for decoys: %v", err)
	}
	if _, err = old.Exec(ctx, string(decoys)); err != nil {
		t.Fatalf("rerun old decoy upgrade: %v", err)
	}
	if _, err = old.Exec(ctx, string(restartMigration)); err != nil {
		t.Fatalf("old restart migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(restartMigration)); err != nil {
		t.Fatalf("old restart migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, string(fenceMigration)); err != nil {
		t.Fatalf("old fence migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(fenceMigration)); err != nil {
		t.Fatalf("old fence migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, string(cursorMigration)); err != nil {
		t.Fatalf("old cursor migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(cursorMigration)); err != nil {
		t.Fatalf("old cursor migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, string(browserMigration)); err != nil {
		t.Fatalf("old browser budget migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(browserMigration)); err != nil {
		t.Fatalf("old browser budget migration rerun: %v", err)
	}
	linkedChallenge, linkedBrowser := bytes.Repeat([]byte{219}, 32), bytes.Repeat([]byte{220}, 32)
	if _, err = old.Exec(ctx, `INSERT INTO login_otp_challenges(challenge_id,user_id,user_session_version,verifier,proof_hash,email_key,expires_at) VALUES($1,$2,1,$3,$4,$5,clock_timestamp()+interval '2 minutes')`, linkedChallenge, legacyUser, bytes.Repeat([]byte{227}, 32), legacyProof, legacyEmailKey); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,expires_at,created_at) VALUES($1,$2,$3,$4,clock_timestamp()+interval '2 minutes',clock_timestamp())`, linkedChallenge, legacyProof, bytes.Repeat([]byte{227}, 32), legacyEmailKey); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,admitted,occurred_at,cooldown_granted,challenge_id,browser_key) VALUES(1,$1,$2,true,clock_timestamp(),true,$3,$4)`, bytes.Repeat([]byte{218}, 32), legacyEmailKey, linkedChallenge, linkedBrowser); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, string(deliveryMigration)); err != nil {
		t.Fatalf("old delivery migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(deliveryMigration)); err != nil {
		t.Fatalf("old delivery migration rerun: %v", err)
	}
	var beforeSafety int
	if err = old.QueryRow(ctx, `SELECT count(*) FROM login_otp_delivery_events`).Scan(&beforeSafety); err != nil || beforeSafety != 0 {
		t.Fatal("legacy delivery ledger was not initially empty")
	}
	if _, err = old.Exec(ctx, string(safetyMigration)); err != nil {
		t.Fatalf("old safety migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(safetyMigration)); err != nil {
		t.Fatalf("old safety migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, string(reservationMigration)); err != nil {
		t.Fatalf("old reservation migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(reservationMigration)); err != nil {
		t.Fatalf("old reservation migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, string(recipientMigration)); err != nil {
		t.Fatalf("old recipient migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(pendingMigration)); err != nil {
		t.Fatalf("old pending migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(pendingMigration)); err != nil {
		t.Fatalf("old pending migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, string(recoveryMigration)); err != nil {
		t.Fatalf("old recovery migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(recoveryMigration)); err != nil {
		t.Fatalf("old recovery migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, string(fairMigration)); err != nil {
		t.Fatalf("old fairness migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(fairMigration)); err != nil {
		t.Fatalf("old fairness migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, string(cooldownMigration)); err != nil {
		t.Fatalf("old cooldown migration: %v", err)
	}
	var linkedCooldownBefore, linkedCooldownAfter time.Time
	if err = old.QueryRow(ctx, `SELECT created_at FROM login_otp_reservation_cooldowns WHERE browser_key=$1 AND recipient_key=$2`, linkedBrowser, legacyEmailKey).Scan(&linkedCooldownBefore); err != nil {
		t.Fatalf("legacy active cooldown not backfilled: %v", err)
	}
	var cooldownBefore, cooldownAfter time.Time
	if err = old.QueryRow(ctx, `SELECT not_before FROM login_otp_cooldown_cutover WHERE singleton`).Scan(&cooldownBefore); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, string(cooldownMigration)); err != nil {
		t.Fatalf("old cooldown migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, string(legacyGuardMigration)); err != nil {
		t.Fatalf("old legacy guard migration: %v", err)
	}
	if _, err = old.Exec(ctx, string(legacyGuardMigration)); err != nil {
		t.Fatalf("old legacy guard migration rerun: %v", err)
	}
	if _, err = old.Exec(ctx, epochMigration); err != nil {
		t.Fatalf("old browser session epoch migration: %v", err)
	}
	var guardedCount int
	if err = old.QueryRow(ctx, `SELECT count(*) FROM login_otp_legacy_id_guards`).Scan(&guardedCount); err != nil || guardedCount != 7 {
		t.Fatalf("legacy snapshot count=%d err=%v", guardedCount, err)
	}
	if err = old.QueryRow(ctx, `SELECT created_at FROM login_otp_reservation_cooldowns WHERE browser_key=$1 AND recipient_key=$2`, linkedBrowser, legacyEmailKey).Scan(&linkedCooldownAfter); err != nil || !linkedCooldownAfter.Equal(linkedCooldownBefore) {
		t.Fatal("legacy cooldown backfill was extended by rerun")
	}
	if err = old.QueryRow(ctx, `SELECT not_before FROM login_otp_cooldown_cutover WHERE singleton`).Scan(&cooldownAfter); err != nil || !cooldownAfter.Equal(cooldownBefore) {
		t.Fatal("cooldown migration rerun extended cutover")
	}
	var legacySettled bool
	if err = old.QueryRow(ctx, `SELECT delivery_pending_until IS NULL FROM login_otp_challenges WHERE challenge_id=$1`, linkedChallenge).Scan(&legacySettled); err != nil || !legacySettled {
		t.Fatal("legacy active challenge must remain settled")
	}
	var cutoverBefore, cutoverAfter time.Time
	if err = old.QueryRow(ctx, `SELECT not_before FROM login_otp_recipient_cutover WHERE singleton`).Scan(&cutoverBefore); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, string(recipientMigration)); err != nil {
		t.Fatalf("old recipient migration rerun: %v", err)
	}
	if err = old.QueryRow(ctx, `SELECT not_before FROM login_otp_recipient_cutover WHERE singleton`).Scan(&cutoverAfter); err != nil || !cutoverAfter.Equal(cutoverBefore) {
		t.Fatal("recipient migration rerun extended the cutover")
	}
	var warmup int
	if err = old.QueryRow(ctx, `SELECT count(*) FROM login_otp_delivery_events`).Scan(&warmup); err != nil || warmup != 24 {
		t.Fatalf("legacy delivery warm-up count=%d err=%v", warmup, err)
	}
	var legacyChallenges, legacySessions int
	if err = old.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_challenges), (SELECT count(*) FROM sessions)`).Scan(&legacyChallenges, &legacySessions); err != nil || legacyChallenges != 6 || legacySessions != 2 {
		t.Fatalf("upgrade retained unsafe challenges or changed sessions: %v", err)
	}
	var legacyMarked, legacyInfinite bool
	if err = old.QueryRow(ctx, `SELECT otp_fence_id=$2,otp_access_cleanup_after='infinity'::timestamptz FROM browser_auth_heads WHERE browser_id=$1`, legacyBrowser, legacyID).Scan(&legacyMarked, &legacyInfinite); err != nil || !legacyMarked || !legacyInfinite {
		t.Fatal("legacy head was not safely backfilled")
	}
	legacyIdentity := sharedauth.Identity{UserID: legacyUser, SessionVersion: 1, DeviceID: "legacy-device", BrowserID: legacyBrowser, BrowserGeneration: legacyGeneration}
	if err = sharedauth.NewSessionValidator(old, nil).Validate(ctx, legacyIdentity, true); err != nil {
		t.Fatal("legacy active head failed after marker migration")
	}
	var unlinked bool
	if err = old.QueryRow(ctx, `SELECT challenge_id IS NULL FROM login_otp_budget_events WHERE operation=1 AND admitted AND browser_key IS NULL LIMIT 1`).Scan(&unlinked); err != nil || !unlinked {
		t.Fatal("legacy event unexpectedly had a challenge link")
	}
	var proofPreserved bool
	if err = old.QueryRow(ctx, `SELECT c.proof_hash=f.proof_hash AND c.verifier=f.verifier FROM login_otp_challenges c JOIN login_otp_fence_records f USING(challenge_id) WHERE c.challenge_id=$1`, legacyChallenge).Scan(&proofPreserved); err != nil || !proofPreserved {
		t.Fatal("legacy proof-bearing challenge was not preserved")
	}
	var linkedBackfilled bool
	if err = old.QueryRow(ctx, `SELECT browser_key=$2 FROM login_otp_challenges WHERE challenge_id=$1`, linkedChallenge, linkedBrowser).Scan(&linkedBackfilled); err != nil || !linkedBackfilled {
		t.Fatal("linked browser key was not backfilled")
	}
	oldCfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	oldCfg.ConnConfig.RuntimeParams["search_path"] = legacySchema
	oldPool, err := pgxpool.NewWithConfig(ctx, oldCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer oldPool.Close()
	oldRepo := NewRepository(oldPool, nil)
	for i, id := range [][]byte{legacyChallenge, legacyPast, legacyNear} {
		retry, err := oldRepo.RestartLoginOTP(ctx, id, bytes.Repeat([]byte{byte(180 + i)}, 32))
		if !errors.Is(err, application.ErrLoginOTPNotExpired) || retry < 1 {
			t.Fatalf("legacy active opaque prefix %d: retry=%d err=%v", i, retry, err)
		}
	}
	// Even if an old marker disappeared early, its snapshotted actual expiry
	// still prevents restart from claiming a live opaque challenge is safe.
	if _, err = old.Exec(ctx, `DELETE FROM login_otp_fence_records WHERE challenge_id=$1`, legacyPast); err != nil {
		t.Fatal(err)
	}
	if retry, err := oldRepo.RestartLoginOTP(ctx, legacyPast, bytes.Repeat([]byte{189}, 32)); !errors.Is(err, application.ErrLoginOTPNotExpired) || retry < 1 {
		t.Fatalf("removed active legacy marker: retry=%d err=%v", retry, err)
	}
	if _, err = old.Exec(ctx, `INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,expires_at,created_at,attempts,fenced_at) SELECT challenge_id,proof_hash,verifier,email_key,expires_at,created_at,attempts,fenced_at FROM login_otp_challenges WHERE challenge_id=$1`, legacyPast); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_fence_records SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=ANY($1::bytea[])`, [][]byte{legacyPast, legacyNear}); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=ANY($1::bytea[])`, [][]byte{legacyPast, legacyNear}); err != nil {
		t.Fatal(err)
	}
	for _, id := range [][]byte{legacyPast, legacyNear} {
		hash := sha256.Sum256(id)
		if _, err = old.Exec(ctx, `UPDATE login_otp_legacy_id_guards SET actual_expires_at=clock_timestamp()-interval '1 second' WHERE challenge_hash=$1`, hash[:]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = oldRepo.RestartLoginOTP(ctx, legacyPast, bytes.Repeat([]byte{183}, 32)); err != nil {
		t.Fatalf("legacy past restart: %v", err)
	}
	cutoverID := bytes.Repeat([]byte{217}, 32)
	binary.BigEndian.PutUint32(cutoverID[:4], uint32(time.Now().Add(10*time.Minute).Unix()))
	err = oldRepo.ReserveLoginOTP(ctx, cutoverID, bytes.Repeat([]byte{216}, 32), bytes.Repeat([]byte{215}, 32), bytes.Repeat([]byte{214}, 32), bytes.Repeat([]byte{213}, 32), bytes.Repeat([]byte{212}, 32))
	var cutoverDelay *application.LoginOTPRetryAfterError
	if !errors.As(err, &cutoverDelay) || cutoverDelay.Seconds < 3500 {
		t.Fatalf("legacy recipient cutover did not pause uniformly: %v", err)
	}
	var longChallenges, longMarkers int
	if err = old.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_challenges WHERE challenge_id=ANY($1::bytea[])),(SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=ANY($1::bytea[]))`, [][]byte{longVerify, longFence}).Scan(&longChallenges, &longMarkers); err != nil || longChallenges != 2 || longMarkers != 2 {
		t.Fatalf("unexpired old credentials reclaimed: challenges=%d markers=%d err=%v", longChallenges, longMarkers, err)
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_recipient_cutover SET not_before=clock_timestamp()-interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	err = oldRepo.ReserveLoginOTP(ctx, cutoverID, bytes.Repeat([]byte{216}, 32), bytes.Repeat([]byte{215}, 32), bytes.Repeat([]byte{211}, 32), bytes.Repeat([]byte{213}, 32), bytes.Repeat([]byte{212}, 32))
	var cooldownDelay *application.LoginOTPRetryAfterError
	if !errors.As(err, &cooldownDelay) || cooldownDelay.Seconds < 590 || cooldownDelay.Seconds > 600 {
		t.Fatalf("legacy cooldown cutover did not pause uniformly: %v", err)
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_cooldown_cutover SET not_before=clock_timestamp()-interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	// Complete only the surrounding old-schema tables required by the actual
	// session repository; the credentials themselves were inserted before 0035.
	if _, err = old.Exec(ctx, `ALTER TABLE users ADD COLUMN is_admin boolean NOT NULL DEFAULT false, ADD COLUMN kyc_status smallint NOT NULL DEFAULT 1, ADD COLUMN email_verified_at timestamptz;
		UPDATE users SET email_verified_at=clock_timestamp();
		ALTER TABLE sessions ADD COLUMN device_id uuid, ADD COLUMN refresh_token_hash bytea UNIQUE, ADD COLUMN user_session_version bigint, ADD COLUMN expires_at timestamptz, ADD COLUMN revoked_at timestamptz, ADD COLUMN last_used_at timestamptz;
		ALTER TABLE browser_auth_heads ADD COLUMN updated_at timestamptz NOT NULL DEFAULT clock_timestamp();
		CREATE TABLE devices(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid NOT NULL,client_device_id text NOT NULL,name text,last_seen_at timestamptz,revoked_at timestamptz,UNIQUE(user_id,client_device_id))`); err != nil {
		t.Fatal(err)
	}
	oldRepo.ConfigureOTPAccessLifetime(time.Minute)
	legacyParams := application.RedeemLoginOTPParams{ChallengeID: longVerify, Verifier: bytes.Repeat([]byte{227}, 32), ProofHash: legacyProof, SourceKey: bytes.Repeat([]byte{181}, 32), ClientDeviceID: "legacy-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{182}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
	if err = oldRepo.RedeemLoginOTP(ctx, legacyParams, func(user.Session) error { return nil }); err != nil {
		t.Fatalf("unexpired old challenge could not verify: %v", err)
	}
	if err = oldRepo.ReclaimLoginOTP(ctx); err != nil {
		t.Fatalf("old active marker reclamation: %v", err)
	}
	var longHead bool
	if err = old.QueryRow(ctx, `SELECT otp_fence_id=$2 AND current_refresh_hash=$3 FROM browser_auth_heads WHERE browser_id=$1`, legacyParams.Browser, longVerify, legacyParams.RefreshHash).Scan(&longHead); err != nil || !longHead {
		t.Fatal("reclamation detached an unexpired legacy proof")
	}
	if err = oldRepo.FenceLoginOTP(ctx, longVerify, legacyProof, bytes.Repeat([]byte{183}, 32)); err != nil {
		t.Fatalf("old redeemed proof could not fence before actual expiry: %v", err)
	}
	if err = oldRepo.FenceLoginOTP(ctx, longFence, legacyProof, bytes.Repeat([]byte{184}, 32)); err != nil {
		t.Fatalf("old unredeemed proof could not fence before actual expiry: %v", err)
	}
	identity := sharedauth.Identity{UserID: legacyUser, SessionVersion: 1, DeviceID: "legacy-device", BrowserID: legacyParams.Browser, BrowserGeneration: legacyParams.Generation}
	if err = sharedauth.NewSessionValidator(oldPool, nil).Validate(ctx, identity, true); !errors.Is(err, sharedauth.ErrSessionInvalid) {
		t.Fatal("legacy fenced session remained valid")
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=ANY($1::bytea[])`, [][]byte{longVerify, longFence}); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_fence_records SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=ANY($1::bytea[])`, [][]byte{longVerify, longFence}); err != nil {
		t.Fatal(err)
	}
	if err = oldRepo.ReclaimLoginOTP(ctx); err != nil {
		t.Fatalf("expired old marker reclamation: %v", err)
	}
	if err = oldRepo.ReclaimLoginOTP(ctx); err != nil {
		t.Fatalf("expired old marker cursor wrap: %v", err)
	}
	if _, err = oldRepo.admitLoginOTPVerificationSource(ctx, bytes.Repeat([]byte{185}, 32), longFence); err != nil {
		t.Fatal(err)
	}
	if err = old.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_challenges WHERE challenge_id=ANY($1::bytea[])),(SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=ANY($1::bytea[]))`, [][]byte{longVerify, longFence}).Scan(&longChallenges, &longMarkers); err != nil || longChallenges != 0 || longMarkers != 0 {
		t.Fatalf("expired old credentials not reclaimed: challenges=%d markers=%d err=%v", longChallenges, longMarkers, err)
	}
	warmupTx, err := oldPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	capacity, err := lockLoginOTPDeliveryCapacity(ctx, warmupTx)
	if err != nil || capacity {
		t.Fatalf("legacy delivery warm-up did not fail closed: %v", err)
	}
	if err = warmupTx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_delivery_events SET occurred_at=clock_timestamp()-interval '61 seconds'`); err != nil {
		t.Fatal(err)
	}
	legacyCandidate := bytes.Repeat([]byte{229}, 32)
	binary.BigEndian.PutUint32(legacyCandidate[:4], uint32(time.Now().Add(10*time.Minute).Unix()))
	for i := 0; i < 2; i++ {
		err = oldRepo.ReserveLoginOTP(ctx, legacyCandidate, bytes.Repeat([]byte{230}, 32), bytes.Repeat([]byte{231}, 32), bytes.Repeat([]byte{byte(232 + i)}, 32), bytes.Repeat([]byte{byte(234 + i)}, 32), bytes.Repeat([]byte{byte(236 + i)}, 32))
		var delay *application.LoginOTPRetryAfterError
		if !errors.As(err, &delay) || delay.Seconds < 1 {
			t.Fatalf("unlinked legacy challenge did not pause uniformly: %v", err)
		}
	}
	if err = oldRepo.FenceLoginOTP(ctx, legacyChallenge, legacyProof, bytes.Repeat([]byte{238}, 32)); err != nil {
		t.Fatalf("legacy fence: %v", err)
	}
	if err = oldRepo.ReserveLoginOTP(ctx, legacyCandidate, bytes.Repeat([]byte{230}, 32), bytes.Repeat([]byte{231}, 32), bytes.Repeat([]byte{239}, 32), bytes.Repeat([]byte{240}, 32), bytes.Repeat([]byte{241}, 32)); err != nil {
		t.Fatalf("issuance did not resume after legacy fence: %v", err)
	}
	// An old row's age must not make live credentials expendable at capacity.
	// Expiring a bounded page then makes progress without raising the cap.
	if _, err = oldRepo.admitLoginOTPVerificationSource(ctx, bytes.Repeat([]byte{162}, 32), legacyCandidate); err != nil {
		t.Fatal(err)
	}
	fillBrowser := bytes.Repeat([]byte{163}, 32)
	if _, err = old.Exec(ctx, `INSERT INTO login_otp_challenges(challenge_id,user_id,user_session_version,verifier,proof_hash,email_key,browser_key,created_at,expires_at) SELECT pg_catalog.sha256(convert_to('legacy-capacity-'||n::text,'UTF8')),$1,1,$2,$3,$4,$5,clock_timestamp()-interval '61 minutes',clock_timestamp()+interval '5 minutes' FROM generate_series(1,GREATEST(0,2048-(SELECT count(*)::integer FROM login_otp_challenges))) n`, legacyUser, bytes.Repeat([]byte{227}, 32), legacyProof, legacyEmailKey, fillBrowser); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,created_at,expires_at) SELECT challenge_id,proof_hash,verifier,email_key,created_at,expires_at FROM login_otp_challenges WHERE browser_key=$1`, fillBrowser); err != nil {
		t.Fatal(err)
	}
	capacityID := bytes.Repeat([]byte{164}, 32)
	binary.BigEndian.PutUint32(capacityID[:4], uint32(time.Now().Add(10*time.Minute).Unix()))
	if err = oldRepo.ReserveLoginOTP(ctx, capacityID, bytes.Repeat([]byte{165}, 32), bytes.Repeat([]byte{166}, 32), bytes.Repeat([]byte{167}, 32), bytes.Repeat([]byte{168}, 32), bytes.Repeat([]byte{169}, 32)); !errors.Is(err, application.ErrLoginOTPUnavailable) {
		t.Fatalf("live legacy capacity did not fail closed: %v", err)
	}
	var fullCount int
	if err = old.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges`).Scan(&fullCount); err != nil || fullCount != 2048 {
		t.Fatalf("live credentials were reclaimed at capacity: %d %v", fullCount, err)
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_fence_records SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id IN (SELECT challenge_id FROM login_otp_challenges WHERE browser_key=$1 ORDER BY challenge_id LIMIT 256)`, fillBrowser); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id IN (SELECT challenge_id FROM login_otp_challenges WHERE browser_key=$1 ORDER BY challenge_id LIMIT 256)`, fillBrowser); err != nil {
		t.Fatal(err)
	}
	if err = oldRepo.ReserveLoginOTP(ctx, capacityID, bytes.Repeat([]byte{165}, 32), bytes.Repeat([]byte{166}, 32), bytes.Repeat([]byte{170}, 32), bytes.Repeat([]byte{168}, 32), bytes.Repeat([]byte{169}, 32)); err != nil {
		t.Fatalf("expired legacy capacity did not reclaim: %v", err)
	}
	if _, err = old.Exec(ctx, `DELETE FROM login_otp_fence_records WHERE challenge_id IN (SELECT challenge_id FROM login_otp_challenges WHERE browser_key=$1)`, fillBrowser); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `DELETE FROM login_otp_challenges WHERE browser_key=$1`, fillBrowser); err != nil {
		t.Fatal(err)
	}
	// Race restart against a new-style reservation of a known opaque ID. The
	// existing marker or restart barrier must always prevent reallocation.
	startRace := make(chan struct{})
	restartResult := make(chan error, 1)
	reserveResult := make(chan error, 1)
	go func() {
		<-startRace
		_, err := oldRepo.RestartLoginOTP(ctx, legacyNear, bytes.Repeat([]byte{184}, 32))
		restartResult <- err
	}()
	go func() {
		<-startRace
		reserveResult <- oldRepo.ReserveLoginOTP(ctx, legacyNear, bytes.Repeat([]byte{230}, 32), bytes.Repeat([]byte{231}, 32), bytes.Repeat([]byte{185}, 32), bytes.Repeat([]byte{186}, 32), bytes.Repeat([]byte{187}, 32))
	}()
	close(startRace)
	if err := <-restartResult; err != nil {
		t.Fatalf("legacy concurrent restart: %v", err)
	}
	if err := <-reserveResult; err == nil {
		t.Fatal("legacy opaque ID was reallocated")
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_fence_records SET expires_at=clock_timestamp()-interval '1 second',created_at=clock_timestamp()-interval '61 minutes' WHERE challenge_id=ANY($1::bytea[])`, [][]byte{legacyPast, legacyNear, legacyChallenge}); err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, legacyChallenge); err != nil {
		t.Fatal(err)
	}
	futureHash := sha256.Sum256(legacyChallenge)
	if _, err = old.Exec(ctx, `UPDATE login_otp_legacy_id_guards SET actual_expires_at=clock_timestamp()-interval '1 second' WHERE challenge_hash=$1`, futureHash[:]); err != nil {
		t.Fatal(err)
	}
	if _, err = oldRepo.RestartLoginOTP(ctx, legacyChallenge, bytes.Repeat([]byte{188}, 32)); err != nil {
		t.Fatalf("legacy future-prefix restart after actual expiry: %v", err)
	}
	// An immutable, bounded upgrade guard must permit reclamation of expired
	// opaque markers, including IDs whose random prefix resembles a future date.
	cleanupCandidate := bytes.Repeat([]byte{189}, 32)
	binary.BigEndian.PutUint32(cleanupCandidate[:4], uint32(time.Now().Add(10*time.Minute).Unix()))
	if err = oldRepo.ReserveLoginOTP(ctx, cleanupCandidate, bytes.Repeat([]byte{190}, 32), bytes.Repeat([]byte{191}, 32), bytes.Repeat([]byte{192}, 32), bytes.Repeat([]byte{193}, 32), bytes.Repeat([]byte{194}, 32)); err != nil {
		t.Fatalf("legacy cleanup trigger: %v", err)
	}
	var pastMarkers, futureMarkers int
	if err = old.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$1),(SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$2)`, legacyPast, legacyChallenge).Scan(&pastMarkers, &futureMarkers); err != nil || pastMarkers != 0 || futureMarkers != 0 {
		t.Fatalf("legacy marker cleanup past=%d future=%d err=%v", pastMarkers, futureMarkers, err)
	}
	if _, err = oldRepo.RestartLoginOTP(ctx, legacyPast, bytes.Repeat([]byte{195}, 32)); err != nil {
		t.Fatalf("past-prefix restart after marker cleanup: %v", err)
	}
	if _, err = oldRepo.RestartLoginOTP(ctx, legacyChallenge, bytes.Repeat([]byte{196}, 32)); err != nil {
		t.Fatalf("future-prefix restart after marker cleanup: %v", err)
	}
	if _, err = oldRepo.RestartLoginOTP(ctx, legacyNear, bytes.Repeat([]byte{197}, 32)); err != nil {
		t.Fatalf("near-prefix restart after marker cleanup: %v", err)
	}
	if err = oldRepo.ReserveLoginOTP(ctx, legacyNear, bytes.Repeat([]byte{190}, 32), bytes.Repeat([]byte{191}, 32), bytes.Repeat([]byte{196}, 32), bytes.Repeat([]byte{197}, 32), bytes.Repeat([]byte{198}, 32)); !errors.Is(err, application.ErrLoginOTPInvalid) {
		t.Fatalf("guarded legacy near-future ID reallocated: %v", err)
	}
	if err = oldRepo.ReserveLoginOTP(ctx, legacyPast, bytes.Repeat([]byte{190}, 32), bytes.Repeat([]byte{191}, 32), bytes.Repeat([]byte{196}, 32), bytes.Repeat([]byte{197}, 32), bytes.Repeat([]byte{198}, 32)); !errors.Is(err, application.ErrInvalidInput) {
		t.Fatalf("past opaque ID reallocated: %v", err)
	}
	unknown := bytes.Repeat([]byte{199}, 32)
	binary.BigEndian.PutUint32(unknown[:4], uint32(time.Now().Add(time.Hour).Unix()))
	if _, err = oldRepo.RestartLoginOTP(ctx, unknown, bytes.Repeat([]byte{200}, 32)); !errors.Is(err, application.ErrInvalidInput) {
		t.Fatalf("unknown far-future ID did not fail closed: %v", err)
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	cfg.ConnConfig.RuntimeParams["application_name"] = "otp-lock-integration"
	// This subtest holds two account rows while two independent OTP operations
	// wait on them and other work verifies admission/fencing. Leave headroom so
	// pool acquisition cannot mask the PostgreSQL lock behavior under -race.
	cfg.MaxConns = 8
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	repo := NewRepository(pool, nil)
	repo.ConfigureOTPAccessLifetime(time.Minute)
	testDeadline := uint32(time.Now().Add(10 * time.Minute).Unix())
	challengeFor := func(n byte) []byte {
		b := bytes.Repeat([]byte{n}, 32)
		binary.BigEndian.PutUint32(b[:4], testDeadline)
		return b
	}
	proofHash := bytes.Repeat([]byte{24}, 32)
	account := func(id uuid.UUID) (string, [32]byte) {
		t.Helper()
		var email string
		if err := pool.QueryRow(ctx, `SELECT email FROM users WHERE id=$1`, id).Scan(&email); err != nil {
			t.Fatal(err)
		}
		return email, sha256.Sum256([]byte(email))
	}
	// Other cases exercise credential mutation independently of the issuance
	// cooldown. Budget behavior is covered in its own subtests below.
	store := func(id uuid.UUID, challenge, verifier []byte) error {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events WHERE operation=1`); err != nil {
			return err
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_delivery_events`); err != nil {
			return err
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_recipient_events WHERE operation=1`); err != nil {
			return err
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_reservation_cooldowns`); err != nil {
			return err
		}
		source := sha256.Sum256([]byte(uuid.NewString()))
		email, emailKey := account(id)
		browser := sha256.Sum256([]byte(uuid.NewString()))
		return repo.StoreLoginOTPChallenge(ctx, id, email, challenge, verifier, proofHash, source[:], emailKey[:], browser[:])
	}
	syncExpiry := func(id []byte) {
		t.Helper()
		if _, err := pool.Exec(ctx, `UPDATE login_otp_fence_records f SET expires_at=c.expires_at FROM login_otp_challenges c WHERE f.challenge_id=c.challenge_id AND f.challenge_id=$1`, id); err != nil {
			t.Fatal(err)
		}
	}
	expirePublicCooldown := func(browser, recipient []byte) {
		t.Helper()
		if _, err := pool.Exec(ctx, `UPDATE login_otp_reservation_cooldowns SET created_at=clock_timestamp()-interval '601 seconds' WHERE browser_key=$1 AND recipient_key=$2`, browser, recipient); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_budget_events SET occurred_at=clock_timestamp()-interval '601 seconds' WHERE operation=1 AND browser_key=$1 AND email_key=$2 AND cooldown_granted`, browser, recipient); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().UTC()
	var id uuid.UUID
	if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	challenge := challengeFor(1)
	verifier := bytes.Repeat([]byte{2}, 32)
	if err = store(id, challenge, verifier); err != nil {
		t.Fatal(err)
	}
	params := application.RedeemLoginOTPParams{
		ChallengeID: challenge, Verifier: verifier, ClientDeviceID: "device-123456", DeviceName: "test",
		SourceKey: bytes.Repeat([]byte{22}, 32),
		ProofHash: proofHash,
		Browser:   uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{3}, 32),
		RefreshExpiresAt: now.Add(time.Hour),
	}
	failIssue := errors.New("issuance failed")
	if err := repo.RedeemLoginOTP(ctx, params, func(user.Session) error { return failIssue }); !errors.Is(err, failIssue) {
		t.Fatalf("issuance rollback: %v", err)
	}
	var redeemed *time.Time
	if err := pool.QueryRow(ctx, `SELECT redeemed_at FROM login_otp_challenges WHERE challenge_id=$1`, challenge).Scan(&redeemed); err != nil || redeemed != nil {
		t.Fatal("failed issuance consumed challenge")
	}
	wrong := params
	wrong.Verifier = bytes.Repeat([]byte{9}, 32)
	wrongIssued := atomic.Bool{}
	if err := repo.RedeemLoginOTP(ctx, wrong, func(user.Session) error { wrongIssued.Store(true); return nil }); !errors.Is(err, application.ErrLoginOTPWrongCode) || wrongIssued.Load() {
		t.Fatalf("wrong verifier: %v", err)
	}
	var attempts int
	if err := pool.QueryRow(ctx, `SELECT attempts FROM login_otp_fence_records WHERE challenge_id=$1`, challenge).Scan(&attempts); err != nil || attempts != 1 {
		t.Fatal("wrong verifier did not persist attempt")
	}
	var successes, failures atomic.Int32
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := repo.RedeemLoginOTP(ctx, params, func(user.Session) error { return nil })
			if err == nil {
				successes.Add(1)
			} else if errors.Is(err, application.ErrLoginOTPInvalid) {
				failures.Add(1)
			} else {
				t.Errorf("redeem: %v", err)
			}
		}()
	}
	wg.Wait()
	if successes.Load() != 1 || failures.Load() != 1 {
		t.Fatalf("concurrent outcomes success=%d rejected=%d", successes.Load(), failures.Load())
	}
	var sessions, heads int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM sessions), (SELECT count(*) FROM browser_auth_heads)`).Scan(&sessions, &heads); err != nil || sessions != 1 || heads != 1 {
		t.Fatal("incorrect session/head count")
	}
	// Eligibility is checked under the user lock both at issuance and redemption.
	second := challengeFor(4)
	if err := store(id, second, verifier); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE users SET is_admin=true WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	params.ChallengeID = second
	if err := repo.RedeemLoginOTP(ctx, params, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPInvalid) {
		t.Fatalf("administrator redemption: %v", err)
	}
	if err := store(id, challengeFor(5), verifier); !errors.Is(err, application.ErrLoginOTPInvalid) {
		t.Fatalf("administrator issuance: %v", err)
	}

	var nextUser uuid.UUID
	if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&nextUser); err != nil {
		t.Fatal(err)
	}
	nextChallenge := challengeFor(6)
	if err := store(nextUser, nextChallenge, verifier); err != nil {
		t.Fatal(err)
	}
	// Match a known raw cookie to the previously created head.
	oldToken := "existing-refresh-token"
	oldHash := sha256.Sum256([]byte(oldToken))
	if _, err := pool.Exec(ctx, `UPDATE sessions SET refresh_token_hash=$1 WHERE user_id=$2`, oldHash[:], id); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE browser_auth_heads SET current_refresh_hash=$1 WHERE browser_id=$2`, oldHash[:], params.Browser); err != nil {
		t.Fatal(err)
	}
	next := params
	next.ChallengeID = nextChallenge
	next.Current = &application.BrowserCredential{BrowserID: params.Browser, Generation: params.Generation, RefreshToken: oldToken}
	next.Generation = uuid.New()
	next.RefreshHash = bytes.Repeat([]byte{7}, 32)
	var oldDevice uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT device_id FROM sessions WHERE refresh_token_hash=$1`, oldHash[:]).Scan(&oldDevice); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO push_subscriptions(user_id,device_id) VALUES($1,$2)`, id, oldDevice); err != nil {
		t.Fatal(err)
	}
	var callback atomic.Bool
	if err := repo.RedeemLoginOTP(ctx, next, func(user.Session) error { callback.Store(true); return nil }); !errors.Is(err, application.ErrInvalidInput) || callback.Load() {
		t.Fatalf("OTP replacement was not rejected before mutation: %v", err)
	}
	var unchangedOwner uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT user_id FROM browser_auth_heads WHERE browser_id=$1 AND generation=$2`, params.Browser, params.Generation).Scan(&unchangedOwner); err != nil || unchangedOwner != id {
		t.Fatal("failed replacement changed existing head")
	}
	next.Current = nil
	next.Browser = uuid.New()
	if err := repo.RedeemLoginOTP(ctx, next, func(user.Session) error { return failIssue }); !errors.Is(err, failIssue) {
		t.Fatalf("independent issuance rollback: %v", err)
	}
	if err := repo.RedeemLoginOTP(ctx, next, func(user.Session) error { return nil }); err != nil {
		t.Fatalf("independent browser session: %v", err)
	}
	var headOwner uuid.UUID
	var oldRevoked bool
	if err := pool.QueryRow(ctx, `SELECT user_id FROM browser_auth_heads WHERE browser_id=$1 AND generation=$2`, next.Browser, next.Generation).Scan(&headOwner); err != nil || headOwner != nextUser {
		t.Fatal("replacement did not update existing browser head")
	}
	var oldPush int
	if err := pool.QueryRow(ctx, `SELECT revoked_at IS NOT NULL,(SELECT count(*) FROM push_subscriptions WHERE user_id=$2 AND device_id=$3) FROM sessions WHERE refresh_token_hash=$1`, oldHash[:], id, oldDevice).Scan(&oldRevoked, &oldPush); err != nil || oldRevoked || oldPush != 1 {
		t.Fatal("independent OTP affected the old session or push subscription")
	}
	exhausted := challengeFor(8)
	if err := store(nextUser, exhausted, verifier); err != nil {
		t.Fatal(err)
	}
	next.Current = nil
	next.ChallengeID = exhausted
	next.Verifier = bytes.Repeat([]byte{9}, 32)
	for range 5 {
		if err := repo.RedeemLoginOTP(ctx, next, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPWrongCode) {
			t.Fatalf("wrong verifier attempt: %v", err)
		}
	}
	next.Verifier = verifier
	if err := repo.RedeemLoginOTP(ctx, next, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPInvalid) {
		t.Fatalf("exhausted challenge: %v", err)
	}
	expired := challengeFor(10)
	if err := store(nextUser, expired, verifier); err != nil {
		t.Fatal(err)
	}
	next.ChallengeID = expired
	if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp() WHERE challenge_id=$1`, expired); err != nil {
		t.Fatal(err)
	}
	syncExpiry(expired)
	if err := repo.RedeemLoginOTP(ctx, next, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPInvalid) {
		t.Fatalf("expired challenge: %v", err)
	}
	// The remaining lifecycle checks are independent of recipient exhaustion.
	if _, err := pool.Exec(ctx, `DELETE FROM login_otp_recipient_events WHERE operation=2`); err != nil {
		t.Fatal(err)
	}
	versioned := challengeFor(12)
	if err := store(nextUser, versioned, verifier); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE users SET kyc_status=3,session_version=session_version+1 WHERE id=$1`, nextUser); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE users SET kyc_status=1 WHERE id=$1`, nextUser); err != nil {
		t.Fatal(err)
	}
	next.ChallengeID = versioned
	if err := repo.RedeemLoginOTP(ctx, next, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPInvalid) {
		t.Fatalf("block/unblock must invalidate old challenge: %v", err)
	}
	waiting := challengeFor(13)
	if err := store(nextUser, waiting, verifier); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()+interval '500 milliseconds' WHERE challenge_id=$1`, waiting); err != nil {
		t.Fatal(err)
	}
	syncExpiry(waiting)
	lock, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback(ctx)
	if _, err := lock.Exec(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, nextUser); err != nil {
		t.Fatal(err)
	}
	next.ChallengeID = waiting
	waitResult := make(chan error, 1)
	go func() { waitResult <- repo.RedeemLoginOTP(ctx, next, func(user.Session) error { return nil }) }()
	// Confirm that redemption is waiting on the user lock before allowing the
	// challenge to expire, rather than merely scheduling it after expiration.
	deadline := time.Now().Add(3 * time.Second)
	for {
		var blocked bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%SELECT id,session_version,NOT is_admin%')`).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if blocked {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("redemption did not wait for user lock")
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(600 * time.Millisecond)
	if err := lock.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-waitResult; !errors.Is(err, application.ErrLoginOTPInvalid) {
		t.Fatalf("challenge expired while waiting for lock: %v", err)
	}
	for i, update := range []string{
		`UPDATE users SET kyc_status=3 WHERE id=$1`,
		`UPDATE users SET kyc_status=1,email_verified_at=NULL WHERE id=$1`,
	} {
		if _, err := pool.Exec(ctx, update, nextUser); err != nil {
			t.Fatal(err)
		}
		if err := store(nextUser, challengeFor(byte(11+i*90)), verifier); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("ineligible account issuance: %v", err)
		}
	}

	t.Run("challenge deadline uses database time across skew boundaries", func(t *testing.T) {
		for _, tc := range []struct {
			skew    time.Duration
			allowed bool
		}{{-4*time.Minute - 59*time.Second, true}, {4*time.Minute + 59*time.Second, true}, {-5*time.Minute - 5*time.Second, false}, {5*time.Minute + 5*time.Second, false}} {
			var dbNow time.Time
			if err := pool.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&dbNow); err != nil {
				t.Fatal(err)
			}
			deadline, err := repo.LoginOTPDeadline(ctx, dbNow.Add(tc.skew))
			if tc.allowed {
				if err != nil || deadline.Sub(dbNow) < 9*time.Minute+59*time.Second || deadline.Sub(dbNow) > 10*time.Minute+time.Second {
					t.Fatalf("database deadline skew=%v err=%v", tc.skew, err)
				}
			} else if !errors.Is(err, application.ErrLoginOTPUnavailable) {
				t.Fatalf("out-of-bound skew=%v err=%v", tc.skew, err)
			}
		}
	})

	t.Run("shared rolling budgets", func(t *testing.T) {
		key := func() []byte {
			sum := sha256.Sum256([]byte(uuid.NewString()))
			return sum[:]
		}
		reset := func() {
			t.Helper()
			if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
				t.Fatal(err)
			}
		}
		request := func(source, email, browser []byte) error {
			id := key()
			binary.BigEndian.PutUint32(id[:4], testDeadline)
			return repo.ReserveLoginOTP(ctx, id, verifier, proofHash, source, email, browser)
		}
		source := key()
		for i := 0; i < 7; i++ {
			err := request(source, key(), key())
			if i < 6 && err != nil || i == 6 && !errors.Is(err, application.ErrLoginOTPSourceLimited) {
				t.Fatalf("source request limit at %d: %v", i, err)
			}
		}
		reset()
		browser := key()
		for i := 0; i < 3; i++ {
			if err := request(key(), key(), browser); err != nil {
				t.Fatalf("browser issuance %d: %v", i, err)
			}
			if _, err := pool.Exec(ctx, `UPDATE login_otp_budget_events SET occurred_at=occurred_at-interval '61 seconds' WHERE browser_key=$1 AND cooldown_granted`, browser); err != nil {
				t.Fatal(err)
			}
		}
		if err := request(key(), key(), browser); !errors.Is(err, application.ErrLoginOTPCooldown) {
			t.Fatalf("browser issuance limit: %v", err)
		}
		reset()
		source = key()
		for i := 0; i < 31; i++ {
			_, err := repo.admitLoginOTPVerificationSource(ctx, source, key())
			if i < 30 && err != nil || i == 30 && !errors.Is(err, application.ErrLoginOTPSourceLimited) {
				t.Fatalf("source verification limit at %d: %v", i, err)
			}
		}
		reset()
		var admitted, denied atomic.Int32
		var group sync.WaitGroup
		for range 32 {
			group.Add(1)
			go func() {
				defer group.Done()
				err := request(key(), key(), key())
				if err == nil {
					admitted.Add(1)
				} else if errors.Is(err, application.ErrLoginOTPSourceLimited) {
					denied.Add(1)
				} else {
					t.Errorf("global limit: %v", err)
				}
			}()
		}
		group.Wait()
		if admitted.Load() != 24 || denied.Load() != 8 {
			t.Fatalf("global limit admitted=%d denied=%d", admitted.Load(), denied.Load())
		}
		var events int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_budget_events`).Scan(&events); err != nil || events != 24 {
			t.Fatalf("global budget allocated %d records: %v", events, err)
		}
		reset()
		noisy := key()
		for i := 0; i < 26; i++ {
			err := request(noisy, key(), key())
			if i < 6 && err != nil || i >= 6 && !errors.Is(err, application.ErrLoginOTPSourceLimited) {
				t.Fatalf("noisy source %d: %v", i, err)
			}
		}
		for i := 0; i < 18; i++ {
			if err := request(key(), key(), key()); err != nil {
				t.Fatalf("other source capacity %d: %v", i, err)
			}
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_budget_events`).Scan(&events); err != nil || events != 24 {
			t.Fatalf("noisy source consumed global capacity: %d %v", events, err)
		}
		reset()
		for i := 0; i < 121; i++ {
			_, err := repo.admitLoginOTPVerificationSource(ctx, key(), key())
			if i < 120 && err != nil || i == 120 && !errors.Is(err, application.ErrLoginOTPSourceLimited) {
				t.Fatalf("global verification limit at %d: %v", i, err)
			}
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_budget_events SET occurred_at=clock_timestamp()-interval '16 minutes'`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET created_at=clock_timestamp()-interval '61 minutes' WHERE challenge_id=$1`, expired); err != nil {
			t.Fatal(err)
		}
		if err := request(key(), key(), key()); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_budget_events`).Scan(&events); err != nil || events != 1 {
			t.Fatalf("expired event cleanup left %d records: %v", events, err)
		}
		var expiredExists bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM login_otp_challenges WHERE challenge_id=$1)`, expired).Scan(&expiredExists); err != nil || expiredExists {
			t.Fatal("expired challenge not cleaned up")
		}
	})

	t.Run("challenge writes cannot bypass admission", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE users SET kyc_status=1,email_verified_at=now() WHERE id=$1`, nextUser); err != nil {
			t.Fatal(err)
		}
		challenge := challengeFor(21)
		email, emailKey := account(nextUser)
		browserKey := bytes.Repeat([]byte{24}, 32)
		if err := repo.StoreLoginOTPChallenge(ctx, nextUser, email, challenge, verifier, proofHash, bytes.Repeat([]byte{23}, 32), emailKey[:], browserKey); err != nil {
			t.Fatal(err)
		}
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_budget_events WHERE operation=1 AND admitted`).Scan(&count); err != nil || count != 1 {
			t.Fatalf("issuance must commit its own admission, count=%d err=%v", count, err)
		}
		var storedKey []byte
		if err := pool.QueryRow(ctx, `SELECT email_key FROM login_otp_challenges WHERE challenge_id=$1`, challenge).Scan(&storedKey); err != nil || !bytes.Equal(storedKey, emailKey[:]) {
			t.Fatalf("challenge did not retain authoritative email budget key: %v", err)
		}
		wrongKey := sha256.Sum256([]byte("different@example.test"))
		wrongID := challengeFor(28)
		if err := repo.StoreLoginOTPChallenge(ctx, nextUser, "different@example.test", wrongID, verifier, proofHash, bytes.Repeat([]byte{29}, 32), wrongKey[:], bytes.Repeat([]byte{28}, 32)); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("mismatched email was accepted: %v", err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges WHERE challenge_id=$1 AND user_id IS NULL`, wrongID).Scan(&count); err != nil || count != 1 {
			t.Fatalf("mismatched email must remain a decoy count=%d err=%v", count, err)
		}
		var accepted atomic.Int32
		var wg sync.WaitGroup
		for i := 0; i < 10; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				source := sha256.Sum256([]byte(uuid.NewString()))
				id := sha256.Sum256([]byte(uuid.NewString()))
				binary.BigEndian.PutUint32(id[:4], testDeadline)
				err := repo.StoreLoginOTPChallenge(ctx, nextUser, email, id[:], verifier, proofHash, source[:], emailKey[:], browserKey)
				if err == nil {
					accepted.Add(1)
				} else if !errors.Is(err, application.ErrLoginOTPBudgetExceeded) {
					t.Errorf("concurrent issuance: %v", err)
				}
			}(i)
		}
		wg.Wait()
		if accepted.Load() != 0 {
			t.Fatalf("cooldown bypassed by concurrent sources: %d accepted", accepted.Load())
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges WHERE user_id=$1 AND created_at >= (SELECT created_at FROM login_otp_challenges WHERE challenge_id=$2)`, nextUser, challenge).Scan(&count); err != nil || count != 1 {
			t.Fatalf("unexpected additional challenges count=%d err=%v", count, err)
		}
	})

	t.Run("global issuance cap and allocation are atomic", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_delivery_events`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		type candidate struct {
			id       uuid.UUID
			email    string
			emailKey [32]byte
		}
		candidates := make([]candidate, 32)
		for i := range candidates {
			if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id,email`).Scan(&candidates[i].id, &candidates[i].email); err != nil {
				t.Fatal(err)
			}
			candidates[i].emailKey = sha256.Sum256([]byte(candidates[i].email))
		}
		var accepted, rejected atomic.Int32
		var wg sync.WaitGroup
		for _, c := range candidates {
			wg.Add(1)
			go func(c candidate) {
				defer wg.Done()
				source := sha256.Sum256([]byte(uuid.NewString()))
				id := sha256.Sum256([]byte(uuid.NewString()))
				binary.BigEndian.PutUint32(id[:4], testDeadline)
				browser := sha256.Sum256([]byte(uuid.NewString()))
				err := repo.StoreLoginOTPChallenge(ctx, c.id, c.email, id[:], verifier, proofHash, source[:], c.emailKey[:], browser[:])
				if err == nil {
					accepted.Add(1)
				} else if errors.Is(err, application.ErrLoginOTPBudgetExceeded) || errors.Is(err, application.ErrLoginOTPSourceLimited) {
					rejected.Add(1)
				} else {
					t.Errorf("issuance: %v", err)
				}
			}(c)
		}
		wg.Wait()
		if accepted.Load() != 24 || rejected.Load() != 8 {
			t.Fatalf("global cap accepted=%d rejected=%d", accepted.Load(), rejected.Load())
		}
		var challenges, events int
		ids := make([]uuid.UUID, len(candidates))
		for i, c := range candidates {
			ids[i] = c.id
		}
		if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_challenges WHERE user_id = ANY($1::uuid[])), (SELECT count(*) FROM login_otp_budget_events WHERE operation=1 AND admitted)`, ids).Scan(&challenges, &events); err != nil || challenges != 24 || events != 24 {
			t.Fatalf("admission and allocation diverged challenges=%d events=%d err=%v", challenges, events, err)
		}
	})

	t.Run("wrong browser proof cannot exhaust victim challenge", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		id := challengeFor(21)
		p := next
		p.Current = nil
		p.ChallengeID = id
		p.Verifier = verifier
		p.ProofHash = bytes.Repeat([]byte{25}, 32)
		for i := 0; i < 16; i++ {
			source := sha256.Sum256([]byte(uuid.NewString()))
			p.SourceKey = source[:]
			err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil })
			if !errors.Is(err, application.ErrLoginOTPInvalid) && !errors.Is(err, application.ErrLoginOTPBudgetExceeded) {
				t.Fatalf("bad proof %d: %v", i, err)
			}
		}
		_, emailKey := account(nextUser)
		var attempts, events int
		if err := pool.QueryRow(ctx, `SELECT attempts,(SELECT count(*) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$2) FROM login_otp_fence_records WHERE challenge_id=$1`, id, emailKey[:]).Scan(&attempts, &events); err != nil || attempts != 0 || events != 0 {
			t.Fatalf("bad proof charged victim attempts=%d events=%d err=%v", attempts, events, err)
		}
	})

	t.Run("verify budget uses authoritative challenge owner", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_recipient_events WHERE operation=2`); err != nil {
			t.Fatal(err)
		}
		id := challengeFor(21)
		p := next
		p.Current = nil
		p.ChallengeID = id
		p.Verifier = bytes.Repeat([]byte{99}, 32)
		for i := 0; i < 16; i++ {
			source := sha256.Sum256([]byte(uuid.NewString()))
			p.SourceKey = source[:]
			err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil })
			if i < 5 && !errors.Is(err, application.ErrLoginOTPWrongCode) || i >= 5 && i < 10 && !errors.Is(err, application.ErrLoginOTPInvalid) || i >= 10 && !errors.Is(err, application.ErrLoginOTPCooldown) {
				t.Fatalf("verification %d: %v", i, err)
			}
		}
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_budget_events WHERE operation=2`).Scan(&count); err != nil || count != 16 {
			t.Fatalf("rejected attempts must consume verification budget count=%d err=%v", count, err)
		}
		_, emailKey := account(nextUser)
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$1`, emailKey[:]).Scan(&count); err != nil || count != 10 {
			t.Fatalf("proof-valid attempts not bounded at ten count=%d err=%v", count, err)
		}
	})

	t.Run("exhausted attacker challenge can temporarily exhaust victim verify budget", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		attacker, victim := challengeFor(230), challengeFor(231)
		if err := store(userID, attacker, verifier); err != nil {
			t.Fatal(err)
		}
		if err := store(userID, victim, verifier); err != nil {
			t.Fatal(err)
		}
		p := application.RedeemLoginOTPParams{ChallengeID: attacker, Verifier: bytes.Repeat([]byte{99}, 32), ProofHash: proofHash, ClientDeviceID: "budget-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{230}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		for i := 0; i < 15; i++ {
			source := sha256.Sum256([]byte(uuid.NewString()))
			p.SourceKey = source[:]
			err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil })
			if i < 5 && !errors.Is(err, application.ErrLoginOTPWrongCode) || i >= 5 && i < 10 && !errors.Is(err, application.ErrLoginOTPInvalid) || i >= 10 && !errors.Is(err, application.ErrLoginOTPCooldown) {
				t.Fatalf("attacker attempt %d: %v", i, err)
			}
		}
		_, emailKey := account(userID)
		var charged int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$1`, emailKey[:]).Scan(&charged); err != nil || charged != 10 {
			t.Fatalf("exhausted challenge charged %d: %v", charged, err)
		}
		p.ChallengeID = victim
		p.Verifier = verifier
		p.SourceKey = bytes.Repeat([]byte{231}, 32)
		p.Browser = uuid.New()
		p.Generation = uuid.New()
		p.RefreshHash = bytes.Repeat([]byte{231}, 32)
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPCooldown) {
			t.Fatalf("victim correct code bypassed recipient lockout: %v", err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$1`, emailKey[:]).Scan(&charged); err != nil || charged != 10 {
			t.Fatal("denied verification extended recipient window")
		}
	})

	t.Run("verification budget and attempts serialize across replicas", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		id := challengeFor(232)
		if err := store(userID, id, verifier); err != nil {
			t.Fatal(err)
		}
		other := NewRepository(pool, nil)
		other.ConfigureOTPAccessLifetime(time.Minute)
		var wrong, invalid, limited atomic.Int32
		var group sync.WaitGroup
		start := make(chan struct{})
		for i := 0; i < 20; i++ {
			group.Add(1)
			go func(i int) {
				defer group.Done()
				<-start
				source := sha256.Sum256([]byte(uuid.NewString()))
				p := application.RedeemLoginOTPParams{ChallengeID: id, Verifier: bytes.Repeat([]byte{99}, 32), ProofHash: proofHash, SourceKey: source[:], ClientDeviceID: "budget-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{232}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
				current := repo
				if i%2 == 1 {
					current = other
				}
				err := current.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil })
				if errors.Is(err, application.ErrLoginOTPWrongCode) {
					wrong.Add(1)
				} else if errors.Is(err, application.ErrLoginOTPInvalid) {
					invalid.Add(1)
				} else if errors.Is(err, application.ErrLoginOTPCooldown) {
					limited.Add(1)
				} else {
					t.Errorf("concurrent attempt: %v", err)
				}
			}(i)
		}
		close(start)
		group.Wait()
		_, emailKey := account(userID)
		var attempts, charged int
		if err := pool.QueryRow(ctx, `SELECT attempts,(SELECT count(*) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$2) FROM login_otp_fence_records WHERE challenge_id=$1`, id, emailKey[:]).Scan(&attempts, &charged); err != nil || wrong.Load() != 5 || invalid.Load() != 5 || limited.Load() != 10 || attempts != 5 || charged != 10 {
			t.Fatalf("wrong=%d invalid=%d limited=%d attempts=%d charged=%d err=%v", wrong.Load(), invalid.Load(), limited.Load(), attempts, charged, err)
		}
	})

	t.Run("concurrent challenges share recipient verification budget", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		ids := [][]byte{challengeFor(235), challengeFor(236), challengeFor(237), challengeFor(238)}
		for _, id := range ids {
			if err := store(userID, id, verifier); err != nil {
				t.Fatal(err)
			}
		}
		other := NewRepository(pool, nil)
		other.ConfigureOTPAccessLifetime(time.Minute)
		var wrong, limited atomic.Int32
		var group sync.WaitGroup
		start := make(chan struct{})
		for i := 0; i < 20; i++ {
			group.Add(1)
			go func(i int) {
				defer group.Done()
				<-start
				source := sha256.Sum256([]byte(uuid.NewString()))
				p := application.RedeemLoginOTPParams{ChallengeID: ids[i%len(ids)], Verifier: bytes.Repeat([]byte{99}, 32), ProofHash: proofHash, SourceKey: source[:], ClientDeviceID: "aggregate-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{238}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
				current := repo
				if i%2 != 0 {
					current = other
				}
				err := current.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil })
				if errors.Is(err, application.ErrLoginOTPWrongCode) {
					wrong.Add(1)
				} else if errors.Is(err, application.ErrLoginOTPCooldown) {
					limited.Add(1)
				} else {
					t.Errorf("concurrent aggregate: %v", err)
				}
			}(i)
		}
		close(start)
		group.Wait()
		_, emailKey := account(userID)
		var attempts, charged int
		if err := pool.QueryRow(ctx, `SELECT (SELECT sum(attempts) FROM login_otp_fence_records WHERE challenge_id=ANY($1::bytea[])),(SELECT count(*) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$2)`, ids, emailKey[:]).Scan(&attempts, &charged); err != nil || wrong.Load() != 10 || limited.Load() != 10 || attempts != 10 || charged != 10 {
			t.Fatalf("aggregate wrong=%d limited=%d attempts=%d charged=%d err=%v", wrong.Load(), limited.Load(), attempts, charged, err)
		}
		eligible := challengeFor(242)
		if err := store(userID, eligible, verifier); err != nil {
			t.Fatal(err)
		}
		p := application.RedeemLoginOTPParams{ChallengeID: eligible, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{239}, 32), ClientDeviceID: "aggregate-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{239}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		var earliest time.Time
		if err := pool.QueryRow(ctx, `SELECT min(occurred_at) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$1`, emailKey[:]).Scan(&earliest); err != nil {
			t.Fatal(err)
		}
		for i, code := range [][]byte{bytes.Repeat([]byte{99}, 32), verifier} {
			p.Verifier = code
			var retry *application.LoginOTPRetryAfterError
			if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); !errors.As(err, &retry) || retry.Seconds < 1 || retry.Seconds > 3600 {
				t.Fatalf("quota must precede code comparison %d: %v", i, err)
			}
		}
		var after time.Time
		var unchangedAttempts int
		if err := pool.QueryRow(ctx, `SELECT (SELECT min(occurred_at) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$2),(SELECT attempts FROM login_otp_fence_records WHERE challenge_id=$1)`, eligible, emailKey[:]).Scan(&after, &unchangedAttempts); err != nil || !after.Equal(earliest) || unchangedAttempts != 0 {
			t.Fatal("denied attempts extended recipient window or charged challenge")
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_recipient_events SET occurred_at=clock_timestamp()-interval '61 minutes' WHERE id=(SELECT id FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$1 ORDER BY occurred_at,id LIMIT 1)`, emailKey[:]); err != nil {
			t.Fatal(err)
		}
		p.Verifier = verifier
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
			t.Fatalf("recipient window did not reopen: %v", err)
		}
	})

	t.Run("correct code remains subject to source limits", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		id := challengeFor(233)
		if err := store(userID, id, verifier); err != nil {
			t.Fatal(err)
		}
		p := application.RedeemLoginOTPParams{ChallengeID: id, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{233}, 32), ClientDeviceID: "budget-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{233}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		saturated := bytes.Repeat([]byte{234}, 32)
		for i := 0; i < 30; i++ {
			key := sha256.Sum256([]byte(uuid.NewString()))
			if _, err := repo.admitLoginOTPVerificationSource(ctx, saturated, key[:]); err != nil {
				t.Fatalf("source preparation %d: %v", i, err)
			}
		}
		p.SourceKey = saturated
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPSourceLimited) {
			t.Fatalf("correct code bypassed source limit: %v", err)
		}
		p.SourceKey = bytes.Repeat([]byte{235}, 32)
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
			t.Fatalf("correct code after source recovery: %v", err)
		}
	})

	t.Run("proof-valid expired and fenced real and decoy attempts charge recipient budget", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_recipient_events WHERE operation=2`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		for i, kind := range []string{"expired", "fenced"} {
			real, decoy := challengeFor(byte(245+i*2)), challengeFor(byte(246+i*2))
			if err := store(userID, real, verifier); err != nil {
				t.Fatal(err)
			}
			key := sha256.Sum256([]byte("missing-" + kind))
			if err := repo.ReserveLoginOTP(ctx, decoy, verifier, proofHash, bytes.Repeat([]byte{byte(245 + i)}, 32), key[:], bytes.Repeat([]byte{byte(245 + i)}, 32)); err != nil {
				t.Fatal(err)
			}
			if kind == "expired" {
				if _, err := pool.Exec(ctx, `UPDATE login_otp_fence_records SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=ANY($1::bytea[])`, [][]byte{real, decoy}); err != nil {
					t.Fatal(err)
				}
			} else {
				for j, id := range [][]byte{real, decoy} {
					if err := repo.FenceLoginOTP(ctx, id, proofHash, bytes.Repeat([]byte{byte(247 + j)}, 32)); err != nil {
						t.Fatal(err)
					}
				}
			}
			for j, id := range [][]byte{real, decoy} {
				p := application.RedeemLoginOTPParams{ChallengeID: id, Verifier: bytes.Repeat([]byte{99}, 32), ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{byte(249 + i*2 + j)}, 32), ClientDeviceID: "budget-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{250}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
				if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPInvalid) {
					t.Fatalf("%s challenge %d: %v", kind, j, err)
				}
			}
		}
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=2`).Scan(&count); err != nil || count != 4 {
			t.Fatalf("proof-valid attempts charged recipient budget=%d err=%v", count, err)
		}
	})

	t.Run("concurrent normalized recipient admissions are uniform for eligible and decoy", func(t *testing.T) {
		var eligible string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&eligible); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{86}, 32), bytes.Repeat([]byte{87}, 32))
		if err != nil {
			t.Fatal(err)
		}
		other := NewRepository(pool, nil)
		other.ConfigureOTPAccessLifetime(time.Minute)
		dispatch := &otpIntegrationDispatcher{}
		secret := bytes.Repeat([]byte{88}, 32)
		services := []*application.LoginOTP{
			application.NewLoginOTP(repo, application.NewBrowserSessions(repo, token.NewJWTIssuer(secret), time.Minute, time.Hour), crypt, dispatch),
			application.NewLoginOTP(other, application.NewBrowserSessions(other, token.NewJWTIssuer(secret), time.Minute, time.Hour), crypt, dispatch),
		}
		for _, address := range []string{eligible, "absent-recipient@example.test"} {
			if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
				t.Fatal(err)
			}
			var accepted, limited atomic.Int32
			var wg sync.WaitGroup
			start := make(chan struct{})
			for i := 0; i < 10; i++ {
				wg.Add(1)
				go func(i int) {
					defer wg.Done()
					<-start
					input := address
					if i%2 == 0 {
						input = "  " + strings.ToUpper(address) + "  "
					}
					challenge, proof, err := services[i%2].Request(ctx, input, fmt.Sprintf("198.51.100.%d", i+20), fmt.Sprintf("device-%03d", i), "")
					var retry *application.LoginOTPRetryAfterError
					switch {
					case err == nil && len(challenge) == 32 && proof != "":
						accepted.Add(1)
					case errors.As(err, &retry) && retry.Seconds > 0 && retry.Seconds <= 3600 && len(challenge) == 0 && proof == "":
						limited.Add(1)
					default:
						t.Errorf("recipient admission: %v", err)
					}
				}(i)
			}
			close(start)
			wg.Wait()
			key, err := crypt.Email(address)
			if err != nil {
				t.Fatal(err)
			}
			var count int
			if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=1 AND recipient_key=$1`, key[:]).Scan(&count); err != nil || accepted.Load() != 3 || limited.Load() != 7 || count != 3 {
				t.Fatalf("recipient accepted=%d limited=%d events=%d err=%v", accepted.Load(), limited.Load(), count, err)
			}
		}
	})

	t.Run("proof-valid malformed and correct codes share recipient limit for real and decoy", func(t *testing.T) {
		var eligible string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&eligible); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{86}, 32), bytes.Repeat([]byte{87}, 32))
		if err != nil {
			t.Fatal(err)
		}
		dispatch := &otpIntegrationDispatcher{}
		service := application.NewLoginOTP(repo, application.NewBrowserSessions(repo, token.NewJWTIssuer(bytes.Repeat([]byte{88}, 32)), time.Minute, time.Hour), crypt, dispatch)
		for i, address := range []string{eligible, "absent-verification@example.test"} {
			if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
				t.Fatal(err)
			}
			challenge, proof, err := service.Request(ctx, address, "198.51.100.70", "device-test", "")
			if err != nil {
				t.Fatal(err)
			}
			key, err := crypt.Email(address)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = pool.Exec(ctx, `INSERT INTO login_otp_recipient_events(operation,recipient_key,occurred_at) SELECT 2,$1,clock_timestamp() FROM generate_series(1,9)`, key[:]); err != nil {
				t.Fatal(err)
			}
			_, badProof, err := crypt.Generate()
			if err != nil {
				t.Fatal(err)
			}
			if _, err = service.Verify(ctx, challenge, badProof, "malformed", "198.51.100.71", "device-test", "", nil); !errors.Is(err, application.ErrLoginOTPInvalid) {
				t.Fatalf("wrong proof: %v", err)
			}
			if _, err = service.Verify(ctx, challenge, proof, "malformed", "198.51.100.72", "device-test", "", nil); !errors.Is(err, application.ErrLoginOTPWrongCode) {
				t.Fatalf("malformed code: %v", err)
			}
			code := "12345678"
			if i == 0 {
				code = dispatch.codes[0]
			}
			_, err = service.Verify(ctx, challenge, proof, code, "198.51.100.73", "device-test", "", nil)
			var retry *application.LoginOTPRetryAfterError
			if !errors.As(err, &retry) || retry.Seconds < 1 || retry.Seconds > 3600 {
				t.Fatalf("recipient saturation: %v", err)
			}
			var count int
			if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$1`, key[:]).Scan(&count); err != nil || count != 10 {
				t.Fatalf("recipient attempts=%d err=%v", count, err)
			}
		}
	})

	t.Run("expired pending reservation retains uniform cooldown until expiry", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
			t.Fatal(err)
		}
		var email string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&email); err != nil {
			t.Fatal(err)
		}
		key := sha256.Sum256([]byte(email))
		browser := sha256.Sum256([]byte("pending-browser"))
		first := challengeFor(178)
		second := challengeFor(179)
		if err := repo.ReserveLoginOTP(ctx, first, verifier, proofHash, bytes.Repeat([]byte{80}, 32), key[:], browser[:]); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET delivery_pending_until=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, first); err != nil {
			t.Fatal(err)
		}
		if sent, err := repo.FinalizeLoginOTP(ctx, email, first, key[:]); err != nil || sent {
			t.Fatalf("expired job promoted: sent=%v err=%v", sent, err)
		}
		if err := repo.ReserveLoginOTP(ctx, second, verifier, proofHash, bytes.Repeat([]byte{81}, 32), key[:], browser[:]); !errors.Is(err, application.ErrLoginOTPCooldown) {
			t.Fatalf("expired pending reservation lost public cooldown: %v", err)
		}
		expirePublicCooldown(browser[:], key[:])
		if err := repo.ReserveLoginOTP(ctx, second, verifier, proofHash, bytes.Repeat([]byte{82}, 32), key[:], browser[:]); err != nil {
			t.Fatalf("expired public cooldown did not reopen: %v", err)
		}
		var reservations int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=1 AND recipient_key=$1`, key[:]).Scan(&reservations); err != nil || reservations != 2 {
			t.Fatalf("recipient reservations=%d err=%v", reservations, err)
		}
	})

	t.Run("pending cleanup and settlement complete without lock inversion", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events; DELETE FROM login_otp_reservation_cooldowns`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		var address string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id,email`).Scan(&userID, &address); err != nil {
			t.Fatal(err)
		}
		newID := func() []byte {
			hash := sha256.Sum256([]byte(uuid.NewString()))
			binary.BigEndian.PutUint32(hash[:4], testDeadline)
			return hash[:]
		}
		delivered, pending, fencedID, admissionID := newID(), newID(), newID(), newID()
		if err := store(userID, delivered, verifier); err != nil {
			t.Fatal(err)
		}
		key := sha256.Sum256([]byte(address))
		if err := repo.ReserveLoginOTP(ctx, pending, verifier, proofHash, bytes.Repeat([]byte{41}, 32), key[:], bytes.Repeat([]byte{42}, 32)); err != nil {
			t.Fatal(err)
		}
		if err := repo.ReserveLoginOTP(ctx, fencedID, verifier, proofHash, bytes.Repeat([]byte{43}, 32), bytes.Repeat([]byte{44}, 32), bytes.Repeat([]byte{45}, 32)); err != nil {
			t.Fatal(err)
		}
		if err := repo.FenceLoginOTP(ctx, fencedID, proofHash, bytes.Repeat([]byte{46}, 32)); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET delivery_pending_until=clock_timestamp()-interval '2 hours' WHERE challenge_id=ANY($1::bytea[])`, [][]byte{pending, fencedID}); err != nil {
			t.Fatal(err)
		}
		trigger := fmt.Sprintf(`CREATE FUNCTION test_pause_otp_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.challenge_id=decode('%x','hex') THEN PERFORM pg_advisory_xact_lock(1515149655,202); END IF; RETURN NEW; END $$;
		CREATE TRIGGER test_pause_otp_cleanup BEFORE UPDATE OF verifier ON login_otp_fence_records FOR EACH ROW EXECUTE FUNCTION test_pause_otp_cleanup()`, pending)
		if _, err := pool.Exec(ctx, trigger); err != nil {
			t.Fatal(err)
		}
		defer pool.Exec(context.Background(), `DROP TRIGGER IF EXISTS test_pause_otp_cleanup ON login_otp_fence_records; DROP FUNCTION IF EXISTS test_pause_otp_cleanup()`)
		gate, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer gate.Rollback(ctx)
		if _, err = gate.Exec(ctx, `SELECT pg_advisory_xact_lock(1515149655,202)`); err != nil {
			t.Fatal(err)
		}
		testCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		admitDone := make(chan error, 1)
		workerDone := make(chan error, 1)
		go func() {
			admitDone <- repo.ReserveLoginOTP(testCtx, admissionID, verifier, proofHash, bytes.Repeat([]byte{47}, 32), bytes.Repeat([]byte{48}, 32), bytes.Repeat([]byte{49}, 32))
		}()
		waitForLock := func(pattern string) {
			t.Helper()
			end := time.Now().Add(3 * time.Second)
			for {
				var waiting bool
				if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE $1)`, pattern).Scan(&waiting); err != nil {
					t.Fatal(err)
				}
				if waiting {
					return
				}
				if time.Now().After(end) {
					t.Fatalf("expected controlled lock wait: %s", pattern)
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
		waitForLock("%WITH expired AS MATERIALIZED%")
		go func() {
			issued, err := repo.finalizeLoginOTP(testCtx, address, pending, key[:], uuid.Nil)
			if err == nil && issued {
				err = errors.New("expired pending credential was issued")
			}
			workerDone <- err
		}()
		waitForLock("%SELECT email_key,fenced_at,user_id,expires_at,delivery_pending_until FROM login_otp_challenges%")
		if err = gate.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		for _, done := range []<-chan error{admitDone, workerDone} {
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("cleanup/settlement interleaving: %v", err)
				}
			case <-testCtx.Done():
				t.Fatal("cleanup and settlement did not complete")
			}
		}
		var intact bool
		if err = pool.QueryRow(ctx, `SELECT fenced_at IS NOT NULL FROM login_otp_fence_records WHERE challenge_id=$1`, fencedID).Scan(&intact); err != nil || !intact {
			t.Fatal("cleanup lost a fenced marker")
		}
		p := application.RedeemLoginOTPParams{ChallengeID: delivered, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{50}, 32), ClientDeviceID: "lock-order-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{51}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		if err = repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
			t.Fatalf("cleanup lost delivered code: %v", err)
		}
	})

	t.Run("verification and invalid fence floods cannot starve recovery", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_recovery_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
			t.Fatal(err)
		}
		newChallenge := func() []byte {
			hash := sha256.Sum256([]byte(uuid.NewString()))
			binary.BigEndian.PutUint32(hash[:4], testDeadline)
			return hash[:]
		}
		id := newChallenge()
		key := bytes.Repeat([]byte{120}, 32)
		if err := repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{121}, 32), key, bytes.Repeat([]byte{122}, 32)); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO login_otp_budget_events(operation,source_key,email_key,admitted,occurred_at) SELECT 2,decode(md5(n::text)||md5('s'||n::text),'hex'),decode(repeat('01',32),'hex'),false,clock_timestamp() FROM generate_series(1,120) n;
		INSERT INTO login_otp_recovery_events(kind,source_key,occurred_at) SELECT 2,decode(md5(n::text)||md5('s'||n::text),'hex'),clock_timestamp() FROM generate_series(1,120) n`); err != nil {
			t.Fatal(err)
		}
		if err := repo.FenceLoginOTP(ctx, id, bytes.Repeat([]byte{199}, 32), bytes.Repeat([]byte{123}, 32)); !errors.Is(err, application.ErrLoginOTPSourceLimited) {
			t.Fatalf("invalid-proof lane failed to enforce capacity: %v", err)
		}
		if err := repo.FenceLoginOTP(ctx, id, proofHash, bytes.Repeat([]byte{123}, 32)); err != nil {
			t.Fatalf("proof recovery denied: %v", err)
		}
		for i := 0; i < 3; i++ {
			if err := repo.FenceLoginOTP(ctx, id, proofHash, bytes.Repeat([]byte{123}, 32)); err != nil {
				t.Fatalf("idempotent recovery %d: %v", i, err)
			}
		}
		var proofEvents int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recovery_events WHERE kind=1`).Scan(&proofEvents); err != nil || proofEvents != 0 {
			t.Fatalf("fence replay spent recovery capacity: %d %v", proofEvents, err)
		}
		other := newChallenge()
		if err := repo.ReserveLoginOTP(ctx, other, verifier, proofHash, bytes.Repeat([]byte{126}, 32), bytes.Repeat([]byte{127}, 32), bytes.Repeat([]byte{128}, 32)); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO login_otp_recovery_events(kind,source_key,occurred_at) SELECT 1,$1,clock_timestamp() FROM generate_series(1,29)`, bytes.Repeat([]byte{123}, 32)); err != nil {
			t.Fatal(err)
		}
		if err := repo.FenceLoginOTP(ctx, other, proofHash, bytes.Repeat([]byte{123}, 32)); err != nil {
			t.Fatalf("legacy proof budget starved a new fence: %v", err)
		}
		third := newChallenge()
		if err := repo.ReserveLoginOTP(ctx, third, verifier, proofHash, bytes.Repeat([]byte{130}, 32), bytes.Repeat([]byte{131}, 32), bytes.Repeat([]byte{132}, 32)); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO login_otp_recovery_events(kind,source_key,occurred_at) SELECT 1,decode(md5(n::text)||md5('p'||n::text),'hex'),clock_timestamp() FROM generate_series(1,91) n`); err != nil {
			t.Fatal(err)
		}
		if err := repo.FenceLoginOTP(ctx, third, proofHash, bytes.Repeat([]byte{133}, 32)); err != nil {
			t.Fatalf("legacy global budget starved a new fence: %v", err)
		}
		expired := challengeFor(181)
		binary.BigEndian.PutUint32(expired[:4], uint32(time.Now().Add(-time.Minute).Unix()))
		if _, err := repo.RestartLoginOTP(ctx, expired, bytes.Repeat([]byte{124}, 32)); err != nil {
			t.Fatalf("restart denied: %v", err)
		}
		if _, err := repo.admitLoginOTPVerificationSource(ctx, bytes.Repeat([]byte{125}, 32), id); !errors.Is(err, application.ErrLoginOTPSourceLimited) {
			t.Fatalf("verification budget was weakened: %v", err)
		}
		hasher := password.NewBcryptHasher()
		hash, err := hasher.Hash("password-123")
		if err != nil {
			t.Fatal(err)
		}
		var passwordEmail string
		if err = pool.QueryRow(ctx, `INSERT INTO users(email_verified_at,password_hash) VALUES(now(),$1) RETURNING email`, hash).Scan(&passwordEmail); err != nil {
			t.Fatal(err)
		}
		issuer := token.NewJWTIssuer(bytes.Repeat([]byte{81}, 32))
		login := application.NewService(repo, hasher, issuer, time.Minute, time.Hour)
		target, err := login.AuthenticateBrowserLogin(ctx, application.Credentials{Email: passwordEmail, Password: "password-123", DeviceID: "password-device"})
		if err != nil {
			t.Fatalf("password authentication during verification saturation: %v", err)
		}
		session, err := application.NewBrowserSessions(repo, issuer, time.Minute, time.Hour).Create(ctx, application.CreateBrowserSessionCommand{Target: target})
		if err != nil || session.Tokens.AccessToken == "" {
			t.Fatalf("password session during verification saturation: %v", err)
		}
		var fenced bool
		if err := pool.QueryRow(ctx, `SELECT fenced_at IS NOT NULL FROM login_otp_fence_records WHERE challenge_id=$1`, id).Scan(&fenced); err != nil || !fenced {
			t.Fatal("fence did not persist")
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_recovery_events`); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("concurrent fence replay is bounded independently of new recovery", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_recovery_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
			t.Fatal(err)
		}
		newID := func() []byte {
			hash := sha256.Sum256([]byte(uuid.NewString()))
			binary.BigEndian.PutUint32(hash[:4], testDeadline)
			return hash[:]
		}
		first, next := newID(), newID()
		for i, id := range [][]byte{first, next} {
			if err := repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{byte(140 + i)}, 32), bytes.Repeat([]byte{byte(142 + i)}, 32), bytes.Repeat([]byte{byte(144 + i)}, 32)); err != nil {
				t.Fatal(err)
			}
		}
		if err := repo.FenceLoginOTP(ctx, first, proofHash, bytes.Repeat([]byte{146}, 32)); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		var device uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO devices(user_id,client_device_id) VALUES($1,'unrelated-device') RETURNING id`, userID).Scan(&device); err != nil {
			t.Fatal(err)
		}
		browser, generation := uuid.New(), uuid.New()
		refresh := sha256.Sum256([]byte(uuid.NewString()))
		if err := repo.CreateBrowserSession(ctx, browser, generation, userID, device, refresh[:], 1, time.Now().Add(time.Hour), func(user.Session) error { return nil }); err != nil {
			t.Fatal(err)
		}
		other := NewRepository(pool, nil)
		var success, limited atomic.Int32
		var group sync.WaitGroup
		start := make(chan struct{})
		for i := 0; i < 40; i++ {
			group.Add(1)
			go func(i int) {
				defer group.Done()
				<-start
				r := repo
				if i%2 == 1 {
					r = other
				}
				err := r.FenceLoginOTP(ctx, first, proofHash, bytes.Repeat([]byte{146}, 32))
				switch {
				case err == nil:
					success.Add(1)
				case errors.Is(err, application.ErrLoginOTPSourceLimited):
					limited.Add(1)
				default:
					t.Errorf("fence replay: %v", err)
				}
			}(i)
		}
		group.Add(1)
		go func() {
			defer group.Done()
			<-start
			if err := other.FenceLoginOTP(ctx, next, proofHash, bytes.Repeat([]byte{146}, 32)); err != nil {
				t.Errorf("new fence starved: %v", err)
			}
		}()
		close(start)
		group.Wait()
		if success.Load() != 31 || limited.Load() != 9 {
			t.Fatalf("replay success=%d limited=%d", success.Load(), limited.Load())
		}
		var valid bool
		if err := pool.QueryRow(ctx, `SELECT h.current_refresh_hash=$2 AND s.revoked_at IS NULL FROM browser_auth_heads h JOIN sessions s ON s.refresh_token_hash=h.current_refresh_hash WHERE h.browser_id=$1`, browser, refresh[:]).Scan(&valid); err != nil || !valid {
			t.Fatalf("replay altered unrelated session: %v", err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_recovery_events`); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("120 decoy recoveries do not deny victim fence or restart", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events; DELETE FROM login_otp_recovery_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		newID := func() []byte {
			hash := sha256.Sum256([]byte(uuid.NewString()))
			binary.BigEndian.PutUint32(hash[:4], testDeadline)
			return hash[:]
		}
		victimFence, victimRestart := newID(), newID()
		if err := store(userID, victimFence, verifier); err != nil {
			t.Fatal(err)
		}
		if err := store(userID, victimRestart, verifier); err != nil {
			t.Fatal(err)
		}
		decoys := make([][]byte, 120)
		for i := range decoys {
			decoys[i] = newID()
			if _, err := pool.Exec(ctx, `INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,expires_at,created_at) VALUES($1,$2,$3,$4,clock_timestamp()-interval '1 second',clock_timestamp())`, decoys[i], proofHash, verifier, bytes.Repeat([]byte{199}, 32)); err != nil {
				t.Fatal(err)
			}
		}
		for i, id := range decoys {
			source := bytes.Repeat([]byte{byte(101 + i%4)}, 32)
			if err := repo.FenceLoginOTP(ctx, id, proofHash, source); err != nil {
				t.Fatalf("decoy first fence %d: %v", i, err)
			}
			if _, err := repo.RestartLoginOTP(ctx, id, source); err != nil {
				t.Fatalf("decoy first restart %d: %v", i, err)
			}
		}
		// Possession of an ID alone cannot spend a marker-owned replay slot.
		if _, err := repo.RestartLoginOTP(ctx, decoys[0], bytes.Repeat([]byte{101}, 32)); err != nil {
			t.Fatalf("untrusted restart replay: %v", err)
		}
		var stolen bool
		if err := pool.QueryRow(ctx, `SELECT restart_replay_reserved_at IS NOT NULL FROM login_otp_fence_records WHERE challenge_id=$1`, decoys[0]).Scan(&stolen); err != nil || stolen {
			t.Fatal("unauthenticated restart mutated a marker reservation")
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_recovery_events WHERE kind=4`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO login_otp_recovery_events(kind,source_key,occurred_at) SELECT 4,decode(repeat(lpad(to_hex(101+(n%4)),2,'0'),32),'hex'),clock_timestamp() FROM generate_series(1,120) n`); err != nil {
			t.Fatal(err)
		}
		if err := repo.FenceLoginOTP(ctx, victimFence, proofHash, bytes.Repeat([]byte{101}, 32)); err != nil {
			t.Fatalf("victim fence denied after decoys: %v", err)
		}
		if err := repo.FenceLoginOTP(ctx, victimFence, proofHash, bytes.Repeat([]byte{101}, 32)); err != nil {
			t.Fatalf("victim reserved fence replay denied: %v", err)
		}
		if err := repo.FenceLoginOTP(ctx, victimFence, proofHash, bytes.Repeat([]byte{101}, 32)); !errors.Is(err, application.ErrLoginOTPSourceLimited) {
			t.Fatalf("replay saturation bypassed: %v", err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_fence_records SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, victimRestart); err != nil {
			t.Fatal(err)
		}
		if _, err := repo.RestartLoginOTP(ctx, victimRestart, bytes.Repeat([]byte{101}, 32)); err != nil {
			t.Fatalf("victim restart denied after decoys: %v", err)
		}
		if _, err := repo.RestartLoginOTP(ctx, victimRestart, bytes.Repeat([]byte{101}, 32)); !errors.Is(err, application.ErrLoginOTPSourceLimited) {
			t.Fatalf("restart replay saturation bypassed: %v", err)
		}
		if err := repo.ReserveLoginOTP(ctx, victimRestart, verifier, proofHash, bytes.Repeat([]byte{105}, 32), bytes.Repeat([]byte{106}, 32), bytes.Repeat([]byte{107}, 32)); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("victim restart did not install barrier: %v", err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_recovery_events`); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("known restart barrier survives marker reclamation until encoded deadline", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
			t.Fatal(err)
		}
		hash := sha256.Sum256([]byte(uuid.NewString()))
		binary.BigEndian.PutUint32(hash[:4], testDeadline)
		id := hash[:]
		if _, err := pool.Exec(ctx, `INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,expires_at,created_at) VALUES($1,$2,$3,$4,clock_timestamp()-interval '1 second',clock_timestamp()-interval '61 minutes')`, id, proofHash, verifier, bytes.Repeat([]byte{121}, 32)); err != nil {
			t.Fatal(err)
		}
		if _, err := repo.RestartLoginOTP(ctx, id, bytes.Repeat([]byte{122}, 32)); err != nil {
			t.Fatal(err)
		}
		if err := repo.ReclaimLoginOTP(ctx); err != nil {
			t.Fatal(err)
		}
		probe := sha256.Sum256([]byte(uuid.NewString()))
		binary.BigEndian.PutUint32(probe[:4], testDeadline)
		if err := repo.ReserveLoginOTP(ctx, probe[:], verifier, proofHash, bytes.Repeat([]byte{123}, 32), bytes.Repeat([]byte{124}, 32), bytes.Repeat([]byte{125}, 32)); err != nil {
			t.Fatal(err)
		}
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$1 AND restart_blocked_until>clock_timestamp()`, id).Scan(&count); err != nil || count != 1 {
			t.Fatalf("live restart barrier reclaimed: %v", err)
		}
		if err := repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{126}, 32), bytes.Repeat([]byte{127}, 32), bytes.Repeat([]byte{128}, 32)); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("restart barrier allowed reallocation: %v", err)
		}
	})

	t.Run("public cooldown tombstones are bounded and reclaimed", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events; DELETE FROM login_otp_reservation_cooldowns`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO login_otp_reservation_cooldowns(browser_key,recipient_key,created_at) SELECT decode(md5(n::text)||md5('b'||n::text),'hex'),decode(md5('r'||n::text)||md5('s'||n::text),'hex'),clock_timestamp() FROM generate_series(1,4096) n`); err != nil {
			t.Fatal(err)
		}
		hash := sha256.Sum256([]byte(uuid.NewString()))
		binary.BigEndian.PutUint32(hash[:4], testDeadline)
		id := hash[:]
		if err := repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{80}, 32), bytes.Repeat([]byte{81}, 32), bytes.Repeat([]byte{82}, 32)); !errors.Is(err, application.ErrLoginOTPUnavailable) {
			t.Fatalf("cooldown storage cap did not fail closed: %v", err)
		}
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges WHERE challenge_id=$1`, id).Scan(&count); err != nil || count != 0 {
			t.Fatal("cooldown storage cap allocated a challenge")
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_reservation_cooldowns SET created_at=clock_timestamp()-interval '601 seconds'`); err != nil {
			t.Fatal(err)
		}
		if err := repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{83}, 32), bytes.Repeat([]byte{81}, 32), bytes.Repeat([]byte{82}, 32)); err != nil {
			t.Fatalf("expired cooldown tombstones did not reclaim: %v", err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_reservation_cooldowns`).Scan(&count); err != nil || count >= 4096 {
			t.Fatalf("cooldown storage remains full count=%d err=%v", count, err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_reservation_cooldowns`); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("legacy cutover snapshot is finite at and above marker cap", func(t *testing.T) {
		for _, count := range []int{67584, 67585} {
			name := pgx.Identifier{fmt.Sprintf("otp_guard_%s", strings.ReplaceAll(uuid.NewString(), "-", "")[:10])}.Sanitize()
			if _, err := admin.Exec(ctx, "CREATE SCHEMA "+name); err != nil {
				t.Fatal(err)
			}
			defer admin.Exec(context.Background(), "DROP SCHEMA "+name+" CASCADE")
			conn, err := pgx.Connect(ctx, url)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = conn.Exec(ctx, "SET search_path TO "+name); err != nil {
				conn.Close(ctx)
				t.Fatal(err)
			}
			if _, err = conn.Exec(ctx, `CREATE TABLE schema_migrations(version text PRIMARY KEY); CREATE TABLE login_otp_fence_records(challenge_id bytea PRIMARY KEY,expires_at timestamptz NOT NULL,restart_blocked_until timestamptz)`); err != nil {
				conn.Close(ctx)
				t.Fatal(err)
			}
			if _, err = conn.Exec(ctx, `INSERT INTO login_otp_fence_records(challenge_id,expires_at,restart_blocked_until) SELECT sha256(convert_to(n::text,'UTF8')),clock_timestamp()-interval '1 second',CASE WHEN n=1 THEN '2106-01-01'::timestamptz ELSE NULL END FROM generate_series(1,$1) n`, count); err != nil {
				conn.Close(ctx)
				t.Fatal(err)
			}
			_, err = conn.Exec(ctx, string(legacyGuardMigration))
			if count > 67584 {
				if err == nil {
					conn.Close(ctx)
					t.Fatal("above-cap legacy snapshot did not fail closed")
				}
				if _, rollbackErr := conn.Exec(ctx, "ROLLBACK"); rollbackErr != nil {
					conn.Close(ctx)
					t.Fatal(rollbackErr)
				}
				conn.Close(ctx)
				continue
			}
			if err != nil {
				conn.Close(ctx)
				t.Fatalf("near-cap legacy snapshot: %v", err)
			}
			var guarded int
			var released bool
			if err = conn.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_legacy_id_guards), (SELECT restart_blocked_until<=clock_timestamp() FROM login_otp_fence_records WHERE challenge_id=sha256(convert_to('1','UTF8')))`).Scan(&guarded, &released); err != nil || guarded != count || !released {
				conn.Close(ctx)
				t.Fatalf("near-cap guard count=%d released=%t err=%v", guarded, released, err)
			}
			if _, err = conn.Exec(ctx, `INSERT INTO login_otp_fence_records(challenge_id,expires_at) VALUES(decode(repeat('ff',32),'hex'),clock_timestamp())`); err != nil {
				conn.Close(ctx)
				t.Fatal(err)
			}
			if _, err = conn.Exec(ctx, string(legacyGuardMigration)); err != nil {
				conn.Close(ctx)
				t.Fatal(err)
			}
			if err = conn.QueryRow(ctx, `SELECT count(*) FROM login_otp_legacy_id_guards`).Scan(&guarded); err != nil || guarded != count {
				conn.Close(ctx)
				t.Fatal("guard snapshot grew on migration replay")
			}
			conn.Close(ctx)
		}
	})

	t.Run("late independent OTP cannot revoke a newer password head or push", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
			t.Fatal(err)
		}
		var otpUser, passwordUser, device uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&otpUser); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&passwordUser); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO devices(user_id,client_device_id) VALUES($1,'password-device') RETURNING id`, passwordUser).Scan(&device); err != nil {
			t.Fatal(err)
		}
		hash := sha256.Sum256([]byte(uuid.NewString()))
		binary.BigEndian.PutUint32(hash[:4], testDeadline)
		challenge := hash[:]
		if err := store(otpUser, challenge, verifier); err != nil {
			t.Fatal(err)
		}
		p := application.RedeemLoginOTPParams{ChallengeID: challenge, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{155}, 32), ClientDeviceID: "late-otp-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{156}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		entered, release := make(chan struct{}), make(chan struct{})
		done := make(chan error, 1)
		go func() {
			done <- repo.RedeemLoginOTP(ctx, p, func(user.Session) error { close(entered); <-release; return nil })
		}()
		select {
		case <-entered:
		case <-time.After(4 * time.Second):
			close(release)
			t.Fatal("OTP issuer did not pause")
		}
		browser, generation := uuid.New(), uuid.New()
		refresh := sha256.Sum256([]byte(uuid.NewString()))
		if err := repo.CreateBrowserSession(ctx, browser, generation, passwordUser, device, refresh[:], 1, time.Now().Add(time.Hour), func(user.Session) error { return nil }); err != nil {
			close(release)
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO push_subscriptions(user_id,device_id) VALUES($1,$2)`, passwordUser, device); err != nil {
			close(release)
			t.Fatal(err)
		}
		close(release)
		if err := <-done; err != nil {
			t.Fatalf("late OTP issuance: %v", err)
		}
		var live bool
		var pushes int
		if err := pool.QueryRow(ctx, `SELECT h.current_refresh_hash=$2 AND s.revoked_at IS NULL,(SELECT count(*) FROM push_subscriptions WHERE user_id=$3 AND device_id=$4) FROM browser_auth_heads h JOIN sessions s ON s.refresh_token_hash=h.current_refresh_hash WHERE h.browser_id=$1`, browser, refresh[:], passwordUser, device).Scan(&live, &pushes); err != nil || !live || pushes != 1 {
			t.Fatalf("late OTP damaged password session or push: %v", err)
		}
	})

	t.Run("cookie cleanup retains all referenced session and head proofs", func(t *testing.T) {
		var userID, device uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO devices(user_id,client_device_id) VALUES($1,'cookie-capacity-device') RETURNING id`, userID).Scan(&device); err != nil {
			t.Fatal(err)
		}
		live, stale, headOnly, unused := sha256.Sum256([]byte(uuid.NewString())), sha256.Sum256([]byte(uuid.NewString())), sha256.Sum256([]byte(uuid.NewString())), sha256.Sum256([]byte(uuid.NewString()))
		if _, err := pool.Exec(ctx, `INSERT INTO sessions(user_id,device_id,refresh_token_hash,user_session_version,expires_at) VALUES($1,$2,$3,1,clock_timestamp()+interval '1 hour')`, userID, device, live[:]); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO sessions(user_id,device_id,refresh_token_hash,user_session_version,expires_at,revoked_at) VALUES($1,$2,$3,1,clock_timestamp()-interval '1 hour',clock_timestamp())`, userID, device, stale[:]); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO browser_auth_heads(browser_id,generation,user_id,current_refresh_hash) VALUES($1,$2,$3,$4)`, uuid.New(), uuid.New(), userID, headOnly[:]); err != nil {
			t.Fatal(err)
		}
		refs, err := repo.ReferencedBrowserRefreshHashes(ctx, [][]byte{live[:], stale[:], headOnly[:], unused[:]})
		if err != nil {
			t.Fatal(err)
		}
		got := map[[32]byte]bool{}
		for _, raw := range refs {
			var hash [32]byte
			copy(hash[:], raw)
			got[hash] = true
		}
		if len(got) != 3 || !got[live] || !got[stale] || !got[headOnly] || got[unused] {
			t.Fatal("cookie reference snapshot excluded a protected proof")
		}
		if _, err = repo.ReferencedBrowserRefreshHashes(ctx, [][]byte{[]byte("short")}); !errors.Is(err, application.ErrInvalidInput) {
			t.Fatalf("invalid cookie hash accepted: %v", err)
		}
		tooMany := make([][]byte, application.MaxV2RefreshCandidates+1)
		for i := range tooMany {
			tooMany[i] = unused[:]
		}
		if _, err = repo.ReferencedBrowserRefreshHashes(ctx, tooMany); !errors.Is(err, application.ErrInvalidInput) {
			t.Fatalf("unbounded cookie reference query accepted: %v", err)
		}
	})

	t.Run("recipient ledger hard cap fails closed and reclaims", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO login_otp_recipient_events(operation,recipient_key,occurred_at) SELECT 2,decode(repeat('11',32),'hex'),clock_timestamp() FROM generate_series(1,16384)`); err != nil {
			t.Fatal(err)
		}
		idHash := sha256.Sum256([]byte(uuid.NewString()))
		binary.BigEndian.PutUint32(idHash[:4], testDeadline)
		id := idHash[:]
		err := repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{92}, 32), bytes.Repeat([]byte{93}, 32), bytes.Repeat([]byte{94}, 32))
		if !errors.Is(err, application.ErrLoginOTPUnavailable) {
			t.Fatalf("recipient cap did not fail closed: %v", err)
		}
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges WHERE challenge_id=$1`, id).Scan(&count); err != nil || count != 0 {
			t.Fatal("recipient cap allocated challenge")
		}
		if _, err = pool.Exec(ctx, `UPDATE login_otp_recipient_events SET occurred_at=clock_timestamp()-interval '61 minutes'`); err != nil {
			t.Fatal(err)
		}
		if err = repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{95}, 32), bytes.Repeat([]byte{93}, 32), bytes.Repeat([]byte{94}, 32)); err != nil {
			t.Fatalf("expired recipient ledger did not reclaim: %v", err)
		}
		if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events`).Scan(&count); err != nil || count >= 16384 {
			t.Fatalf("recipient ledger still saturated count=%d err=%v", count, err)
		}
		if _, err = pool.Exec(ctx, `DELETE FROM login_otp_recipient_events`); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("expiry during token issuance rolls back all state", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		id := challengeFor(26)
		if err := store(nextUser, id, verifier); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()+interval '200 milliseconds' WHERE challenge_id=$1`, id); err != nil {
			t.Fatal(err)
		}
		syncExpiry(id)
		p := next
		p.ChallengeID, p.Current, p.Verifier = id, nil, verifier
		p.Browser, p.Generation = uuid.New(), uuid.New()
		p.RefreshHash = bytes.Repeat([]byte{27}, 32)
		err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error {
			time.Sleep(300 * time.Millisecond)
			return nil
		})
		if !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("expiry during issuance: %v", err)
		}
		var redeemed *time.Time
		var sessions, heads int
		if err := pool.QueryRow(ctx, `SELECT redeemed_at,(SELECT count(*) FROM sessions WHERE refresh_token_hash=$2),(SELECT count(*) FROM browser_auth_heads WHERE browser_id=$3) FROM login_otp_challenges WHERE challenge_id=$1`, id, p.RefreshHash, p.Browser).Scan(&redeemed, &sessions, &heads); err != nil || redeemed != nil || sessions != 0 || heads != 0 {
			t.Fatalf("expired transaction committed state sessions=%d heads=%d err=%v", sessions, heads, err)
		}
	})

	t.Run("expiry while writing fence binding rolls back", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID, device uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO devices(user_id,client_device_id) VALUES($1,'binding-device') RETURNING id`, userID).Scan(&device); err != nil {
			t.Fatal(err)
		}
		id := challengeFor(54)
		if err := store(userID, id, verifier); err != nil {
			t.Fatal(err)
		}
		otherHash := bytes.Repeat([]byte{55}, 32)
		if _, err := pool.Exec(ctx, `INSERT INTO sessions(user_id,device_id,refresh_token_hash,user_session_version,expires_at) VALUES($1,$2,$3,1,now()+interval '1 hour')`, userID, device, otherHash); err != nil {
			t.Fatal(err)
		}
		lock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback(ctx)
		if _, err := lock.Exec(ctx, `UPDATE sessions SET otp_challenge_id=$1 WHERE refresh_token_hash=$2`, id, otherHash); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()+interval '1 second' WHERE challenge_id=$1`, id); err != nil {
			t.Fatal(err)
		}
		syncExpiry(id)
		p := application.RedeemLoginOTPParams{ChallengeID: id, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{56}, 32), ClientDeviceID: "binding-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{57}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		done := make(chan error, 1)
		go func() { done <- repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }) }()
		deadline := time.Now().Add(4 * time.Second)
		for {
			var blocked bool
			if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%UPDATE sessions SET otp_challenge_id=$1,otp_proof_hash%')`).Scan(&blocked); err != nil {
				t.Fatal(err)
			}
			if blocked {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("binding update did not wait")
			}
			time.Sleep(10 * time.Millisecond)
		}
		time.Sleep(1100 * time.Millisecond)
		if err := lock.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		if err := <-done; !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("expiry while binding: %v", err)
		}
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1`, p.RefreshHash).Scan(&count); err != nil || count != 0 {
			t.Fatal("expired binding committed session")
		}
	})

	t.Run("decoys fence uniformly and cooldown preserves the original", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var eligible, blocked, adminEmail string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&eligible); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at,kyc_status) VALUES(now(),3) RETURNING email`).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at,is_admin) VALUES(now(),true) RETURNING email`).Scan(&adminEmail); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{71}, 32), bytes.Repeat([]byte{72}, 32))
		if err != nil {
			t.Fatal(err)
		}
		dispatch := &otpIntegrationDispatcher{}
		service := application.NewLoginOTP(repo, nil, crypt, dispatch)
		for i, email := range []string{eligible, "missing@example.test", blocked, adminEmail} {
			first, proof, err := service.Request(ctx, email, fmt.Sprintf("198.51.100.%d", i+1), "device-one", "")
			if err != nil {
				t.Fatalf("request %d: %v", i, err)
			}
			if err := service.Fence(ctx, first, proof, fmt.Sprintf("198.51.100.%d", i+21), "device-two"); !errors.Is(err, application.ErrLoginOTPInvalid) {
				t.Fatalf("mismatched device %d: %v", i, err)
			}
			if _, _, err := service.Request(ctx, email, fmt.Sprintf("198.51.100.%d", i+41), "device-one", proof); !errors.Is(err, application.ErrLoginOTPCooldown) {
				t.Fatalf("uniform cooldown %d: %v", i, err)
			}
			var fenced *time.Time
			if err := pool.QueryRow(ctx, `SELECT fenced_at FROM login_otp_fence_records WHERE challenge_id=$1`, first).Scan(&fenced); err != nil || fenced != nil {
				t.Fatalf("denial damaged original challenge %d: %v", i, err)
			}
			key, _ := crypt.Email(email)
			if _, err := pool.Exec(ctx, `UPDATE login_otp_budget_events SET occurred_at=occurred_at-interval '61 seconds' WHERE operation=1 AND email_key=$1 AND cooldown_granted`, key[:]); err != nil {
				t.Fatal(err)
			}
			_, _, err = service.Request(ctx, email, fmt.Sprintf("198.51.100.%d", i+61), "device-one", proof)
			var retry *application.LoginOTPRetryAfterError
			if !errors.As(err, &retry) || retry.Seconds < 590 || retry.Seconds > 600 {
				t.Fatalf("active challenge was replaced %d: %v", i, err)
			}
			if err := service.Fence(ctx, first, proof, fmt.Sprintf("198.51.100.%d", i+81), "device-one"); err != nil {
				t.Fatalf("fence before new request %d: %v", i, err)
			}
			if _, _, err = service.Request(ctx, email, fmt.Sprintf("198.51.100.%d", i+101), "device-one", proof); !errors.Is(err, application.ErrLoginOTPCooldown) {
				t.Fatalf("fence bypassed public cooldown: %v", err)
			}
			browser, err := crypt.Browser(proof)
			if err != nil {
				t.Fatal(err)
			}
			expirePublicCooldown(browser[:], key[:])
			second, reused, err := service.Request(ctx, email, fmt.Sprintf("198.51.100.%d", i+61), "device-one", proof)
			if err != nil || reused != proof {
				t.Fatalf("post-cooldown request %d: %v", i, err)
			}
			for _, challenge := range [][]byte{first, second} {
				if err := service.Fence(ctx, challenge, proof, fmt.Sprintf("198.51.100.%d", i+81), "device-one"); err != nil {
					t.Fatalf("matching fence %d: %v", i, err)
				}
			}
		}
		if len(dispatch.codes) != 2 {
			t.Fatalf("only eligible account should receive two codes, got %d", len(dispatch.codes))
		}
	})

	t.Run("legacy active challenge pauses issuance uniformly", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		legacy := challengeFor(250)
		if err := store(userID, legacy, verifier); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_budget_events SET browser_key=NULL WHERE challenge_id=$1`, legacy); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET browser_key=NULL WHERE challenge_id=$1`, legacy); err != nil {
			t.Fatal(err)
		}
		next := challengeFor(251)
		key := sha256.Sum256([]byte("other-account"))
		err := repo.ReserveLoginOTP(ctx, next, verifier, proofHash, bytes.Repeat([]byte{251}, 32), key[:], bytes.Repeat([]byte{252}, 32))
		var retry *application.LoginOTPRetryAfterError
		if !errors.As(err, &retry) || retry.Seconds < 1 {
			t.Fatalf("legacy active challenge did not pause all issuance: %v", err)
		}
		if err = repo.FenceLoginOTP(ctx, legacy, proofHash, bytes.Repeat([]byte{253}, 32)); err != nil {
			t.Fatal(err)
		}
		if err = repo.ReserveLoginOTP(ctx, next, verifier, proofHash, bytes.Repeat([]byte{254}, 32), key[:], bytes.Repeat([]byte{252}, 32)); err != nil {
			t.Fatalf("issuance did not recover after legacy fence: %v", err)
		}
	})

	t.Run("SMTP attempt budget is shared and bounded", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO login_otp_delivery_events(occurred_at) SELECT clock_timestamp() FROM generate_series(1,23)`); err != nil {
			t.Fatal(err)
		}
		other := NewRepository(pool, nil)
		other.ConfigureOTPAccessLifetime(time.Minute)
		type candidate struct {
			email                    string
			id, key, source, browser []byte
		}
		items := make([]candidate, 2)
		for i := range items {
			if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&items[i].email); err != nil {
				t.Fatal(err)
			}
			id := sha256.Sum256([]byte(uuid.NewString()))
			binary.BigEndian.PutUint32(id[:4], testDeadline)
			items[i].id = id[:]
			k := sha256.Sum256([]byte(items[i].email))
			items[i].key = k[:]
			items[i].source = bytes.Repeat([]byte{byte(110 + i)}, 32)
			items[i].browser = bytes.Repeat([]byte{byte(112 + i)}, 32)
		}
		var sent, denied atomic.Int32
		var group sync.WaitGroup
		start := make(chan struct{})
		for i, item := range items {
			group.Add(1)
			go func(i int, item candidate) {
				defer group.Done()
				<-start
				current := repo
				if i == 1 {
					current = other
				}
				err := current.ReserveLoginOTP(ctx, item.id, verifier, proofHash, item.source, item.key, item.browser)
				if errors.Is(err, application.ErrLoginOTPUnavailable) {
					denied.Add(1)
					return
				}
				if err != nil {
					t.Errorf("delivery reservation: %v", err)
					return
				}
				issued, err := current.FinalizeLoginOTP(ctx, item.email, item.id, item.key)
				if err != nil {
					t.Errorf("delivery admission: %v", err)
				} else if issued {
					sent.Add(1)
				} else {
					denied.Add(1)
				}
			}(i, item)
		}
		close(start)
		group.Wait()
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_delivery_events`).Scan(&count); err != nil || count != 24 || sent.Load() != 1 || denied.Load() != 1 {
			t.Fatalf("delivery cap sent=%d denied=%d events=%d err=%v", sent.Load(), denied.Load(), count, err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges WHERE challenge_id=ANY($1::bytea[])`, [][]byte{items[0].id, items[1].id}).Scan(&count); err != nil || count != 1 {
			t.Fatalf("denied delivery allocated a challenge count=%d err=%v", count, err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_delivery_events SET occurred_at=clock_timestamp()-interval '16 minutes'`); err != nil {
			t.Fatal(err)
		}
		var email string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&email); err != nil {
			t.Fatal(err)
		}
		key := sha256.Sum256([]byte(email))
		idHash := sha256.Sum256([]byte(uuid.NewString()))
		binary.BigEndian.PutUint32(idHash[:4], testDeadline)
		id := idHash[:]
		if err := repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{114}, 32), key[:], bytes.Repeat([]byte{115}, 32)); err != nil {
			t.Fatal(err)
		}
		issued, err := repo.FinalizeLoginOTP(ctx, email, id, key[:])
		if err != nil || !issued {
			t.Fatalf("expired delivery budget did not recover: %v", err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_delivery_events`).Scan(&count); err != nil || count != 1 {
			t.Fatalf("delivery cleanup count=%d err=%v", count, err)
		}
	})

	t.Run("recipient issuance window includes distinct attacker browsers", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_delivery_events`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_recipient_events WHERE operation=1`); err != nil {
			t.Fatal(err)
		}
		var email string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&email); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{80}, 32), bytes.Repeat([]byte{81}, 32))
		if err != nil {
			t.Fatal(err)
		}
		other := NewRepository(pool, nil)
		other.ConfigureOTPAccessLifetime(time.Minute)
		secret := bytes.Repeat([]byte{82}, 32)
		dispatch := &otpIntegrationDispatcher{}
		services := []*application.LoginOTP{application.NewLoginOTP(repo, application.NewBrowserSessions(repo, token.NewJWTIssuer(secret), time.Minute, time.Hour), crypt, dispatch), application.NewLoginOTP(other, application.NewBrowserSessions(other, token.NewJWTIssuer(secret), time.Minute, time.Hour), crypt, dispatch)}
		var group sync.WaitGroup
		start := make(chan struct{})
		for i := 0; i < 3; i++ {
			group.Add(1)
			go func(i int) {
				defer group.Done()
				<-start
				challenge, proof, err := services[i%2].Request(ctx, email, fmt.Sprintf("198.51.100.%d", 40+i), "device-attacker", "")
				if err != nil || len(challenge) != 32 || proof == "" {
					t.Errorf("attacker request %d: %v", i, err)
				}
			}(i)
		}
		close(start)
		group.Wait()
		if len(dispatch.codes) != 3 {
			t.Fatalf("attacker issuance count=%d", len(dispatch.codes))
		}
		_, proof, err := crypt.Generate()
		if err != nil {
			t.Fatal(err)
		}
		key, err := crypt.Email(email)
		if err != nil {
			t.Fatal(err)
		}
		var earliest time.Time
		var count int
		if err = pool.QueryRow(ctx, `SELECT count(*),min(occurred_at) FROM login_otp_recipient_events WHERE operation=1 AND recipient_key=$1`, key[:]).Scan(&count, &earliest); err != nil || count != 3 {
			t.Fatal("recipient admissions missing")
		}
		for i := 0; i < 3; i++ {
			challenge, returned, err := services[i%2].Request(ctx, email, fmt.Sprintf("198.51.100.%d", 44+i), "device-victim", proof)
			var retry *application.LoginOTPRetryAfterError
			if !errors.As(err, &retry) || retry.Seconds < 3500 || len(challenge) != 0 || returned != "" {
				t.Fatalf("recipient limit %d: %v", i, err)
			}
		}
		var after time.Time
		if err = pool.QueryRow(ctx, `SELECT count(*),min(occurred_at) FROM login_otp_recipient_events WHERE operation=1 AND recipient_key=$1`, key[:]).Scan(&count, &after); err != nil || count != 3 || !after.Equal(earliest) || len(dispatch.codes) != 3 {
			t.Fatal("denied delivery extended recipient window or sent mail")
		}
		if _, err = pool.Exec(ctx, `UPDATE login_otp_recipient_events SET occurred_at=clock_timestamp()-interval '61 minutes' WHERE id=(SELECT id FROM login_otp_recipient_events WHERE operation=1 AND recipient_key=$1 ORDER BY occurred_at,id LIMIT 1)`, key[:]); err != nil {
			t.Fatal(err)
		}
		victim, reused, err := services[1].Request(ctx, email, "198.51.100.47", "device-victim", proof)
		if err != nil || reused != proof || len(dispatch.codes) != 4 {
			t.Fatalf("recipient window did not reopen: %v", err)
		}
		if _, _, err := services[0].Request(ctx, "other@example.test", "198.51.100.45", "device-victim", proof); !errors.Is(err, application.ErrLoginOTPCooldown) {
			t.Fatalf("same browser bypassed cooldown: %v", err)
		}
		result, err := services[1].Verify(ctx, victim, proof, dispatch.codes[3], "198.51.100.46", "device-victim", "Browser", nil)
		if err != nil || result.Tokens.AccessToken == "" {
			t.Fatalf("victim could not redeem delivered challenge: %v", err)
		}
	})

	t.Run("saturated delivery denies uniformly without replacing an earlier code", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events`); err != nil {
			t.Fatal(err)
		}
		var email, adminEmail string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&email); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at,is_admin) VALUES(now(),true) RETURNING email`).Scan(&adminEmail); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{88}, 32), bytes.Repeat([]byte{89}, 32))
		if err != nil {
			t.Fatal(err)
		}
		dispatch := &otpIntegrationDispatcher{}
		sessions := application.NewBrowserSessions(repo, token.NewJWTIssuer(bytes.Repeat([]byte{90}, 32)), time.Minute, time.Hour)
		service := application.NewLoginOTP(repo, sessions, crypt, dispatch)
		first, proof, err := service.Request(ctx, email, "198.51.100.70", "device-one", "")
		if err != nil || len(dispatch.codes) != 1 {
			t.Fatalf("initial request: %v", err)
		}
		if _, err = pool.Exec(ctx, `INSERT INTO login_otp_delivery_events(occurred_at) SELECT clock_timestamp() FROM generate_series(1,23)`); err != nil {
			t.Fatal(err)
		}
		browser, err := crypt.Browser(proof)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = pool.Exec(ctx, `UPDATE login_otp_budget_events SET occurred_at=occurred_at-interval '61 seconds' WHERE operation=1 AND browser_key=$1 AND cooldown_granted`, browser[:]); err != nil {
			t.Fatal(err)
		}
		_, _, err = service.Request(ctx, email, "198.51.100.71", "device-one", proof)
		var retry *application.LoginOTPRetryAfterError
		if !errors.As(err, &retry) || retry.Seconds < 590 || retry.Seconds > 600 || len(dispatch.codes) != 1 {
			t.Fatalf("usable challenge replaced: %v", err)
		}
		var before, after int
		if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges`).Scan(&before); err != nil {
			t.Fatal(err)
		}
		for i, address := range []string{email, "capacity-missing@example.test", adminEmail} {
			challenge, proof, err := service.Request(ctx, address, fmt.Sprintf("198.51.100.%d", 73+i), "device-other", "")
			if !errors.Is(err, application.ErrLoginOTPUnavailable) || len(challenge) != 0 || proof != "" {
				t.Fatalf("capacity outcome %d: %v", i, err)
			}
		}
		if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges`).Scan(&after); err != nil || after != before || len(dispatch.codes) != 1 {
			t.Fatal("saturated capacity allocated a decoy or sent mail")
		}
		result, err := service.Verify(ctx, first, proof, dispatch.codes[0], "198.51.100.76", "device-one", "Browser", nil)
		if err != nil || result.Tokens.AccessToken == "" {
			t.Fatalf("original delivered challenge lost: %v", err)
		}
		if _, err = pool.Exec(ctx, `UPDATE login_otp_delivery_events SET occurred_at=clock_timestamp()-interval '16 minutes'`); err != nil {
			t.Fatal(err)
		}
		recipient, err := crypt.Email(email)
		if err != nil {
			t.Fatal(err)
		}
		expirePublicCooldown(browser[:], recipient[:])
		second, reused, err := service.Request(ctx, email, "198.51.100.72", "device-one", proof)
		if err != nil || reused != proof || bytes.Equal(first, second) || len(dispatch.codes) != 2 {
			t.Fatalf("request after expiry did not recover: %v", err)
		}
	})

	t.Run("failed dispatcher handoff removes unused challenge but retains reservation", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events`); err != nil {
			t.Fatal(err)
		}
		var email string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&email); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{92}, 32), bytes.Repeat([]byte{93}, 32))
		if err != nil {
			t.Fatal(err)
		}
		_, proof, err := crypt.Generate()
		if err != nil {
			t.Fatal(err)
		}
		var challenges, markers int
		if err = pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_challenges),(SELECT count(*) FROM login_otp_fence_records)`).Scan(&challenges, &markers); err != nil {
			t.Fatal(err)
		}
		service := application.NewLoginOTP(repo, nil, crypt, otpRejectHandoff{})
		id, returned, err := service.Request(ctx, email, "198.51.100.91", "device-one", proof)
		if !errors.Is(err, application.ErrLoginOTPUnavailable) || len(id) != 0 || returned != "" {
			t.Fatalf("failed handoff exposed challenge: %v", err)
		}
		var afterChallenges, afterMarkers, slots, granted int
		if err = pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_challenges),(SELECT count(*) FROM login_otp_fence_records),(SELECT count(*) FROM login_otp_delivery_events),(SELECT count(*) FROM login_otp_budget_events WHERE cooldown_granted)`).Scan(&afterChallenges, &afterMarkers, &slots, &granted); err != nil || afterChallenges != challenges || afterMarkers != markers || slots != 1 || granted != 1 {
			t.Fatalf("unused reservation leaked challenges=%d/%d markers=%d/%d slots=%d grants=%d err=%v", afterChallenges, challenges, afterMarkers, markers, slots, granted, err)
		}
		recipientKey, err := crypt.Email(email)
		if err != nil {
			t.Fatal(err)
		}
		var recipientSlots int
		if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=1 AND recipient_key=$1`, recipientKey[:]).Scan(&recipientSlots); err != nil || recipientSlots != 1 {
			t.Fatalf("failed handoff refunded recipient reservation: count=%d err=%v", recipientSlots, err)
		}
		dispatch := &otpIntegrationDispatcher{}
		service = application.NewLoginOTP(repo, application.NewBrowserSessions(repo, token.NewJWTIssuer(bytes.Repeat([]byte{94}, 32)), time.Minute, time.Hour), crypt, dispatch)
		if _, _, err = service.Request(ctx, email, "198.51.100.92", "device-one", proof); !errors.Is(err, application.ErrLoginOTPCooldown) {
			t.Fatalf("failed handoff lost cooldown: %v", err)
		}
		browser, err := crypt.Browser(proof)
		if err != nil {
			t.Fatal(err)
		}
		expirePublicCooldown(browser[:], recipientKey[:])
		id, reused, err := service.Request(ctx, email, "198.51.100.92", "device-one", proof)
		if err != nil || reused != proof || len(dispatch.codes) != 1 {
			t.Fatalf("same proof could not retry: %v", err)
		}
		if err = repo.CancelLoginOTPReservation(ctx, id); !errors.Is(err, application.ErrLoginOTPUnavailable) {
			t.Fatalf("promoted challenge was canceled: %v", err)
		}
		result, err := service.Verify(ctx, id, proof, dispatch.codes[0], "198.51.100.93", "device-one", "Browser", nil)
		if err != nil || result.Tokens.AccessToken == "" {
			t.Fatalf("promoted code was invalidated: %v", err)
		}
	})

	t.Run("failed handoff cleanup expires uniformly without refunding recipient reservation", func(t *testing.T) {
		var eligible string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&eligible); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{92}, 32), bytes.Repeat([]byte{93}, 32))
		if err != nil {
			t.Fatal(err)
		}
		for i, address := range []string{eligible, "missing-pending@example.test"} {
			if _, err = pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
				t.Fatal(err)
			}
			_, proof, err := crypt.Generate()
			if err != nil {
				t.Fatal(err)
			}
			failing := &otpFailCancelRepo{LoginOTPRepository: repo}
			service := application.NewLoginOTP(failing, nil, crypt, otpRejectHandoff{})
			id, returned, err := service.Request(ctx, address, fmt.Sprintf("198.51.100.%d", 90+i), "device-one", proof)
			if !errors.Is(err, application.ErrLoginOTPUnavailable) || len(id) != 0 || returned != "" || len(failing.challenge) != 32 {
				t.Fatalf("handoff failure: %v", err)
			}
			var pending time.Time
			if err = pool.QueryRow(ctx, `SELECT delivery_pending_until FROM login_otp_challenges WHERE challenge_id=$1`, failing.challenge).Scan(&pending); err != nil || time.Until(pending) > 26*time.Second {
				t.Fatal("failed cleanup did not retain bounded pending deadline")
			}
			if _, err = pool.Exec(ctx, `UPDATE login_otp_challenges SET delivery_pending_until=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, failing.challenge); err != nil {
				t.Fatal(err)
			}
			dispatch := &otpIntegrationDispatcher{}
			service = application.NewLoginOTP(repo, nil, crypt, dispatch)
			id, returned, err = service.Request(ctx, address, fmt.Sprintf("198.51.100.%d", 95+i), "device-one", proof)
			if !errors.Is(err, application.ErrLoginOTPCooldown) || len(id) != 0 || returned != "" {
				t.Fatalf("expired pending reservation lost public cooldown: %v", err)
			}
			key, err := crypt.Email(address)
			if err != nil {
				t.Fatal(err)
			}
			var reservations, oldChallenge, oldMarker int
			if err = pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_recipient_events WHERE operation=1 AND recipient_key=$2),(SELECT count(*) FROM login_otp_challenges WHERE challenge_id=$1),(SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$1)`, failing.challenge, key[:]).Scan(&reservations, &oldChallenge, &oldMarker); err != nil || reservations != 1 || oldChallenge != 0 || oldMarker != 1 {
				t.Fatalf("reconciliation reservations=%d old=%d marker=%d err=%v", reservations, oldChallenge, oldMarker, err)
			}
			var verifierCleared bool
			if err = pool.QueryRow(ctx, `SELECT verifier=email_key FROM login_otp_fence_records WHERE challenge_id=$1`, failing.challenge).Scan(&verifierCleared); err != nil || !verifierCleared {
				t.Fatal("unsent verifier survived reconciliation")
			}
			browser, err := crypt.Browser(proof)
			if err != nil {
				t.Fatal(err)
			}
			expirePublicCooldown(browser[:], key[:])
			id, returned, err = service.Request(ctx, address, fmt.Sprintf("198.51.100.%d", 100+i), "device-one", proof)
			if err != nil || len(id) != 32 || returned != proof {
				t.Fatalf("cooldown did not expire: %v", err)
			}
			if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=1 AND recipient_key=$1`, key[:]).Scan(&reservations); err != nil || reservations != 2 {
				t.Fatalf("recipient reservations=%d err=%v", reservations, err)
			}
		}
	})

	t.Run("shutdown of three queued real and decoy jobs expires pending challenges", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
			t.Fatal(err)
		}
		var first, real string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&first); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&real); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{92}, 32), bytes.Repeat([]byte{93}, 32))
		if err != nil {
			t.Fatal(err)
		}
		started := make(chan struct{})
		dispatcher, err := email.NewLoginDispatcher(otpBlockingSender{started: started}, 1, 3)
		if err != nil {
			t.Fatal(err)
		}
		service := application.NewLoginOTP(repo, nil, crypt, dispatcher)
		if _, _, err = service.Request(ctx, first, "198.51.100.101", "device-one", ""); err != nil {
			t.Fatal(err)
		}
		select {
		case <-started:
		case <-time.After(3 * time.Second):
			t.Fatal("worker did not begin sending")
		}
		addresses := []string{real, "shutdown-decoy-a@example.test", "shutdown-decoy-b@example.test"}
		ids := make([][]byte, 3)
		proofs := make([]string, 3)
		for i, address := range addresses {
			ids[i], proofs[i], err = service.Request(ctx, address, fmt.Sprintf("198.51.100.%d", 102+i), "device-one", "")
			if err != nil {
				t.Fatal(err)
			}
		}
		closeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if err = dispatcher.Close(closeCtx); err != nil {
			t.Fatal(err)
		}
		if _, err = pool.Exec(ctx, `UPDATE login_otp_challenges SET delivery_pending_until=clock_timestamp()-interval '1 second' WHERE challenge_id=ANY($1::bytea[])`, ids); err != nil {
			t.Fatal(err)
		}
		retry := application.NewLoginOTP(repo, nil, crypt, &otpIntegrationDispatcher{})
		for i, address := range addresses {
			id, proof, err := retry.Request(ctx, address, fmt.Sprintf("198.51.100.%d", 110+i), "device-one", proofs[i])
			if !errors.Is(err, application.ErrLoginOTPCooldown) || len(id) != 0 || proof != "" {
				t.Fatalf("queued public cooldown %d: %v", i, err)
			}
			key, err := crypt.Email(address)
			if err != nil {
				t.Fatal(err)
			}
			var count int
			if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_recipient_events WHERE operation=1 AND recipient_key=$1`, key[:]).Scan(&count); err != nil || count != 1 {
				t.Fatalf("queued recipient reservation count=%d err=%v", count, err)
			}
			browser, err := crypt.Browser(proofs[i])
			if err != nil {
				t.Fatal(err)
			}
			expirePublicCooldown(browser[:], key[:])
			id, proof, err = retry.Request(ctx, address, fmt.Sprintf("198.51.100.%d", 120+i), "device-one", proofs[i])
			if err != nil || len(id) != 32 || proof != proofs[i] {
				t.Fatalf("queued cooldown did not expire %d: %v", i, err)
			}
		}
	})

	t.Run("reservation cancellation races do not invalidate issued or fenced codes", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		var email string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id,email`).Scan(&userID, &email); err != nil {
			t.Fatal(err)
		}
		idHash := sha256.Sum256([]byte(uuid.NewString()))
		binary.BigEndian.PutUint32(idHash[:4], testDeadline)
		id := idHash[:]
		key := sha256.Sum256([]byte(email))
		browser := sha256.Sum256([]byte("cancel-browser"))
		if err := repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{95}, 32), key[:], browser[:]); err != nil {
			t.Fatal(err)
		}
		userLock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer userLock.Rollback(ctx)
		if _, err = userLock.Exec(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, userID); err != nil {
			t.Fatal(err)
		}
		type outcome struct {
			issued bool
			err    error
		}
		done := make(chan outcome, 1)
		go func() { issued, err := repo.FinalizeLoginOTP(ctx, email, id, key[:]); done <- outcome{issued, err} }()
		deadline := time.Now().Add(3 * time.Second)
		for {
			var blocked bool
			if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%SELECT id,session_version,NOT is_admin%FROM users%')`).Scan(&blocked); err != nil {
				t.Fatal(err)
			}
			if blocked {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("finalizer did not wait for account")
			}
			time.Sleep(10 * time.Millisecond)
		}
		if err = repo.CancelLoginOTPReservation(ctx, id); err != nil {
			t.Fatalf("cancel waited on account: %v", err)
		}
		if err = userLock.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		result := <-done
		if result.err != nil || result.issued {
			t.Fatalf("canceled reservation promoted: %v", result.err)
		}
		var challenges, markers, slots int
		if err = pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM login_otp_challenges WHERE challenge_id=$1),(SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$1),(SELECT count(*) FROM login_otp_delivery_events WHERE challenge_id=$1)`, id).Scan(&challenges, &markers, &slots); err != nil || challenges != 0 || markers != 0 || slots != 1 {
			t.Fatal("canceled reservation retained credential material")
		}
		nextHash := sha256.Sum256([]byte(uuid.NewString()))
		binary.BigEndian.PutUint32(nextHash[:4], testDeadline)
		next := nextHash[:]
		if err = repo.ReserveLoginOTP(ctx, next, verifier, proofHash, bytes.Repeat([]byte{96}, 32), key[:], browser[:]); !errors.Is(err, application.ErrLoginOTPCooldown) {
			t.Fatalf("canceled reservation lost public cooldown: %v", err)
		}
		expirePublicCooldown(browser[:], key[:])
		if err = repo.ReserveLoginOTP(ctx, next, verifier, proofHash, bytes.Repeat([]byte{96}, 32), key[:], browser[:]); err != nil {
			t.Fatalf("canceled cooldown did not expire: %v", err)
		}
		if err = repo.FenceLoginOTP(ctx, next, proofHash, bytes.Repeat([]byte{97}, 32)); err != nil {
			t.Fatal(err)
		}
		if err = repo.CancelLoginOTPReservation(ctx, next); !errors.Is(err, application.ErrLoginOTPUnavailable) {
			t.Fatalf("fenced marker was canceled: %v", err)
		}
		if _, err = pool.Exec(ctx, `UPDATE login_otp_challenges SET delivery_pending_until=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, next); err != nil {
			t.Fatal(err)
		}
		probeHash := sha256.Sum256([]byte(uuid.NewString()))
		binary.BigEndian.PutUint32(probeHash[:4], testDeadline)
		if err = repo.ReserveLoginOTP(ctx, probeHash[:], verifier, proofHash, bytes.Repeat([]byte{98}, 32), bytes.Repeat([]byte{99}, 32), bytes.Repeat([]byte{100}, 32)); err != nil {
			t.Fatal(err)
		}
		if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_fence_records WHERE challenge_id=$1 AND fenced_at IS NOT NULL`, next).Scan(&markers); err != nil || markers != 1 {
			t.Fatal("authoritative fence was removed")
		}
		if err = pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_challenges WHERE challenge_id=$1`, next).Scan(&challenges); err != nil || challenges != 1 {
			t.Fatal("fenced pending challenge was removed by reconciliation")
		}
	})

	t.Run("browser proof issuance quota is shared and bounded", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		emails := make([]string, 3)
		for i := range emails {
			if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&emails[i]); err != nil {
				t.Fatal(err)
			}
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{83}, 32), bytes.Repeat([]byte{84}, 32))
		if err != nil {
			t.Fatal(err)
		}
		dispatch := &otpIntegrationDispatcher{}
		service := application.NewLoginOTP(repo, nil, crypt, dispatch)
		_, proof, err := service.Request(ctx, emails[0], "198.51.100.51", "device-one", "")
		if err != nil {
			t.Fatal(err)
		}
		browser, err := crypt.Browser(proof)
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 2; i++ {
			if _, err := pool.Exec(ctx, `UPDATE login_otp_budget_events SET occurred_at=occurred_at-interval '61 seconds' WHERE operation=1 AND browser_key=$1 AND cooldown_granted`, browser[:]); err != nil {
				t.Fatal(err)
			}
			if _, _, err := service.Request(ctx, emails[i+1], fmt.Sprintf("198.51.100.%d", 52+i), "device-one", proof); err != nil {
				t.Fatalf("browser issuance %d: %v", i, err)
			}
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_budget_events SET occurred_at=occurred_at-interval '61 seconds' WHERE operation=1 AND browser_key=$1 AND cooldown_granted`, browser[:]); err != nil {
			t.Fatal(err)
		}
		if _, _, err := service.Request(ctx, "different@example.test", "198.51.100.54", "device-two", proof); !errors.Is(err, application.ErrLoginOTPCooldown) {
			t.Fatalf("browser quota bypassed by email/device/source: %v", err)
		}
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_otp_budget_events WHERE operation=1 AND browser_key=$1 AND cooldown_granted`, browser[:]).Scan(&count); err != nil || count != 3 || len(dispatch.codes) != 3 {
			t.Fatalf("browser budget count=%d deliveries=%d err=%v", count, len(dispatch.codes), err)
		}
	})

	t.Run("application flow binds browser and device across tabs", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		var email string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id,email`).Scan(&userID, &email); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{41}, 32), bytes.Repeat([]byte{42}, 32))
		if err != nil {
			t.Fatal(err)
		}
		dispatch := &otpIntegrationDispatcher{}
		sessions := application.NewBrowserSessions(repo, token.NewJWTIssuer(bytes.Repeat([]byte{43}, 32)), time.Minute, time.Hour)
		service := application.NewLoginOTP(repo, sessions, crypt, dispatch)
		first, proof, err := service.Request(ctx, email, "198.51.100.1", "device-one", "")
		if err != nil || len(dispatch.codes) != 1 {
			t.Fatalf("first request: %v", err)
		}
		firstCode := dispatch.codes[0]
		if _, err := pool.Exec(ctx, `UPDATE login_otp_budget_events SET occurred_at=occurred_at-interval '61 seconds' WHERE operation=1`); err != nil {
			t.Fatal(err)
		}
		if _, _, err := service.Request(ctx, email, "198.51.100.2", "device-one", proof); !errors.Is(err, application.ErrLoginOTPCooldown) || len(dispatch.codes) != 1 {
			t.Fatalf("active challenge was replaced: %v", err)
		}
		if _, err = service.Verify(ctx, first, proof, firstCode, "198.51.100.3", "device-two", "Browser", nil); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("other device accepted: %v", err)
		}
		emailKey, _ := crypt.Email(email)
		var attempts, events int
		if err := pool.QueryRow(ctx, `SELECT attempts,(SELECT count(*) FROM login_otp_recipient_events WHERE operation=2 AND recipient_key=$2) FROM login_otp_fence_records WHERE challenge_id=$1`, first, emailKey[:]).Scan(&attempts, &events); err != nil || attempts != 0 || events != 0 {
			t.Fatalf("other device charged victim attempts=%d events=%d err=%v", attempts, events, err)
		}
		result, err := service.Verify(ctx, first, proof, firstCode, "198.51.100.4", "device-one", "Browser", nil)
		if err != nil || result.Tokens.AccessToken == "" || result.Tokens.RefreshToken == "" {
			t.Fatalf("original challenge lost after resend: %v", err)
		}
		if _, _, err = service.Request(ctx, email, "198.51.100.6", "device-one", proof); !errors.Is(err, application.ErrLoginOTPCooldown) {
			t.Fatalf("redeemed challenge lost public cooldown: %v", err)
		}
		browser, err := crypt.Browser(proof)
		if err != nil {
			t.Fatal(err)
		}
		expirePublicCooldown(browser[:], emailKey[:])
		second, reused, err := service.Request(ctx, email, "198.51.100.6", "device-one", proof)
		if err != nil || reused != proof || len(dispatch.codes) != 2 {
			t.Fatalf("request after original consumed: %v", err)
		}
		result, err = service.Verify(ctx, second, proof, dispatch.codes[1], "198.51.100.7", "device-one", "Browser", nil)
		if err != nil || result.Tokens.AccessToken == "" || result.Tokens.RefreshToken == "" {
			t.Fatalf("second verification: %v", err)
		}
		if _, err = service.Verify(ctx, first, proof, firstCode, "198.51.100.5", "device-one", "Browser", nil); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("replay accepted: %v", err)
		}
	})

	t.Run("active challenge survives admission-event cleanup", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events`); err != nil {
			t.Fatal(err)
		}
		var email string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&email); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{86}, 32), bytes.Repeat([]byte{87}, 32))
		if err != nil {
			t.Fatal(err)
		}
		dispatch := &otpIntegrationDispatcher{}
		sessions := application.NewBrowserSessions(repo, token.NewJWTIssuer(bytes.Repeat([]byte{88}, 32)), time.Minute, time.Hour)
		service := application.NewLoginOTP(repo, sessions, crypt, dispatch)
		challenge, proof, err := service.Request(ctx, email, "198.51.100.61", "device-one", "")
		if err != nil || len(dispatch.codes) != 1 {
			t.Fatalf("initial request: %v", err)
		}
		if _, err = pool.Exec(ctx, `DELETE FROM login_otp_budget_events WHERE challenge_id=$1`, challenge); err != nil {
			t.Fatal(err)
		}
		_, _, err = service.Request(ctx, email, "198.51.100.62", "device-one", proof)
		var retry *application.LoginOTPRetryAfterError
		if !errors.As(err, &retry) || retry.Seconds < 1 || len(dispatch.codes) != 1 {
			t.Fatalf("event cleanup replaced active challenge: %v", err)
		}
		result, err := service.Verify(ctx, challenge, proof, dispatch.codes[0], "198.51.100.63", "device-one", "Browser", nil)
		if err != nil || result.Tokens.AccessToken == "" {
			t.Fatalf("active code was lost: %v", err)
		}
	})

	t.Run("parallel first-tab proofs preserve both usable challenges", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events`); err != nil {
			t.Fatal(err)
		}
		var email string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&email); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{85}, 32), bytes.Repeat([]byte{86}, 32))
		if err != nil {
			t.Fatal(err)
		}
		dispatch := &otpIntegrationDispatcher{}
		sessions := application.NewBrowserSessions(repo, token.NewJWTIssuer(bytes.Repeat([]byte{87}, 32)), time.Minute, time.Hour)
		service := application.NewLoginOTP(repo, sessions, crypt, dispatch)
		first, proofA, err := service.Request(ctx, email, "198.51.100.55", "device-one", "")
		if err != nil {
			t.Fatal(err)
		}
		second, proofB, err := service.Request(ctx, email, "198.51.100.56", "device-one", "")
		if err != nil || proofA == proofB || len(dispatch.codes) != 2 {
			t.Fatalf("parallel first-tab setup: %v", err)
		}
		allow, err := httptransport.NewIPAllowlist("127.0.0.1/32", "172.30.0.250/32")
		if err != nil {
			t.Fatal(err)
		}
		base := httptransport.NewHandler(nil, nil, nil, allow, map[string]struct{}{"https://chat.localhost": {}}, "")
		handler := httptransport.NewBrowserV2Handler(base, nil, nil, nil, nil)
		handler.SetLoginOTP(service, "https://chat.localhost")
		request := httptest.NewRequest("POST", "https://auth.localhost/api/auth/v2/login/code/request", strings.NewReader(fmt.Sprintf(`{"email":%q,"device_id":"device-one"}`, email)))
		request.Host = "auth.localhost"
		request.RemoteAddr = "172.30.0.250:5000"
		request.Header.Set("Origin", "https://chat.localhost")
		request.Header.Set("X-Forwarded-For", "198.51.100.57")
		request.Header.Set("Content-Type", "application/json")
		request.AddCookie(&http.Cookie{Name: "zwei_otp_proof", Value: proofB})
		request.AddCookie(&http.Cookie{Name: "zwei_otp_ch_" + base64.RawURLEncoding.EncodeToString(first), Value: proofA})
		request.AddCookie(&http.Cookie{Name: "zwei_otp_ch_" + base64.RawURLEncoding.EncodeToString(second), Value: proofB})
		response := httptest.NewRecorder()
		handler.RequestLoginOTP(response, request)
		if response.Code != 429 || response.Header().Get("Retry-After") == "" || len(response.Result().Cookies()) != 0 || len(dispatch.codes) != 2 {
			t.Fatal("parallel proofs allowed an active challenge to be replaced")
		}
		for i, item := range []struct {
			id          []byte
			proof, code string
		}{{first, proofA, dispatch.codes[0]}, {second, proofB, dispatch.codes[1]}} {
			result, err := service.Verify(ctx, item.id, item.proof, item.code, fmt.Sprintf("198.51.100.%d", 58+i), "device-one", "Browser", nil)
			if err != nil || result.Tokens.AccessToken == "" {
				t.Fatalf("preserved tab %d: %v", i, err)
			}
		}
	})

	t.Run("fence serializes in flight verification and retires only its head", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		challenge := challengeFor(31)
		if err := store(userID, challenge, verifier); err != nil {
			t.Fatal(err)
		}
		p := application.RedeemLoginOTPParams{ChallengeID: challenge, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{32}, 32), ClientDeviceID: "device-123", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{33}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		started, release := make(chan struct{}), make(chan struct{})
		var releaseOnce sync.Once
		defer releaseOnce.Do(func() { close(release) })
		verifyDone := make(chan error, 1)
		go func() {
			verifyDone <- repo.RedeemLoginOTP(ctx, p, func(user.Session) error { close(started); <-release; return nil })
		}()
		<-started
		bounded, cancel := context.WithTimeout(ctx, time.Second)
		if err := repo.FenceLoginOTP(bounded, challenge, proofHash, bytes.Repeat([]byte{34}, 32)); err != nil {
			cancel()
			t.Fatalf("fence must not wait on issuer: %v", err)
		}
		cancel()
		releaseOnce.Do(func() { close(release) })
		if err := <-verifyDone; !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("fence winner verification: %v", err)
		}
		var cleared bool
		var version int64
		var sessionCount int
		if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM sessions WHERE refresh_token_hash=$1), (SELECT session_version FROM users WHERE id=$2)`, p.RefreshHash, userID).Scan(&sessionCount, &version); err != nil || sessionCount != 0 || version != 1 {
			t.Fatalf("fence winner leaked session count=%d version=%d err=%v", sessionCount, version, err)
		}
		if err := repo.FenceLoginOTP(ctx, challenge, proofHash, bytes.Repeat([]byte{45}, 32)); err != nil {
			t.Fatalf("fence retry: %v", err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_challenges WHERE challenge_id=$1`, challenge); err != nil {
			t.Fatal(err)
		}
		if err := repo.FenceLoginOTP(ctx, challenge, proofHash, bytes.Repeat([]byte{35}, 32)); err != nil {
			t.Fatalf("authoritative fence must outlive challenge: %v", err)
		}
		second := challengeFor(36)
		if err := store(userID, second, verifier); err != nil {
			t.Fatal(err)
		}
		if err := repo.FenceLoginOTP(ctx, second, proofHash, bytes.Repeat([]byte{37}, 32)); err != nil {
			t.Fatal(err)
		}
		p.ChallengeID, p.Browser, p.Generation = second, uuid.New(), uuid.New()
		p.RefreshHash = bytes.Repeat([]byte{38}, 32)
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("verification after fence: %v", err)
		}
		third := challengeFor(39)
		if err := store(userID, third, verifier); err != nil {
			t.Fatal(err)
		}
		p.ChallengeID, p.Browser, p.Generation = third, uuid.New(), uuid.New()
		p.RefreshHash = bytes.Repeat([]byte{40}, 32)
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
			t.Fatal(err)
		}
		rotatedHash := bytes.Repeat([]byte{46}, 32)
		if err := repo.RotateBrowserSession(ctx, p.Browser, p.Generation, p.RefreshHash, rotatedHash, time.Now().Add(time.Hour), func(user.Session) error { return nil }); err != nil {
			t.Fatalf("rotate before fence: %v", err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, third); err != nil {
			t.Fatal(err)
		}
		syncExpiry(third)
		if err := repo.FenceLoginOTP(ctx, third, proofHash, bytes.Repeat([]byte{41}, 32)); err != nil {
			t.Fatalf("fence after cleanup: %v", err)
		}
		identity := sharedauth.Identity{UserID: userID, SessionVersion: 1, DeviceID: "device", BrowserID: p.Browser, BrowserGeneration: p.Generation}
		if err := sharedauth.NewSessionValidator(pool, nil).Validate(ctx, identity, true); !errors.Is(err, sharedauth.ErrSessionInvalid) {
			t.Fatal("fenced rotated generation still validates")
		}
		if err := repo.RotateBrowserSession(ctx, p.Browser, p.Generation, rotatedHash, bytes.Repeat([]byte{47}, 32), time.Now().Add(time.Hour), func(user.Session) error { return nil }); !errors.Is(err, application.ErrRefreshToken) {
			t.Fatalf("fenced refresh rotated: %v", err)
		}
		fourth := challengeFor(42)
		if err := store(userID, fourth, verifier); err != nil {
			t.Fatal(err)
		}
		p.ChallengeID, p.Browser, p.Generation = fourth, uuid.New(), uuid.New()
		p.RefreshHash = bytes.Repeat([]byte{43}, 32)
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
			t.Fatal(err)
		}
		var newUser, newDevice uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&newUser); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO devices(user_id,client_device_id) VALUES($1,'replacement-device') RETURNING id`, newUser).Scan(&newDevice); err != nil {
			t.Fatal(err)
		}
		newGeneration := uuid.New()
		newHash := bytes.Repeat([]byte{48}, 32)
		if err := repo.ReplaceBrowserSession(ctx, p.Browser, p.Generation, p.RefreshHash, newGeneration, newUser, newDevice, newHash, 1, time.Now().Add(time.Hour), func(user.Session) error { return nil }); err != nil {
			t.Fatalf("explicit replacement: %v", err)
		}
		if err := repo.FenceLoginOTP(ctx, fourth, proofHash, bytes.Repeat([]byte{44}, 32)); err != nil {
			t.Fatal(err)
		}
		var remaining uuid.UUID
		if err := pool.QueryRow(ctx, `SELECT generation FROM browser_auth_heads WHERE browser_id=$1 AND current_refresh_hash IS NOT NULL`, p.Browser).Scan(&remaining); err != nil || remaining != newGeneration {
			t.Fatal("fence touched unrelated newer generation")
		}
		if err := pool.QueryRow(ctx, `SELECT otp_fence_id IS NULL FROM browser_auth_heads WHERE browser_id=$1`, p.Browser).Scan(&cleared); err != nil || !cleared {
			t.Fatal("replacement inherited old fence")
		}
		newIdentity := sharedauth.Identity{UserID: newUser, DeviceID: newDevice.String(), SessionVersion: 1, BrowserID: p.Browser, BrowserGeneration: newGeneration}
		if err := sharedauth.NewSessionValidator(pool, nil).Validate(ctx, newIdentity, true); err != nil {
			t.Fatal("fence touched replacement account")
		}
	})

	t.Run("cancelled verification can be fenced before issuer returns", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		id := challengeFor(60)
		if err := store(userID, id, verifier); err != nil {
			t.Fatal(err)
		}
		p := application.RedeemLoginOTPParams{ChallengeID: id, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{60}, 32), ClientDeviceID: "cancel-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{60}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		verifyCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		entered, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		defer once.Do(func() { close(release) })
		done := make(chan error, 1)
		go func() {
			done <- repo.RedeemLoginOTP(verifyCtx, p, func(user.Session) error { close(entered); <-release; return nil })
		}()
		<-entered
		cancel()
		bounded, stop := context.WithTimeout(ctx, time.Second)
		err := repo.FenceLoginOTP(bounded, id, proofHash, bytes.Repeat([]byte{61}, 32))
		stop()
		if err != nil {
			t.Fatalf("cancelled verification fence: %v", err)
		}
		once.Do(func() { close(release) })
		if err = <-done; err == nil {
			t.Fatal("cancelled verification committed")
		}
		var count int
		if err = pool.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1`, p.RefreshHash).Scan(&count); err != nil || count != 0 {
			t.Fatal("cancelled verification left a session")
		}
		if err = repo.FenceLoginOTP(ctx, id, proofHash, bytes.Repeat([]byte{62}, 32)); err != nil {
			t.Fatalf("cancel fence retry: %v", err)
		}
	})

	t.Run("wrong-code outcome is request-local under concurrent verification", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		id := challengeFor(64)
		if err := store(userID, id, verifier); err != nil {
			t.Fatal(err)
		}
		p := application.RedeemLoginOTPParams{ChallengeID: id, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{64}, 32), ClientDeviceID: "wrong-code-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{64}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		entered, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		defer once.Do(func() { close(release) })
		done := make(chan error, 1)
		go func() {
			done <- repo.RedeemLoginOTP(ctx, p, func(user.Session) error { close(entered); <-release; return nil })
		}()
		<-entered
		wrong := p
		wrong.SourceKey = bytes.Repeat([]byte{63}, 32)
		wrong.Verifier = bytes.Repeat([]byte{99}, 32)
		var callback atomic.Bool
		if err := repo.RedeemLoginOTP(ctx, wrong, func(user.Session) error { callback.Store(true); return nil }); !errors.Is(err, application.ErrLoginOTPWrongCode) || callback.Load() {
			t.Fatalf("wrong-code outcome: %v", err)
		}
		once.Do(func() { close(release) })
		if err := <-done; err != nil {
			t.Fatalf("independent valid verification: %v", err)
		}
	})

	t.Run("fence rolls back invitation replacement", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		challenge := challengeFor(205)
		if err := store(userID, challenge, verifier); err != nil {
			t.Fatal(err)
		}
		oldToken := "invitation-fence-refresh"
		oldHash := sha256.Sum256([]byte(oldToken))
		p := application.RedeemLoginOTPParams{ChallengeID: challenge, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{205}, 32), ClientDeviceID: "invite-owner-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: oldHash[:], RefreshExpiresAt: time.Now().Add(time.Hour)}
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
			t.Fatal(err)
		}
		email := "invite-fence-" + uuid.NewString() + "@example.test"
		invitation := sha256.Sum256([]byte(uuid.NewString()))
		if _, err := pool.Exec(ctx, `INSERT INTO invitation_codes(email,code_hash,created_by,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, email, invitation[:], userID); err != nil {
			t.Fatal(err)
		}
		params := application.CreateUserParams{Email: email, PasswordHash: "hash", DisplayName: "Invited", ClientDeviceID: "invite-new-device", InvitationCode: invitation[:]}
		current := &application.BrowserCredential{BrowserID: p.Browser, Generation: p.Generation, RefreshToken: oldToken}
		next := sha256.Sum256([]byte(uuid.NewString()))
		entered, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		defer once.Do(func() { close(release) })
		done := make(chan error, 1)
		go func() {
			done <- repo.RegisterBrowserInvitation(ctx, params, current, p.Browser, uuid.New(), next[:], time.Now().Add(time.Hour), func(user.Session) error { close(entered); <-release; return nil })
		}()
		<-entered
		bounded, cancel := context.WithTimeout(ctx, time.Second)
		err := repo.FenceLoginOTP(bounded, challenge, proofHash, bytes.Repeat([]byte{206}, 32))
		cancel()
		if err != nil {
			t.Fatalf("fence waited on registration: %v", err)
		}
		once.Do(func() { close(release) })
		if err = <-done; !errors.Is(err, application.ErrRefreshToken) {
			t.Fatalf("fenced invitation committed: %v", err)
		}
		var users, sessions int
		var redeemed, headUnchanged bool
		if err = pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM users WHERE email=$1),(SELECT count(*) FROM sessions WHERE refresh_token_hash=$2),(SELECT redeemed_at IS NOT NULL FROM invitation_codes WHERE code_hash=$3),(SELECT generation=$4 AND current_refresh_hash=$5 FROM browser_auth_heads WHERE browser_id=$6)`, email, next[:], invitation[:], p.Generation, oldHash[:], p.Browser).Scan(&users, &sessions, &redeemed, &headUnchanged); err != nil || users != 0 || sessions != 0 || redeemed || !headUnchanged {
			t.Fatalf("invitation rollback users=%d sessions=%d redeemed=%v unchanged=%v err=%v", users, sessions, redeemed, headUnchanged, err)
		}
	})

	t.Run("invitation replacement rechecks expiry after issuance", func(t *testing.T) {
		for i, kind := range []string{"old-refresh", "invitation"} {
			if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
				t.Fatal(err)
			}
			var userID uuid.UUID
			if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
				t.Fatal(err)
			}
			challenge := challengeFor(byte(214 + i))
			if err := store(userID, challenge, verifier); err != nil {
				t.Fatal(err)
			}
			oldToken := uuid.NewString()
			oldHash := sha256.Sum256([]byte(oldToken))
			p := application.RedeemLoginOTPParams{ChallengeID: challenge, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{byte(214 + i)}, 32), ClientDeviceID: "invite-expiry-owner", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: oldHash[:], RefreshExpiresAt: time.Now().Add(time.Hour)}
			if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
				t.Fatal(err)
			}
			email := "expiry-invite-" + uuid.NewString() + "@example.test"
			invitation := sha256.Sum256([]byte(uuid.NewString()))
			if _, err := pool.Exec(ctx, `INSERT INTO invitation_codes(email,code_hash,created_by,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, email, invitation[:], userID); err != nil {
				t.Fatal(err)
			}
			if kind == "old-refresh" {
				if _, err := pool.Exec(ctx, `UPDATE sessions SET expires_at=clock_timestamp()+interval '300 milliseconds' WHERE refresh_token_hash=$1`, oldHash[:]); err != nil {
					t.Fatal(err)
				}
			} else {
				if _, err := pool.Exec(ctx, `UPDATE invitation_codes SET expires_at=clock_timestamp()+interval '300 milliseconds' WHERE code_hash=$1`, invitation[:]); err != nil {
					t.Fatal(err)
				}
			}
			params := application.CreateUserParams{Email: email, PasswordHash: "hash", DisplayName: "Invited", ClientDeviceID: "invite-new-device", InvitationCode: invitation[:]}
			current := &application.BrowserCredential{BrowserID: p.Browser, Generation: p.Generation, RefreshToken: oldToken}
			next := sha256.Sum256([]byte(uuid.NewString()))
			err := repo.RegisterBrowserInvitation(ctx, params, current, p.Browser, uuid.New(), next[:], time.Now().Add(time.Hour), func(user.Session) error { time.Sleep(400 * time.Millisecond); return nil })
			want := application.ErrRefreshToken
			if kind == "invitation" {
				want = application.ErrInvitationInvalid
			}
			if !errors.Is(err, want) {
				t.Fatalf("%s expiry: %v", kind, err)
			}
			var count int
			var redeemed bool
			if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM users WHERE email=$1),(SELECT redeemed_at IS NOT NULL FROM invitation_codes WHERE code_hash=$2)`, email, invitation[:]).Scan(&count, &redeemed); err != nil || count != 0 || redeemed {
				t.Fatal("expired invitation transaction committed")
			}
		}
	})

	t.Run("fence rolls back bearer and proof logout", func(t *testing.T) {
		for i, kind := range []string{"bearer", "proof", "proof-expired"} {
			t.Run(kind, func(t *testing.T) {
				if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
					t.Fatal(err)
				}
				var userID uuid.UUID
				if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
					t.Fatal(err)
				}
				challenge := challengeFor(byte(207 + i))
				if err := store(userID, challenge, verifier); err != nil {
					t.Fatal(err)
				}
				p := application.RedeemLoginOTPParams{ChallengeID: challenge, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{byte(207 + i)}, 32), ClientDeviceID: "logout-fence-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{byte(209 + i)}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
				if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
					t.Fatal(err)
				}
				if kind == "proof-expired" {
					if _, err := pool.Exec(ctx, `UPDATE sessions SET expires_at=clock_timestamp()+interval '800 milliseconds' WHERE refresh_token_hash=$1`, p.RefreshHash); err != nil {
						t.Fatal(err)
					}
				}
				var device uuid.UUID
				if err := pool.QueryRow(ctx, `SELECT device_id FROM sessions WHERE refresh_token_hash=$1`, p.RefreshHash).Scan(&device); err != nil {
					t.Fatal(err)
				}
				if _, err := pool.Exec(ctx, `INSERT INTO push_subscriptions(user_id,device_id) VALUES($1,$2)`, userID, device); err != nil {
					t.Fatal(err)
				}
				hold, err := pool.Begin(ctx)
				if err != nil {
					t.Fatal(err)
				}
				defer hold.Rollback(ctx)
				if _, err = hold.Exec(ctx, `SELECT user_id FROM push_subscriptions WHERE user_id=$1 FOR UPDATE`, userID); err != nil {
					t.Fatal(err)
				}
				receipt := bytes.Repeat([]byte{byte(211 + i)}, 32)
				done := make(chan error, 1)
				go func() {
					if kind == "bearer" {
						done <- repo.LogoutBrowserSessionWithReceipt(ctx, p.Browser, p.Generation, userID, 1, receipt, time.Now().Add(time.Hour))
					} else {
						done <- repo.LogoutBrowserSessionWithProofAndReceipt(ctx, p.Browser, p.Generation, userID, p.RefreshHash, receipt, time.Now().Add(time.Hour))
					}
				}()
				deadline := time.Now().Add(3 * time.Second)
				for {
					var blocked bool
					if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%DELETE FROM push_subscriptions WHERE user_id=$1%')`).Scan(&blocked); err != nil {
						t.Fatal(err)
					}
					if blocked {
						break
					}
					if time.Now().After(deadline) {
						t.Fatal("logout did not wait at the mutation boundary")
					}
					time.Sleep(10 * time.Millisecond)
				}
				if kind == "proof-expired" {
					time.Sleep(900 * time.Millisecond)
				} else {
					bounded, cancel := context.WithTimeout(ctx, time.Second)
					err = repo.FenceLoginOTP(bounded, challenge, proofHash, bytes.Repeat([]byte{byte(213 + i)}, 32))
					cancel()
					if err != nil {
						t.Fatalf("fence waited on logout: %v", err)
					}
				}
				if err = hold.Commit(ctx); err != nil {
					t.Fatal(err)
				}
				if err = <-done; !errors.Is(err, application.ErrRefreshToken) {
					t.Fatalf("fenced logout committed: %v", err)
				}
				var version int64
				var intact, revoked bool
				var pushes, receipts int
				if err = pool.QueryRow(ctx, `SELECT (SELECT session_version FROM users WHERE id=$1),(SELECT generation=$3 AND current_refresh_hash=$4 FROM browser_auth_heads WHERE browser_id=$2),(SELECT revoked_at IS NOT NULL FROM sessions WHERE refresh_token_hash=$4),(SELECT count(*) FROM push_subscriptions WHERE user_id=$1),(SELECT count(*) FROM browser_logout_receipts WHERE receipt_hash=$5)`, userID, p.Browser, p.Generation, p.RefreshHash, receipt).Scan(&version, &intact, &revoked, &pushes, &receipts); err != nil || version != 1 || !intact || revoked || pushes != 1 || receipts != 0 {
					t.Fatalf("logout rollback version=%d intact=%v revoked=%v pushes=%d receipts=%d err=%v", version, intact, revoked, pushes, receipts, err)
				}
			})
		}
	})

	t.Run("fence wins racing refresh and replacement", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		newHead := func(n byte) (uuid.UUID, application.RedeemLoginOTPParams) {
			t.Helper()
			var id uuid.UUID
			if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&id); err != nil {
				t.Fatal(err)
			}
			challenge := challengeFor(n)
			if err := store(id, challenge, verifier); err != nil {
				t.Fatal(err)
			}
			p := application.RedeemLoginOTPParams{ChallengeID: challenge, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{n + 1}, 32), ClientDeviceID: "fence-race-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{n + 2}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
			if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
				t.Fatal(err)
			}
			return id, p
		}
		userA, p := newHead(65)
		entered, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		defer once.Do(func() { close(release) })
		done := make(chan error, 1)
		next := bytes.Repeat([]byte{68}, 32)
		go func() {
			done <- repo.RotateBrowserSession(ctx, p.Browser, p.Generation, p.RefreshHash, next, time.Now().Add(time.Hour), func(user.Session) error { close(entered); <-release; return nil })
		}()
		<-entered
		bounded, cancel := context.WithTimeout(ctx, time.Second)
		err := repo.FenceLoginOTP(bounded, p.ChallengeID, proofHash, bytes.Repeat([]byte{69}, 32))
		cancel()
		if err != nil {
			t.Fatalf("fence waited on refreshing user: %v", err)
		}
		once.Do(func() { close(release) })
		if err = <-done; !errors.Is(err, application.ErrRefreshToken) {
			t.Fatalf("fenced refresh committed: %v", err)
		}
		var original bool
		if err = pool.QueryRow(ctx, `SELECT current_refresh_hash=$2 FROM browser_auth_heads WHERE browser_id=$1`, p.Browser, p.RefreshHash).Scan(&original); err != nil || !original {
			t.Fatal("failed refresh changed head")
		}
		identity := sharedauth.Identity{UserID: userA, DeviceID: "device", SessionVersion: 1, BrowserID: p.Browser, BrowserGeneration: p.Generation}
		if err = sharedauth.NewSessionValidator(pool, nil).Validate(ctx, identity, true); !errors.Is(err, sharedauth.ErrSessionInvalid) {
			t.Fatal("fenced refresh identity remains authorized")
		}
		_, p2 := newHead(70)
		var newUser, newDevice uuid.UUID
		if err = pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&newUser); err != nil {
			t.Fatal(err)
		}
		if err = pool.QueryRow(ctx, `INSERT INTO devices(user_id,client_device_id) VALUES($1,'replacement-race-device') RETURNING id`, newUser).Scan(&newDevice); err != nil {
			t.Fatal(err)
		}
		entered2, release2 := make(chan struct{}), make(chan struct{})
		var once2 sync.Once
		defer once2.Do(func() { close(release2) })
		done = make(chan error, 1)
		generation := uuid.New()
		next2 := bytes.Repeat([]byte{73}, 32)
		go func() {
			done <- repo.ReplaceBrowserSession(ctx, p2.Browser, p2.Generation, p2.RefreshHash, generation, newUser, newDevice, next2, 1, time.Now().Add(time.Hour), func(user.Session) error { close(entered2); <-release2; return nil })
		}()
		<-entered2
		bounded, cancel = context.WithTimeout(ctx, time.Second)
		err = repo.FenceLoginOTP(bounded, p2.ChallengeID, proofHash, bytes.Repeat([]byte{74}, 32))
		cancel()
		if err != nil {
			t.Fatalf("fence waited on replacing user: %v", err)
		}
		once2.Do(func() { close(release2) })
		if err = <-done; !errors.Is(err, application.ErrRefreshToken) {
			t.Fatalf("fenced replacement committed: %v", err)
		}
		var current uuid.UUID
		if err = pool.QueryRow(ctx, `SELECT generation FROM browser_auth_heads WHERE browser_id=$1`, p2.Browser).Scan(&current); err != nil || current != p2.Generation {
			t.Fatal("failed replacement changed generation")
		}
	})

	t.Run("restart barrier serializes expiry without revoking sessions", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		active := challengeFor(170)
		if err := store(userID, active, verifier); err != nil {
			t.Fatal(err)
		}
		decoy := challengeFor(171)
		source := bytes.Repeat([]byte{172}, 32)
		key := bytes.Repeat([]byte{173}, 32)
		if err := repo.ReserveLoginOTP(ctx, decoy, verifier, proofHash, source, key, bytes.Repeat([]byte{173}, 32)); err != nil {
			t.Fatal(err)
		}
		for i, id := range [][]byte{active, decoy} {
			retry, err := repo.RestartLoginOTP(ctx, id, bytes.Repeat([]byte{byte(174 + i)}, 32))
			if !errors.Is(err, application.ErrLoginOTPNotExpired) || retry < 1 || retry > 660 {
				t.Fatalf("unexpired %d retry=%d err=%v", i, retry, err)
			}
		}
		// A verification that wins the shared lock may commit; restart then
		// reports 409 while active and never revokes the resulting session.
		p := application.RedeemLoginOTPParams{ChallengeID: active, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{176}, 32), ClientDeviceID: "restart-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{177}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		started, release := make(chan struct{}), make(chan struct{})
		verifyDone := make(chan error, 1)
		go func() {
			verifyDone <- repo.RedeemLoginOTP(ctx, p, func(user.Session) error { close(started); <-release; return nil })
		}()
		<-started
		type outcome struct {
			retry int
			err   error
		}
		retry, err := repo.RestartLoginOTP(ctx, active, bytes.Repeat([]byte{178}, 32))
		if !errors.Is(err, application.ErrLoginOTPNotExpired) || retry < 1 {
			close(release)
			t.Fatalf("pending unexpired restart: %v", err)
		}
		close(release)
		if err := <-verifyDone; err != nil {
			t.Fatalf("verification winner: %v", err)
		}
		retry, err = repo.RestartLoginOTP(ctx, active, bytes.Repeat([]byte{197}, 32))
		if !errors.Is(err, application.ErrLoginOTPNotExpired) || retry < 1 {
			t.Fatalf("verify-wins restart: %v", err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, active); err != nil {
			t.Fatal(err)
		}
		syncExpiry(active)
		if _, err := repo.RestartLoginOTP(ctx, active, bytes.Repeat([]byte{179}, 32)); err != nil {
			t.Fatalf("expired restart: %v", err)
		}
		var live bool
		if err := pool.QueryRow(ctx, `SELECT h.current_refresh_hash=$2 AND s.revoked_at IS NULL FROM browser_auth_heads h JOIN sessions s ON s.refresh_token_hash=h.current_refresh_hash WHERE h.browser_id=$1`, p.Browser, p.RefreshHash).Scan(&live); err != nil || !live {
			t.Fatal("restart mutated committed session")
		}
		// After an expired-row barrier, even deleting the challenge cannot allow
		// another reservation with the same still-future encoded deadline.
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_challenges WHERE challenge_id=$1`, active); err != nil {
			t.Fatal(err)
		}
		if err := repo.ReserveLoginOTP(ctx, active, verifier, proofHash, bytes.Repeat([]byte{180}, 32), bytes.Repeat([]byte{181}, 32), bytes.Repeat([]byte{181}, 32)); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("restart barrier allowed reinsertion: %v", err)
		}
		absent := challengeFor(182)
		for i := 0; i < 2; i++ {
			if _, err := repo.RestartLoginOTP(ctx, absent, bytes.Repeat([]byte{byte(183 + i)}, 32)); err != nil {
				t.Fatalf("absent restart retry: %v", err)
			}
		}
		if err := repo.ReserveLoginOTP(ctx, absent, verifier, proofHash, bytes.Repeat([]byte{185}, 32), bytes.Repeat([]byte{186}, 32), bytes.Repeat([]byte{186}, 32)); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("absent barrier allowed insertion: %v", err)
		}
		// Concurrent reserve/restart must choose exactly one safe ordering.
		for i := 0; i < 8; i++ {
			hash := sha256.Sum256([]byte(uuid.NewString()))
			binary.BigEndian.PutUint32(hash[:4], testDeadline)
			id := hash[:]
			start := make(chan struct{})
			reserveDone := make(chan error, 1)
			restartDone := make(chan outcome, 1)
			go func() {
				<-start
				reserveDone <- repo.ReserveLoginOTP(ctx, id, verifier, proofHash, bytes.Repeat([]byte{byte(210 + i)}, 32), bytes.Repeat([]byte{byte(220 + i)}, 32), bytes.Repeat([]byte{byte(220 + i)}, 32))
			}()
			go func() {
				<-start
				retry, err := repo.RestartLoginOTP(ctx, id, bytes.Repeat([]byte{byte(230 + i)}, 32))
				restartDone <- outcome{retry, err}
			}()
			close(start)
			reserveErr := <-reserveDone
			restarted := <-restartDone
			if reserveErr == nil {
				if !errors.Is(restarted.err, application.ErrLoginOTPNotExpired) {
					t.Fatalf("reserve winner restart=%v", restarted.err)
				}
			} else if restarted.err != nil || !errors.Is(reserveErr, application.ErrLoginOTPInvalid) {
				t.Fatalf("restart winner reserve=%v restart=%v", reserveErr, restarted.err)
			}
		}
		// Saturation is bounded, but replay of an already-installed barrier is
		// still idempotent and succeeds even at the hard cap.
		if _, err := pool.Exec(ctx, `INSERT INTO login_otp_restart_barriers(challenge_id,expires_at) SELECT decode(md5('barrier-'||n::text)||md5('b-'||n::text),'hex'),clock_timestamp()+interval '10 minutes' FROM generate_series(1,2048-(SELECT count(*)::integer FROM login_otp_restart_barriers)) n`); err != nil {
			t.Fatal(err)
		}
		if _, err := repo.RestartLoginOTP(ctx, absent, bytes.Repeat([]byte{240}, 32)); err != nil {
			t.Fatalf("existing barrier at capacity: %v", err)
		}
		if _, err := repo.RestartLoginOTP(ctx, challengeFor(199), bytes.Repeat([]byte{241}, 32)); !errors.Is(err, application.ErrLoginOTPUnavailable) {
			t.Fatalf("barrier cap did not fail closed: %v", err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_restart_barriers WHERE challenge_id<>$1`, absent); err != nil {
			t.Fatal(err)
		}
		old := challengeFor(187)
		binary.BigEndian.PutUint32(old[:4], uint32(time.Now().Add(-time.Minute).Unix()))
		if _, err := repo.RestartLoginOTP(ctx, old, bytes.Repeat([]byte{188}, 32)); err != nil {
			t.Fatalf("expired absent restart: %v", err)
		}
		if err := repo.ReserveLoginOTP(ctx, old, verifier, proofHash, bytes.Repeat([]byte{189}, 32), bytes.Repeat([]byte{190}, 32), bytes.Repeat([]byte{190}, 32)); !errors.Is(err, application.ErrInvalidInput) {
			t.Fatalf("expired ID was reinserted: %v", err)
		}
		// The database clock is sampled after waiting for the challenge lock.
		racing := challengeFor(191)
		if err := store(userID, racing, verifier); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()+interval '400 milliseconds' WHERE challenge_id=$1`, racing); err != nil {
			t.Fatal(err)
		}
		syncExpiry(racing)
		lock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback(ctx)
		if err := lockLoginOTPIdentity(ctx, lock, racing); err != nil {
			t.Fatal(err)
		}
		waiting := make(chan outcome, 1)
		go func() {
			retry, err := repo.RestartLoginOTP(ctx, racing, bytes.Repeat([]byte{192}, 32))
			waiting <- outcome{retry, err}
		}()
		deadline := time.Now().Add(3 * time.Second)
		for {
			var blocked bool
			if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock($1::bigint)%')`).Scan(&blocked); err != nil {
				t.Fatal(err)
			}
			if blocked {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("restart expiry probe did not wait")
			}
			time.Sleep(10 * time.Millisecond)
		}
		time.Sleep(500 * time.Millisecond)
		if err := lock.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		result := <-waiting
		if result.err != nil {
			t.Fatalf("expired during wait: %v", result.err)
		}
		p.ChallengeID = racing
		p.Browser = uuid.New()
		p.Generation = uuid.New()
		p.RefreshHash = bytes.Repeat([]byte{193}, 32)
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("redemption after expired barrier: %v", err)
		}
		// A verification waiting on its account cannot prevent an expired
		// restart barrier; it must later roll back before issuing any session.
		pending := challengeFor(194)
		if err := store(userID, pending, verifier); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()+interval '800 milliseconds' WHERE challenge_id=$1`, pending); err != nil {
			t.Fatal(err)
		}
		syncExpiry(pending)
		userLock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer userLock.Rollback(ctx)
		if _, err = userLock.Exec(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, userID); err != nil {
			t.Fatal(err)
		}
		p.ChallengeID = pending
		p.Browser = uuid.New()
		p.Generation = uuid.New()
		p.RefreshHash = bytes.Repeat([]byte{195}, 32)
		verifyDone = make(chan error, 1)
		go func() { verifyDone <- repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }) }()
		deadline = time.Now().Add(3 * time.Second)
		for {
			var blocked bool
			if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%SELECT id,session_version,NOT is_admin%')`).Scan(&blocked); err != nil {
				t.Fatal(err)
			}
			if blocked {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("verification did not wait for account")
			}
			time.Sleep(10 * time.Millisecond)
		}
		time.Sleep(900 * time.Millisecond)
		bounded, cancel := context.WithTimeout(ctx, time.Second)
		_, err = repo.RestartLoginOTP(bounded, pending, bytes.Repeat([]byte{196}, 32))
		cancel()
		if err != nil {
			t.Fatalf("expired restart waited for account: %v", err)
		}
		if err := userLock.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if err := <-verifyDone; !errors.Is(err, application.ErrLoginOTPInvalid) {
			t.Fatalf("expired pending verify: %v", err)
		}
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE refresh_token_hash=$1`, p.RefreshHash).Scan(&count); err != nil || count != 0 {
			t.Fatal("expired pending verify committed session")
		}
	})

	t.Run("HTTP resend hides real worker settlement behind held account lock", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events; DELETE FROM login_otp_delivery_events; DELETE FROM login_otp_recipient_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		var address string
		hasher := password.NewBcryptHasher()
		hash, err := hasher.Hash("password-123")
		if err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at,password_hash) VALUES(now(),$1) RETURNING id,email`, hash).Scan(&userID, &address); err != nil {
			t.Fatal(err)
		}
		lock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback(ctx)
		if _, err = lock.Exec(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, userID); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{61}, 32), bytes.Repeat([]byte{62}, 32))
		if err != nil {
			t.Fatal(err)
		}
		dispatch, err := email.NewLoginDispatcher(otpCaptureSender{recipients: make(chan otpCapturedCode, 4)}, 2, 4)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			c, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = dispatch.Close(c)
		}()
		allowlist, err := httptransport.NewIPAllowlist("127.0.0.1/32", "172.30.0.250/32")
		if err != nil {
			t.Fatal(err)
		}
		base := httptransport.NewHandler(nil, nil, nil, allowlist, map[string]struct{}{"https://chat.localhost": {}}, "")
		issuer := token.NewJWTIssuer(bytes.Repeat([]byte{63}, 32))
		sessions := application.NewBrowserSessions(repo, issuer, time.Minute, time.Hour)
		h := httptransport.NewBrowserV2Handler(base, nil, repo, sessions, nil)
		h.SetLoginOTP(application.NewLoginOTP(repo, sessions, crypt, dispatch), "https://chat.localhost")
		mux := http.NewServeMux()
		h.Register(mux)
		post := func(addr string, cookies []*http.Cookie) (*httptest.ResponseRecorder, time.Duration) {
			r := httptest.NewRequest("POST", "/api/auth/v2/login/code/request", strings.NewReader(fmt.Sprintf(`{"email":%q,"device_id":"device-http"}`, addr)))
			r.Host = "auth.localhost"
			r.RemoteAddr = "172.30.0.250:5000"
			r.Header.Set("Origin", "https://chat.localhost")
			r.Header.Set("X-Forwarded-For", "198.51.100.10")
			r.Header.Set("Content-Type", "application/json")
			for _, cookie := range cookies {
				r.AddCookie(cookie)
			}
			w := httptest.NewRecorder()
			start := time.Now()
			mux.ServeHTTP(w, r)
			return w, time.Since(start)
		}
		real, _ := post(address, nil)
		decoy, _ := post("settled-decoy@example.test", nil)
		if real.Code != 202 || decoy.Code != 202 {
			t.Fatalf("initial HTTP real=%d decoy=%d", real.Code, decoy.Code)
		}
		var body struct {
			ChallengeID string `json:"challenge_id"`
		}
		if err = json.Unmarshal(real.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		realID, err := base64.RawURLEncoding.DecodeString(body.ChallengeID)
		if err != nil {
			t.Fatal(err)
		}
		var pending bool
		if err = pool.QueryRow(ctx, `SELECT delivery_pending_until IS NOT NULL FROM login_otp_challenges WHERE challenge_id=$1`, realID).Scan(&pending); err != nil || !pending {
			t.Fatal("held real account unexpectedly settled")
		}
		if err = json.Unmarshal(decoy.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		decoyID, err := base64.RawURLEncoding.DecodeString(body.ChallengeID)
		if err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(3 * time.Second)
		for {
			var settled bool
			if err = pool.QueryRow(ctx, `SELECT delivery_pending_until IS NULL FROM login_otp_challenges WHERE challenge_id=$1`, decoyID).Scan(&settled); err != nil {
				t.Fatal(err)
			}
			if settled {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("decoy was not settled")
			}
			time.Sleep(10 * time.Millisecond)
		}
		rr, realDuration := post(address, real.Result().Cookies())
		dr, decoyDuration := post("settled-decoy@example.test", decoy.Result().Cookies())
		realRetry, realErr := strconv.Atoi(rr.Header().Get("Retry-After"))
		decoyRetry, decoyErr := strconv.Atoi(dr.Header().Get("Retry-After"))
		if rr.Code != 429 || dr.Code != 429 || realErr != nil || decoyErr != nil || realRetry < 590 || realRetry > 600 || decoyRetry < 590 || decoyRetry > 600 || realRetry-decoyRetry > 1 || decoyRetry-realRetry > 1 || rr.Body.String() != dr.Body.String() {
			t.Fatalf("resend real=%d/%s decoy=%d/%s", rr.Code, rr.Header().Get("Retry-After"), dr.Code, dr.Header().Get("Retry-After"))
		}
		if delta := realDuration - decoyDuration; delta > 500*time.Millisecond || delta < -500*time.Millisecond {
			t.Fatalf("resend timing differs: %v vs %v", realDuration, decoyDuration)
		}
		// Keep the real account locked beyond the actual 25-second pending
		// deadline; a settled decoy must not reveal that the real job timed out.
		timer := time.NewTimer(26 * time.Second)
		defer timer.Stop()
		<-timer.C
		afterReal, afterRealTime := post(address, real.Result().Cookies())
		afterDecoy, afterDecoyTime := post("settled-decoy@example.test", decoy.Result().Cookies())
		afterRealRetry, realErr := strconv.Atoi(afterReal.Header().Get("Retry-After"))
		afterDecoyRetry, decoyErr := strconv.Atoi(afterDecoy.Header().Get("Retry-After"))
		if afterReal.Code != 429 || afterDecoy.Code != 429 || realErr != nil || decoyErr != nil || afterRealRetry < 560 || afterRealRetry > 580 || afterDecoyRetry < 560 || afterDecoyRetry > 580 || afterRealRetry-afterDecoyRetry > 1 || afterDecoyRetry-afterRealRetry > 1 || afterReal.Header().Get("Cache-Control") != afterDecoy.Header().Get("Cache-Control") {
			t.Fatalf("post-deadline resend disclosed settlement: real=%d decoy=%d", afterReal.Code, afterDecoy.Code)
		}
		if afterReal.Code == 202 {
			var realBody, decoyBody map[string]json.RawMessage
			if json.Unmarshal(afterReal.Body.Bytes(), &realBody) != nil || json.Unmarshal(afterDecoy.Body.Bytes(), &decoyBody) != nil || len(realBody) != 1 || len(decoyBody) != 1 || len(realBody["challenge_id"]) == 0 || len(decoyBody["challenge_id"]) == 0 {
				t.Fatal("post-deadline accepted body shapes differ")
			}
		} else if afterReal.Body.String() != afterDecoy.Body.String() {
			t.Fatal("post-deadline error body disclosed settlement")
		}
		if delta := afterRealTime - afterDecoyTime; delta > 500*time.Millisecond || delta < -500*time.Millisecond {
			t.Fatalf("post-deadline timing differs: %v vs %v", afterRealTime, afterDecoyTime)
		}
		verifyMalformed := func(challenge string, cookies []*http.Cookie) *httptest.ResponseRecorder {
			r := httptest.NewRequest("POST", "/api/auth/v2/login/code/verify", strings.NewReader(fmt.Sprintf(`{"challenge_id":%q,"device_id":"device-http","code":"malformed","mode":"independent"}`, challenge)))
			r.Host = "auth.localhost"
			r.RemoteAddr = "172.30.0.250:5000"
			r.Header.Set("Origin", "https://chat.localhost")
			r.Header.Set("X-Forwarded-For", "198.51.100.10")
			r.Header.Set("Content-Type", "application/json")
			for _, cookie := range cookies {
				r.AddCookie(cookie)
			}
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			return w
		}
		realWrong := verifyMalformed(base64.RawURLEncoding.EncodeToString(realID), real.Result().Cookies())
		decoyWrong := verifyMalformed(base64.RawURLEncoding.EncodeToString(decoyID), decoy.Result().Cookies())
		if realWrong.Code != 422 || decoyWrong.Code != 422 || realWrong.Body.String() != decoyWrong.Body.String() || len(realWrong.Result().Cookies()) != 0 || len(decoyWrong.Result().Cookies()) != 0 {
			t.Fatal("unsent verifier reclamation disclosed delivery outcome")
		}
		if err = lock.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		login := application.NewService(repo, hasher, issuer, time.Minute, time.Hour)
		target, err := login.AuthenticateBrowserLogin(ctx, application.Credentials{Email: address, Password: "password-123", DeviceID: "password-device"})
		if err != nil {
			t.Fatalf("password fallback during reservation cooldown: %v", err)
		}
		result, err := application.NewBrowserSessions(repo, issuer, time.Minute, time.Hour).Create(ctx, application.CreateBrowserSessionCommand{Target: target})
		if err != nil || result.Tokens.AccessToken == "" {
			t.Fatalf("password session during reservation cooldown: %v", err)
		}
	})

	t.Run("registered HTTP flow issues and fences a session", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var email, adminEmail, blockedEmail string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&email); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at,is_admin) VALUES(now(),true) RETURNING email`).Scan(&adminEmail); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at,kyc_status) VALUES(now(),3) RETURNING email`).Scan(&blockedEmail); err != nil {
			t.Fatal(err)
		}
		crypt, err := otp.NewPrimitives(bytes.Repeat([]byte{61}, 32), bytes.Repeat([]byte{62}, 32))
		if err != nil {
			t.Fatal(err)
		}
		secret := bytes.Repeat([]byte{63}, 32)
		sessions := application.NewBrowserSessions(repo, token.NewJWTIssuer(secret), time.Minute, time.Hour)
		dispatch := &otpIntegrationDispatcher{}
		allowlist, err := httptransport.NewIPAllowlist("127.0.0.1/32", "172.30.0.250/32")
		if err != nil {
			t.Fatal(err)
		}
		base := httptransport.NewHandler(nil, nil, nil, allowlist, map[string]struct{}{"https://chat.localhost": {}, "https://kyc.localhost": {}}, "")
		handler := httptransport.NewBrowserV2Handler(base, nil, repo, sessions, nil)
		service := application.NewLoginOTP(repo, sessions, crypt, dispatch)
		handler.SetLoginOTP(service, "https://chat.localhost")
		mux := http.NewServeMux()
		handler.Register(mux)
		post := func(path, body string, cookies []*http.Cookie, host string) *httptest.ResponseRecorder {
			r := httptest.NewRequest("POST", path, strings.NewReader(body))
			r.Host = host
			r.RemoteAddr = "172.30.0.250:5000"
			r.Header.Set("Origin", "https://chat.localhost")
			r.Header.Set("X-Forwarded-For", "198.51.100.10")
			r.Header.Set("Content-Type", "application/json")
			for _, cookie := range cookies {
				r.AddCookie(cookie)
			}
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			return w
		}
		request := func(address string) (*httptest.ResponseRecorder, string) {
			w := post("/api/auth/v2/login/code/request", fmt.Sprintf(`{"email":%q,"device_id":"device-http"}`, address), nil, "auth.localhost")
			var body struct {
				ChallengeID string `json:"challenge_id"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if w.Code != 202 || body.ChallengeID == "" {
				t.Fatalf("request status=%d", w.Code)
			}
			return w, body.ChallengeID
		}
		adminResponse, adminChallenge := request(adminEmail)
		absentResponse, absentChallenge := request("absent@example.test")
		userResponse, challenge := request(email)
		blockedResponse, blockedChallenge := request(blockedEmail)
		if len(dispatch.codes) != 1 {
			t.Fatalf("admin/unknown caused delivery count=%d", len(dispatch.codes))
		}
		var restartBody string
		for i, id := range []string{adminChallenge, absentChallenge, blockedChallenge, challenge} {
			response := post("/api/auth/v2/login/code/restart", fmt.Sprintf(`{"challenge_id":%q}`, id), nil, "auth.localhost")
			if response.Code != 409 || response.Header().Get("Retry-After") == "" || len(response.Result().Cookies()) != 0 {
				t.Fatalf("unexpired restart %d status=%d", i, response.Code)
			}
			if i == 0 {
				restartBody = response.Body.String()
			} else if response.Body.String() != restartBody {
				t.Fatalf("restart disclosed account status %d", i)
			}
		}
		adminVerify := post("/api/auth/v2/login/code/verify", fmt.Sprintf(`{"challenge_id":%q,"code":"not-a-code","device_id":"device-http","mode":"independent"}`, adminChallenge), adminResponse.Result().Cookies(), "auth.localhost")
		if adminVerify.Code != 422 {
			t.Fatalf("admin OTP status=%d", adminVerify.Code)
		}
		wrongUser := post("/api/auth/v2/login/code/verify", fmt.Sprintf(`{"challenge_id":%q,"code":"not-a-code","device_id":"device-http","mode":"independent"}`, challenge), userResponse.Result().Cookies(), "auth.localhost")
		if wrongUser.Code != 422 || wrongUser.Body.String() != adminVerify.Body.String() || !strings.Contains(wrongUser.Body.String(), `"wrong_code"`) || len(wrongUser.Result().Cookies()) != 0 {
			t.Fatal("wrong-code real/decoy responses differ or mutate cookies")
		}
		body := fmt.Sprintf(`{"challenge_id":%q,"code":%q,"device_id":"device-http","device_name":"Browser","mode":"independent"}`, challenge, dispatch.codes[0])
		verified := post("/api/auth/v2/login/code/verify", body, userResponse.Result().Cookies(), "auth.localhost")
		if verified.Code != 200 || strings.Contains(verified.Body.String(), "refresh_token") {
			t.Fatalf("verify status=%d", verified.Code)
		}
		var result struct {
			AccessToken string `json:"access_token"`
		}
		if err := json.Unmarshal(verified.Body.Bytes(), &result); err != nil || result.AccessToken == "" {
			t.Fatal("missing access token")
		}
		cookies := verified.Result().Cookies()
		if len(cookies) != 1 || !cookies[0].HttpOnly || !cookies[0].Secure || cookies[0].SameSite != http.SameSiteNoneMode {
			t.Fatal("missing secure refresh cookie")
		}
		validator := sharedauth.NewSessionValidator(pool, secret)
		identity, err := validator.AuthenticateBearer(ctx, "Bearer "+result.AccessToken)
		if err != nil {
			t.Fatalf("new access binding invalid: %v", err)
		}
		ticket, err := token.NewJWTIssuer(secret).IssueWebSocketTicket(identity, 30*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = validator.AuthenticateWebSocketTicket(ctx, ticket); err != nil {
			t.Fatal("fresh OTP ticket invalid")
		}
		// A rollback/feature disable must preserve proof-bound recovery.
		handler.SetLoginOTPRecovery(application.NewLoginOTP(repo, sessions, crypt, nil), "https://chat.localhost")
		fenced := post("/api/auth/v2/login/code/fence", fmt.Sprintf(`{"challenge_id":%q,"device_id":"device-http"}`, challenge), userResponse.Result().Cookies(), "auth.localhost")
		if fenced.Code != 204 {
			t.Fatalf("fence status=%d", fenced.Code)
		}
		if _, err = pool.Exec(ctx, `DELETE FROM login_otp_recovery_events WHERE kind=4`); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 31; i++ {
			w := post("/api/auth/v2/login/code/fence", fmt.Sprintf(`{"challenge_id":%q,"device_id":"device-http"}`, challenge), userResponse.Result().Cookies(), "auth.localhost")
			if w.Code != 204 || len(w.Result().Cookies()) != 0 {
				t.Fatalf("fence replay %d status=%d", i, w.Code)
			}
		}
		limited := post("/api/auth/v2/login/code/fence", fmt.Sprintf(`{"challenge_id":%q,"device_id":"device-http"}`, challenge), userResponse.Result().Cookies(), "auth.localhost")
		if limited.Code != 429 || limited.Header().Get("Retry-After") != "60" || len(limited.Result().Cookies()) != 0 {
			t.Fatalf("fence replay limit status=%d", limited.Code)
		}
		decoyFence := post("/api/auth/v2/login/code/fence", fmt.Sprintf(`{"challenge_id":%q,"device_id":"device-http"}`, absentChallenge), absentResponse.Result().Cookies(), "auth.localhost")
		if decoyFence.Code != 204 {
			t.Fatalf("new decoy fence was starved: %d", decoyFence.Code)
		}
		decoyReserved := post("/api/auth/v2/login/code/fence", fmt.Sprintf(`{"challenge_id":%q,"device_id":"device-http"}`, absentChallenge), absentResponse.Result().Cookies(), "auth.localhost")
		if decoyReserved.Code != 204 {
			t.Fatalf("reserved decoy replay starved: %d", decoyReserved.Code)
		}
		decoyReplay := post("/api/auth/v2/login/code/fence", fmt.Sprintf(`{"challenge_id":%q,"device_id":"device-http"}`, absentChallenge), absentResponse.Result().Cookies(), "auth.localhost")
		if decoyReplay.Code != 429 || decoyReplay.Body.String() != limited.Body.String() || decoyReplay.Header().Get("Retry-After") != limited.Header().Get("Retry-After") {
			t.Fatal("fence replay disclosed eligible/decoy status")
		}
		if _, err = pool.Exec(ctx, `DELETE FROM login_otp_recovery_events WHERE kind=4`); err != nil {
			t.Fatal(err)
		}
		if _, err := validator.AuthenticateBearer(ctx, "Bearer "+result.AccessToken); err == nil {
			t.Fatal("fenced access remained valid")
		}
		if _, err = validator.AuthenticateWebSocketTicket(ctx, ticket); err == nil {
			t.Fatal("fenced ticket remained valid")
		}
		if err = validator.Validate(ctx, identity, true); !errors.Is(err, sharedauth.ErrSessionInvalid) {
			t.Fatal("periodic fenced socket validation remained valid")
		}
		var mismatchBody string
		for i, item := range []struct {
			response  *httptest.ResponseRecorder
			challenge string
		}{{adminResponse, adminChallenge}, {absentResponse, absentChallenge}, {blockedResponse, blockedChallenge}, {userResponse, challenge}} {
			wrong := post("/api/auth/v2/login/code/fence", fmt.Sprintf(`{"challenge_id":%q,"device_id":"device-other"}`, item.challenge), item.response.Result().Cookies(), "auth.localhost")
			if wrong.Code != 401 {
				t.Fatalf("mismatched fence %d status=%d", i, wrong.Code)
			}
			if i == 0 {
				mismatchBody = wrong.Body.String()
			} else if wrong.Body.String() != mismatchBody {
				t.Fatalf("mismatched fence disclosed account status %d", i)
			}
			right := post("/api/auth/v2/login/code/fence", fmt.Sprintf(`{"challenge_id":%q,"device_id":"device-http"}`, item.challenge), item.response.Result().Cookies(), "auth.localhost")
			if right.Code != 204 || right.Body.Len() != 0 {
				t.Fatalf("matching fence %d status=%d", i, right.Code)
			}
		}
		challengeBytes, err := base64.RawURLEncoding.DecodeString(challenge)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, challengeBytes); err != nil {
			t.Fatal(err)
		}
		syncExpiry(challengeBytes)
		closed := post("/api/auth/v2/login/code/restart", fmt.Sprintf(`{"challenge_id":%q}`, challenge), nil, "auth.localhost")
		if closed.Code != 204 || len(closed.Result().Cookies()) != 0 {
			t.Fatal("expired restart changed cookies or failed")
		}
		kyc := post("/api/auth/v2/login/code/request", fmt.Sprintf(`{"email":%q,"device_id":"device-http"}`, email), nil, "kyc.localhost")
		if kyc.Code != 403 {
			t.Fatalf("KYC allowed OTP status=%d", kyc.Code)
		}
	})

	t.Run("refresh expiry survives account lock and issuance waits", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		id := challengeFor(105)
		if err := store(userID, id, verifier); err != nil {
			t.Fatal(err)
		}
		p := application.RedeemLoginOTPParams{ChallengeID: id, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{106}, 32), ClientDeviceID: "refresh-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{107}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE sessions SET expires_at=clock_timestamp()+interval '800 milliseconds' WHERE refresh_token_hash=$1`, p.RefreshHash); err != nil {
			t.Fatal(err)
		}
		lock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback(ctx)
		if _, err = lock.Exec(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, userID); err != nil {
			t.Fatal(err)
		}
		next := bytes.Repeat([]byte{108}, 32)
		done := make(chan error, 1)
		called := atomic.Bool{}
		go func() {
			done <- repo.RotateBrowserSession(ctx, p.Browser, p.Generation, p.RefreshHash, next, time.Now().Add(time.Hour), func(user.Session) error { called.Store(true); return nil })
		}()
		deadline := time.Now().Add(3 * time.Second)
		for {
			var blocked bool
			if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%SELECT u.id FROM users u JOIN sessions s%')`).Scan(&blocked); err != nil {
				t.Fatal(err)
			}
			if blocked {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("refresh did not wait for account")
			}
			time.Sleep(10 * time.Millisecond)
		}
		time.Sleep(900 * time.Millisecond)
		if err := lock.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if err := <-done; !errors.Is(err, application.ErrRefreshToken) || called.Load() {
			t.Fatalf("expired refresh after lock: %v", err)
		}
		var unchanged bool
		if err := pool.QueryRow(ctx, `SELECT current_refresh_hash=$2 FROM browser_auth_heads WHERE browser_id=$1`, p.Browser, p.RefreshHash).Scan(&unchanged); err != nil || !unchanged {
			t.Fatal("expired refresh changed head")
		}
		if _, err = pool.Exec(ctx, `UPDATE sessions SET expires_at=clock_timestamp()+interval '300 milliseconds' WHERE refresh_token_hash=$1`, p.RefreshHash); err != nil {
			t.Fatal(err)
		}
		if err = repo.RotateBrowserSession(ctx, p.Browser, p.Generation, p.RefreshHash, next, time.Now().Add(time.Hour), func(user.Session) error { time.Sleep(400 * time.Millisecond); return nil }); !errors.Is(err, application.ErrRefreshToken) {
			t.Fatalf("expired during issuance: %v", err)
		}
		if err = pool.QueryRow(ctx, `SELECT current_refresh_hash=$2 FROM browser_auth_heads WHERE browser_id=$1`, p.Browser, p.RefreshHash).Scan(&unchanged); err != nil || !unchanged {
			t.Fatal("late refresh changed head")
		}
	})

	t.Run("fence retention honors bearer lifetime and current rotation", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		secret := bytes.Repeat([]byte{76}, 32)
		issuer := token.NewJWTIssuer(secret)
		validator := sharedauth.NewSessionValidator(pool, secret)
		type head struct {
			user   uuid.UUID
			params application.RedeemLoginOTPParams
			access string
		}
		newHead := func(n byte, lifetime time.Duration) head {
			t.Helper()
			var id uuid.UUID
			if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&id); err != nil {
				t.Fatal(err)
			}
			challenge := challengeFor(n)
			if err := store(id, challenge, verifier); err != nil {
				t.Fatal(err)
			}
			p := application.RedeemLoginOTPParams{ChallengeID: challenge, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{n + 1}, 32), ClientDeviceID: "retention-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{n + 2}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
			var access string
			if err := repo.RedeemLoginOTP(ctx, p, func(s user.Session) error {
				var err error
				access, err = issuer.IssueAccess(sharedauth.Identity{UserID: s.UserID, DeviceID: s.DeviceID.String(), SessionVersion: s.SessionVersion, BrowserID: p.Browser, BrowserGeneration: p.Generation}, lifetime)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			return head{id, p, access}
		}
		bound := func(h head) bool {
			t.Helper()
			var present bool
			if err := pool.QueryRow(ctx, `SELECT otp_challenge_id IS NOT NULL FROM sessions WHERE refresh_token_hash=$1`, h.params.RefreshHash).Scan(&present); err != nil {
				t.Fatal(err)
			}
			return present
		}
		expired := newHead(110, 3*time.Second)
		revoked := newHead(120, 3*time.Second)
		for _, h := range []head{expired, revoked} {
			if _, err := validator.AuthenticateBearer(ctx, "Bearer "+h.access); err != nil {
				t.Fatal("fresh bearer invalid")
			}
		}
		if _, err := pool.Exec(ctx, `UPDATE sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE refresh_token_hash=$1`, expired.params.RefreshHash); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE sessions SET revoked_at=clock_timestamp() WHERE refresh_token_hash=$1`, revoked.params.RefreshHash); err != nil {
			t.Fatal(err)
		}
		if err := repo.pruneInactiveOTPFenceBindings(ctx); err != nil {
			t.Fatal(err)
		}
		for _, h := range []head{expired, revoked} {
			if !bound(h) {
				t.Fatal("live bearer lost fence binding")
			}
			if _, err := validator.AuthenticateBearer(ctx, "Bearer "+h.access); err != nil {
				t.Fatal("refresh state must not revoke live bearer")
			}
		}
		time.Sleep(3200 * time.Millisecond)
		for _, h := range []head{expired, revoked} {
			if _, err := validator.AuthenticateBearer(ctx, "Bearer "+h.access); err == nil {
				t.Fatal("test bearer not expired")
			}
			if _, err := pool.Exec(ctx, `UPDATE browser_auth_heads SET otp_access_cleanup_after=clock_timestamp()-interval '1 second' WHERE browser_id=$1`, h.params.Browser); err != nil {
				t.Fatal(err)
			}
		}
		if err := repo.pruneInactiveOTPFenceBindings(ctx); err != nil {
			t.Fatal(err)
		}
		if bound(expired) || bound(revoked) {
			t.Fatal("stale binding not reclaimed after access horizon")
		}
		versioned := newHead(130, time.Minute)
		if _, err := pool.Exec(ctx, `UPDATE users SET session_version=session_version+1 WHERE id=$1`, versioned.user); err != nil {
			t.Fatal(err)
		}
		if err := repo.pruneInactiveOTPFenceBindings(ctx); err != nil {
			t.Fatal(err)
		}
		if bound(versioned) {
			t.Fatal("version-invalid binding retained")
		}
		if err := repo.FenceLoginOTP(ctx, versioned.params.ChallengeID, proofHash, bytes.Repeat([]byte{135}, 32)); err != nil {
			t.Fatalf("version-invalid fence should close uniformly: %v", err)
		}
		rotated := newHead(140, time.Minute)
		if _, err := pool.Exec(ctx, `UPDATE browser_auth_heads SET otp_access_cleanup_after=clock_timestamp()-interval '1 second' WHERE browser_id=$1`, rotated.params.Browser); err != nil {
			t.Fatal(err)
		}
		newHash := bytes.Repeat([]byte{149}, 32)
		if err := repo.RotateBrowserSession(ctx, rotated.params.Browser, rotated.params.Generation, rotated.params.RefreshHash, newHash, time.Now().Add(time.Hour), func(user.Session) error { return nil }); err != nil {
			t.Fatal(err)
		}
		var extended bool
		if err := pool.QueryRow(ctx, `SELECT otp_access_cleanup_after>clock_timestamp()+interval '60 minutes' FROM browser_auth_heads WHERE browser_id=$1`, rotated.params.Browser).Scan(&extended); err != nil || !extended {
			t.Fatal("rotation did not extend access horizon")
		}
		if _, err := pool.Exec(ctx, `UPDATE browser_auth_heads SET otp_access_cleanup_after=clock_timestamp()-interval '1 second' WHERE browser_id=$1`, rotated.params.Browser); err != nil {
			t.Fatal(err)
		}
		if err := repo.pruneInactiveOTPFenceBindings(ctx); err != nil {
			t.Fatal(err)
		}
		if !bound(rotated) {
			t.Fatal("live rotated generation lost fence binding")
		}
		lock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback(ctx)
		if _, err = lock.Exec(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, rotated.user); err != nil {
			t.Fatal(err)
		}
		if _, err = pool.Exec(ctx, `UPDATE sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE refresh_token_hash=$1`, newHash); err != nil {
			t.Fatal(err)
		}
		quick, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		if err = repo.pruneInactiveOTPFenceBindings(quick); err != nil || !bound(rotated) {
			t.Fatal("cleanup waited for or pruned a locked generation")
		}
		if err = lock.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		legacy := newHead(150, time.Minute)
		legacyRepo := NewRepository(pool, nil) // Simulates a compatible old/unattested replica.
		legacyHash := bytes.Repeat([]byte{159}, 32)
		if err := legacyRepo.RotateBrowserSession(ctx, legacy.params.Browser, legacy.params.Generation, legacy.params.RefreshHash, legacyHash, time.Now().Add(time.Hour), func(user.Session) error { return nil }); err != nil {
			t.Fatal(err)
		}
		var unbounded bool
		if err := pool.QueryRow(ctx, `SELECT otp_access_cleanup_after='infinity'::timestamptz FROM browser_auth_heads WHERE browser_id=$1`, legacy.params.Browser).Scan(&unbounded); err != nil || !unbounded {
			t.Fatal("unattested rotation must not receive finite horizon")
		}
		if _, err := pool.Exec(ctx, `UPDATE sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE refresh_token_hash=$1`, legacyHash); err != nil {
			t.Fatal(err)
		}
		if err := repo.pruneInactiveOTPFenceBindings(ctx); err != nil || !bound(legacy) {
			t.Fatal("unattested live generation was pruned")
		}
		// Once the proof window is over, an unfenced unattested marker can be
		// detached without revoking its still-valid bearer or open socket.
		if _, err := pool.Exec(ctx, `UPDATE login_otp_fence_records SET created_at=clock_timestamp()-interval '61 minutes',expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, legacy.params.ChallengeID); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, legacy.params.ChallengeID); err != nil {
			t.Fatal(err)
		}
		if err := repo.ReclaimLoginOTP(ctx); err != nil {
			t.Fatal(err)
		}
		if err := repo.ReclaimLoginOTP(ctx); err != nil {
			t.Fatal(err)
		}
		if bound(legacy) {
			t.Fatal("unattested expired proof-window binding not reclaimed")
		}
		if _, err := validator.AuthenticateBearer(ctx, "Bearer "+legacy.access); err != nil {
			t.Fatal("unattested reclamation revoked bearer")
		}
		legacyIdentity := sharedauth.Identity{UserID: legacy.user, DeviceID: "device", SessionVersion: 1, BrowserID: legacy.params.Browser, BrowserGeneration: legacy.params.Generation}
		if err := validator.Validate(ctx, legacyIdentity, true); err != nil {
			t.Fatal("unattested reclamation revoked open socket")
		}
		skewed := newHead(160, time.Minute)
		clockTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer clockTx.Rollback(ctx)
		if err := repo.markBoundedOTPAccessAt(ctx, clockTx, time.Now().Add(6*time.Minute)); err != nil {
			t.Fatal(err)
		}
		if _, err := clockTx.Exec(ctx, `UPDATE browser_auth_heads SET current_refresh_hash=$2 WHERE browser_id=$1`, skewed.params.Browser, bytes.Repeat([]byte{169}, 32)); err != nil {
			t.Fatal(err)
		}
		if err := clockTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT otp_access_cleanup_after='infinity'::timestamptz FROM browser_auth_heads WHERE browser_id=$1`, skewed.params.Browser).Scan(&unbounded); err != nil || !unbounded {
			t.Fatal("clock skew must fail closed with infinite horizon")
		}
	})

	t.Run("held account lock does not block unrelated admission or fence", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		var userA uuid.UUID
		var emailA, emailB, blocked, adminEmail string
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id,email`).Scan(&userA, &emailA); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING email`).Scan(&emailB); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at,kyc_status) VALUES(now(),3) RETURNING email`).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at,is_admin) VALUES(now(),true) RETURNING email`).Scan(&adminEmail); err != nil {
			t.Fatal(err)
		}
		lock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback(ctx)
		if _, err := lock.Exec(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, userA); err != nil {
			t.Fatal(err)
		}
		var lockAPID int
		if err := lock.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&lockAPID); err != nil {
			t.Fatal(err)
		}
		crypto, err := otp.NewPrimitives(bytes.Repeat([]byte{74}, 32), bytes.Repeat([]byte{75}, 32))
		if err != nil {
			t.Fatal(err)
		}
		sender := otpCaptureSender{recipients: make(chan otpCapturedCode, 8)}
		dispatch, err := email.NewLoginDispatcher(sender, 2, 16)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			c, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			if err := dispatch.Close(c); err != nil {
				t.Error(err)
			}
		}()
		service := application.NewLoginOTP(repo, application.NewBrowserSessions(repo, token.NewJWTIssuer(bytes.Repeat([]byte{77}, 32)), time.Minute, time.Hour), crypto, dispatch)
		quick, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		allowlist, err := httptransport.NewIPAllowlist("127.0.0.1/32", "172.30.0.250/32")
		if err != nil {
			t.Fatal(err)
		}
		base := httptransport.NewHandler(nil, nil, nil, allowlist, map[string]struct{}{"https://chat.localhost": {}}, "")
		handler := httptransport.NewBrowserV2Handler(base, nil, nil, nil, nil)
		handler.SetLoginOTP(service, "https://chat.localhost")
		requestA := httptest.NewRequest("POST", "/api/auth/v2/login/code/request", strings.NewReader(fmt.Sprintf(`{"email":%q,"device_id":"device-one"}`, emailA))).WithContext(quick)
		requestA.Host = "auth.localhost"
		requestA.RemoteAddr = "172.30.0.250:5000"
		requestA.Header.Set("Origin", "https://chat.localhost")
		requestA.Header.Set("Content-Type", "application/json")
		requestA.Header.Set("X-Forwarded-For", "198.51.100.101")
		responseA := httptest.NewRecorder()
		handler.RequestLoginOTP(responseA, requestA)
		if responseA.Code != 202 {
			t.Fatalf("locked eligible HTTP request status=%d", responseA.Code)
		}
		var bodyA struct {
			ChallengeID string `json:"challenge_id"`
		}
		if err = json.Unmarshal(responseA.Body.Bytes(), &bodyA); err != nil {
			t.Fatal(err)
		}
		challengeA, err := base64.RawURLEncoding.DecodeString(bodyA.ChallengeID)
		if err != nil {
			t.Fatal(err)
		}
		var proofA string
		for _, cookie := range responseA.Result().Cookies() {
			if strings.HasPrefix(cookie.Name, "zwei_otp_ch_") {
				proofA = cookie.Value
			}
		}
		if proofA == "" {
			t.Fatal("missing proof")
		}
		// The dispatcher bounds each preparation worker to five seconds. Start
		// unrelated issuance and verification before waiting on worker A so both
		// account-lock waits can be observed within that bounded window.
		challenge, proof, err := service.Request(quick, emailB, "198.51.100.102", "device-one", "")
		if err != nil {
			t.Fatalf("independent request B blocked: %v", err)
		}
		var codeB string
		select {
		case got := <-sender.recipients:
			if got.recipient != emailB {
				t.Fatal("unexpected recipient")
			}
			codeB = got.code
		case <-quick.Done():
			t.Fatal("independent issuance B blocked")
		}
		var userB uuid.UUID
		if err := pool.QueryRow(ctx, `SELECT id FROM users WHERE email=$1`, emailB).Scan(&userB); err != nil {
			t.Fatal(err)
		}
		lockB, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer lockB.Rollback(ctx)
		if _, err = lockB.Exec(ctx, `SELECT id FROM users WHERE id=$1 FOR UPDATE`, userB); err != nil {
			t.Fatal(err)
		}
		var lockBPID int
		if err := lockB.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&lockBPID); err != nil {
			t.Fatal(err)
		}
		type verification struct {
			result application.BrowserSessionResult
			err    error
		}
		verifyPending := make(chan verification, 1)
		go func() {
			result, err := service.Verify(quick, challenge, proof, codeB, "198.51.100.122", "device-one", "Browser", nil)
			verifyPending <- verification{result, err}
		}()
		deadline := time.Now().Add(5 * time.Second)
		waiters, waitingOnA, waitingOnB := 0, 0, 0
		activeSessions := "[]"
		for {
			var activity string
			if err := pool.QueryRow(ctx, `
				SELECT count(*) FILTER (WHERE wait_event_type='Lock' AND query LIKE '%SELECT id,session_version,NOT is_admin%FROM users%'),
					count(*) FILTER (WHERE wait_event_type='Lock' AND query LIKE '%SELECT id,session_version,NOT is_admin%FROM users%' AND $1=ANY(pg_blocking_pids(pid))),
					count(*) FILTER (WHERE wait_event_type='Lock' AND query LIKE '%SELECT id,session_version,NOT is_admin%FROM users%' AND $2=ANY(pg_blocking_pids(pid))),
					COALESCE((SELECT json_agg(json_build_object(
						'pid',a.pid,'state',a.state,'wait_event_type',a.wait_event_type,'wait_event',a.wait_event,
						'query',left(a.query,240),'blocking_pids',pg_blocking_pids(a.pid)) ORDER BY a.pid)
						FROM pg_stat_activity a
						WHERE a.application_name='otp-lock-integration' AND a.pid<>pg_backend_pid()
							AND a.datname=current_database() AND a.state<>'idle'), '[]'::json)::text
				FROM pg_stat_activity
				WHERE datname=current_database() AND application_name='otp-lock-integration'`, lockAPID, lockBPID).Scan(&waiters, &waitingOnA, &waitingOnB, &activity); err != nil {
				t.Fatal(err)
			}
			if activity != "[]" {
				activeSessions = activity
			}
			// Matching query text alone could count the same account wait twice;
			// require separate blockers for the finalizer and correct verification.
			if waitingOnA > 0 && waitingOnB > 0 {
				break
			}
			if time.Now().After(deadline) {
				select {
				case outcome := <-verifyPending:
					stats := pool.Stat()
					t.Fatalf("OTP operations did not wait on both locked accounts (waiters=%d blocked_by_A=%d blocked_by_B=%d, verification completed with error=%v, pool={total:%d acquired:%d empty_acquires:%d empty_wait:%s max:%d}, active sessions=%s)", waiters, waitingOnA, waitingOnB, outcome.err, stats.TotalConns(), stats.AcquiredConns(), stats.EmptyAcquireCount(), stats.EmptyAcquireWaitTime(), stats.MaxConns(), activeSessions)
				default:
					stats := pool.Stat()
					t.Fatalf("OTP operations did not wait on both locked accounts (waiters=%d blocked_by_A=%d blocked_by_B=%d, verification still pending, pool={total:%d acquired:%d empty_acquires:%d empty_wait:%s max:%d}, active sessions=%s)", waiters, waitingOnA, waitingOnB, stats.TotalConns(), stats.AcquiredConns(), stats.EmptyAcquireCount(), stats.EmptyAcquireWaitTime(), stats.MaxConns(), activeSessions)
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		decoy, decoyProof, err := service.Request(quick, "oracle-decoy@example.test", "198.51.100.105", "device-one", "")
		if err != nil {
			t.Fatal(err)
		}
		for i, item := range []struct {
			id    []byte
			proof string
		}{{challenge, proof}, {decoy, decoyProof}} {
			bounded, cancel := context.WithTimeout(quick, time.Second)
			_, err := service.Verify(bounded, item.id, item.proof, "not-a-code", fmt.Sprintf("198.51.100.%d", 120+i), "device-one", "Browser", nil)
			cancel()
			if !errors.Is(err, application.ErrLoginOTPWrongCode) {
				t.Fatalf("wrong-code path %d waited on account: %v", i, err)
			}
		}
		for i, item := range []struct {
			id    []byte
			proof string
		}{{challenge, proof}, {decoy, decoyProof}} {
			bounded, cancel := context.WithTimeout(quick, time.Second)
			err := service.Fence(bounded, item.id, item.proof, fmt.Sprintf("198.51.100.%d", 123+i), "device-one")
			cancel()
			if err != nil {
				t.Fatalf("fence path %d waited on account: %v", i, err)
			}
		}
		if err := lockB.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		if outcome := <-verifyPending; !errors.Is(outcome.err, application.ErrLoginOTPInvalid) || outcome.result.Tokens.AccessToken != "" {
			t.Fatalf("fence winner allowed session: %v", outcome.err)
		}
		if err := service.Fence(quick, challenge, proof, "198.51.100.103", "device-one"); err != nil {
			t.Fatalf("independent fence B blocked: %v", err)
		}
		if err := service.Fence(quick, challengeA, proofA, "198.51.100.104", "device-one"); err != nil {
			t.Fatalf("fence of unresolved account blocked: %v", err)
		}
		for i, address := range []string{"unknown@example.test", blocked, adminEmail} {
			r := httptest.NewRequest("POST", "/api/auth/v2/login/code/request", strings.NewReader(fmt.Sprintf(`{"email":%q,"device_id":"device-one"}`, address))).WithContext(quick)
			r.Host = "auth.localhost"
			r.RemoteAddr = "172.30.0.250:5000"
			r.Header.Set("Origin", "https://chat.localhost")
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("X-Forwarded-For", fmt.Sprintf("198.51.100.%d", 110+i))
			w := httptest.NewRecorder()
			handler.RequestLoginOTP(w, r)
			if w.Code != 202 {
				t.Fatalf("account-independent HTTP request %d status=%d", i, w.Code)
			}
		}
		if err := lock.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("reclamation advances past locked second-stage rows", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `UPDATE sessions SET otp_challenge_id=NULL,otp_proof_hash=NULL,otp_browser_id=NULL,otp_generation=NULL WHERE otp_challenge_id IS NOT NULL`); err != nil {
			t.Fatal(err)
		}
		seed := seedDistinctOTPHeads(t, ctx, pool, 600)
		if _, err := seed.Exec(ctx, `UPDATE sessions s SET expires_at=clock_timestamp()-interval '1 minute' FROM otp_test_seed x WHERE s.user_id=x.uid`); err != nil {
			t.Fatal(err)
		}
		if _, err := seed.Exec(ctx, `UPDATE browser_auth_heads h SET otp_access_cleanup_after=clock_timestamp()-interval '1 minute' FROM otp_test_seed x WHERE h.browser_id=x.browser`); err != nil {
			t.Fatal(err)
		}
		rows, err := seed.Query(ctx, `SELECT uid FROM otp_test_seed ORDER BY uid LIMIT 256`)
		if err != nil {
			t.Fatal(err)
		}
		var first []uuid.UUID
		for rows.Next() {
			var id uuid.UUID
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				t.Fatal(err)
			}
			first = append(first, id)
		}
		err = rows.Err()
		rows.Close()
		if err != nil || len(first) != 256 {
			t.Fatal("invalid locked-page fixture")
		}
		if _, err = pool.Exec(ctx, `UPDATE login_otp_reclaim_cursors SET after_user=NULL WHERE kind='bindings'`); err != nil {
			t.Fatal(err)
		}
		sessionLock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer sessionLock.Rollback(ctx)
		rows, err = sessionLock.Query(ctx, `SELECT id FROM sessions WHERE user_id=ANY($1::uuid[]) FOR UPDATE`, first)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			t.Fatal(err)
		}
		if err = repo.pruneInactiveOTPFenceBindings(ctx); err != nil {
			t.Fatal(err)
		}
		if err = repo.pruneInactiveOTPFenceBindings(ctx); err != nil {
			t.Fatal(err)
		}
		var cleared, lockedCount int
		if err = seed.QueryRow(ctx, `SELECT count(*) FILTER(WHERE s.otp_challenge_id IS NULL),count(*) FILTER(WHERE s.user_id=ANY($1::uuid[]) AND s.otp_challenge_id IS NOT NULL) FROM sessions s JOIN otp_test_seed x ON x.uid=s.user_id`, first).Scan(&cleared, &lockedCount); err != nil || cleared == 0 || lockedCount != 256 {
			t.Fatalf("session-page progress cleared=%d locked=%d err=%v", cleared, lockedCount, err)
		}
		if err = sessionLock.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		// Isolate marker candidates and lock the first page of heads.
		if _, err = pool.Exec(ctx, `UPDATE login_otp_fence_records f SET created_at=clock_timestamp() WHERE EXISTS(SELECT 1 FROM browser_auth_heads h WHERE h.otp_fence_id=f.challenge_id)`); err != nil {
			t.Fatal(err)
		}
		if _, err = seed.Exec(ctx, `UPDATE login_otp_fence_records f SET created_at=clock_timestamp()-interval '61 minutes',expires_at=clock_timestamp()-interval '1 second' FROM otp_test_seed x WHERE f.challenge_id=x.challenge`); err != nil {
			t.Fatal(err)
		}
		if _, err = pool.Exec(ctx, `UPDATE login_otp_reclaim_cursors SET after_user=NULL WHERE kind='markers'`); err != nil {
			t.Fatal(err)
		}
		headLock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer headLock.Rollback(ctx)
		rows, err = headLock.Query(ctx, `SELECT browser_id FROM browser_auth_heads WHERE user_id=ANY($1::uuid[]) FOR UPDATE`, first)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			t.Fatal(err)
		}
		if err = repo.pruneExpiredOTPFenceMarkers(ctx); err != nil {
			t.Fatal(err)
		}
		if err = repo.pruneExpiredOTPFenceMarkers(ctx); err != nil {
			t.Fatal(err)
		}
		if err = seed.QueryRow(ctx, `SELECT count(*) FILTER(WHERE h.otp_fence_id IS NULL),count(*) FILTER(WHERE h.user_id=ANY($1::uuid[]) AND h.otp_fence_id IS NOT NULL) FROM browser_auth_heads h JOIN otp_test_seed x ON x.browser=h.browser_id`, first).Scan(&cleared, &lockedCount); err != nil || cleared == 0 || lockedCount != 256 {
			t.Fatalf("head-page progress cleared=%d locked=%d err=%v", cleared, lockedCount, err)
		}
		if err = headLock.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		// The same fairness rule applies when markers rather than heads are held.
		if _, err = pool.Exec(ctx, `UPDATE login_otp_reclaim_cursors SET after_user=NULL WHERE kind='markers'`); err != nil {
			t.Fatal(err)
		}
		markerLock, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer markerLock.Rollback(ctx)
		rows, err = markerLock.Query(ctx, `SELECT f.challenge_id FROM login_otp_fence_records f JOIN browser_auth_heads h ON h.otp_fence_id=f.challenge_id WHERE h.user_id=ANY($1::uuid[]) FOR UPDATE OF f`, first)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			t.Fatal(err)
		}
		before := cleared
		if err = repo.pruneExpiredOTPFenceMarkers(ctx); err != nil {
			t.Fatal(err)
		}
		if err = repo.pruneExpiredOTPFenceMarkers(ctx); err != nil {
			t.Fatal(err)
		}
		if err = seed.QueryRow(ctx, `SELECT count(*) FILTER(WHERE h.otp_fence_id IS NULL),count(*) FILTER(WHERE h.user_id=ANY($1::uuid[]) AND h.otp_fence_id IS NOT NULL) FROM browser_auth_heads h JOIN otp_test_seed x ON x.browser=h.browser_id`, first).Scan(&cleared, &lockedCount); err != nil || cleared <= before || lockedCount != 256 {
			t.Fatalf("marker-page progress before=%d cleared=%d locked=%d err=%v", before, cleared, lockedCount, err)
		}
		if err = markerLock.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("distinct near-capacity reclamation preserves active sessions", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `DELETE FROM login_otp_budget_events`); err != nil {
			t.Fatal(err)
		}
		// Isolate this capacity fixture from bindings used by earlier cases.
		if _, err := pool.Exec(ctx, `UPDATE sessions SET otp_challenge_id=NULL,otp_proof_hash=NULL,otp_browser_id=NULL,otp_generation=NULL WHERE otp_challenge_id IS NOT NULL`); err != nil {
			t.Fatal(err)
		}
		var userID uuid.UUID
		if err := pool.QueryRow(ctx, `INSERT INTO users(email_verified_at) VALUES(now()) RETURNING id`).Scan(&userID); err != nil {
			t.Fatal(err)
		}
		challenge := challengeFor(51)
		if err := store(userID, challenge, verifier); err != nil {
			t.Fatal(err)
		}
		seed := seedDistinctOTPHeads(t, ctx, pool, maxLoginOTPFenceBindings)
		p := application.RedeemLoginOTPParams{ChallengeID: challenge, Verifier: verifier, ProofHash: proofHash, SourceKey: bytes.Repeat([]byte{52}, 32), ClientDeviceID: "capacity-device", Browser: uuid.New(), Generation: uuid.New(), RefreshHash: bytes.Repeat([]byte{53}, 32), RefreshExpiresAt: time.Now().Add(time.Hour)}
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); !errors.Is(err, application.ErrLoginOTPUnavailable) {
			t.Fatalf("binding cap did not fail closed: %v", err)
		}
		var redeemed *time.Time
		if err := pool.QueryRow(ctx, `SELECT redeemed_at FROM login_otp_challenges WHERE challenge_id=$1`, challenge).Scan(&redeemed); err != nil || redeemed != nil {
			t.Fatal("capacity denial consumed challenge")
		}
		// All 65,536 refreshes are expired; 59k have passed their horizon and
		// the remaining heads retain still-valid bearer/socket horizons.
		if _, err := seed.Exec(ctx, `UPDATE sessions s SET expires_at=clock_timestamp()-interval '1 minute' FROM otp_test_seed seed WHERE s.user_id=seed.uid`); err != nil {
			t.Fatal(err)
		}
		if _, err := seed.Exec(ctx, `UPDATE browser_auth_heads h SET otp_access_cleanup_after=CASE WHEN seed.n<=59000 THEN clock_timestamp()-interval '1 minute' ELSE clock_timestamp()+interval '71 minutes' END FROM otp_test_seed seed WHERE h.browser_id=seed.browser`); err != nil {
			t.Fatal(err)
		}
		var expiredCount int
		if err := seed.QueryRow(ctx, `SELECT count(*) FROM sessions s JOIN otp_test_seed seed ON seed.uid=s.user_id WHERE s.expires_at<=clock_timestamp()`).Scan(&expiredCount); err != nil || expiredCount != maxLoginOTPFenceBindings {
			t.Fatalf("expired distinct fixture count=%d err=%v", expiredCount, err)
		}
		var protected sharedauth.Identity
		var device uuid.UUID
		if err := seed.QueryRow(ctx, `SELECT uid,device,browser,generation FROM otp_test_seed WHERE n=60000`).Scan(&protected.UserID, &device, &protected.BrowserID, &protected.BrowserGeneration); err != nil {
			t.Fatal(err)
		}
		protected.DeviceID = device.String()
		protected.SessionVersion = 1
		secret := bytes.Repeat([]byte{77}, 32)
		issuer := token.NewJWTIssuer(secret)
		validator := sharedauth.NewSessionValidator(pool, secret)
		access, err := issuer.IssueAccess(protected, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		ticket, err := issuer.IssueWebSocketTicket(protected, 30*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = validator.AuthenticateBearer(ctx, "Bearer "+access); err != nil {
			t.Fatal("protected bearer invalid")
		}
		if _, err = validator.AuthenticateWebSocketTicket(ctx, ticket); err != nil {
			t.Fatal("protected ticket invalid")
		}
		// Hold the earliest 256 eligible accounts. SKIP LOCKED must continue
		// beyond them and reclaim another page instead of starving forever.
		holder, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer holder.Rollback(ctx)
		if _, err := pool.Exec(ctx, `UPDATE login_otp_reclaim_cursors SET after_user=NULL WHERE kind='bindings'`); err != nil {
			t.Fatal(err)
		}
		lockedRows, err := holder.Query(ctx, otpFenceCandidateLockSQL, nil)
		if err != nil {
			t.Fatal(err)
		}
		var locked []uuid.UUID
		for lockedRows.Next() {
			var id uuid.UUID
			if err := lockedRows.Scan(&id); err != nil {
				lockedRows.Close()
				t.Fatal(err)
			}
			locked = append(locked, id)
		}
		err = lockedRows.Err()
		lockedRows.Close()
		if err != nil || len(locked) != 256 {
			t.Fatalf("locked candidate count=%d err=%v", len(locked), err)
		}
		quick, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if err := repo.pruneInactiveOTPFenceBindings(quick); err != nil {
			t.Fatalf("skip-locked reclamation: %v", err)
		}
		var stillLocked, remaining int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE user_id=ANY($1::uuid[]) AND otp_challenge_id IS NOT NULL`, locked).Scan(&stillLocked); err != nil || stillLocked != 256 {
			t.Fatalf("locked bindings changed=%d err=%v", stillLocked, err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE otp_challenge_id IS NOT NULL`).Scan(&remaining); err != nil || remaining >= maxLoginOTPFenceBindings {
			t.Fatalf("later unlocked candidates starved: %d %v", remaining, err)
		}
		if err := holder.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		// A WebSocket can remain open beyond its ticket and refresh expiry.
		// Reclaiming only the OTP binding must not invalidate that generation.
		var openSocket sharedauth.Identity
		var openDevice uuid.UUID
		var openMarker []byte
		if err := seed.QueryRow(ctx, `SELECT seed.uid,seed.device,seed.browser,seed.generation,seed.challenge FROM otp_test_seed seed JOIN sessions s ON s.user_id=seed.uid WHERE seed.n<=59000 AND s.otp_challenge_id IS NULL LIMIT 1`).Scan(&openSocket.UserID, &openDevice, &openSocket.BrowserID, &openSocket.BrowserGeneration, &openMarker); err != nil {
			t.Fatal(err)
		}
		openSocket.DeviceID = openDevice.String()
		openSocket.SessionVersion = 1
		if err = validator.Validate(ctx, openSocket, true); err != nil {
			t.Fatal("expired refresh prematurely invalidated open socket")
		}
		if _, err = validator.AuthenticateBearer(ctx, "Bearer "+access); err != nil {
			t.Fatal("pruning revoked valid bearer")
		}
		if _, err = validator.AuthenticateWebSocketTicket(ctx, ticket); err != nil {
			t.Fatal("pruning revoked valid ticket")
		}
		if err = validator.Validate(ctx, protected, true); err != nil {
			t.Fatal("periodic open-socket validation changed")
		}
		if _, err = pool.Exec(ctx, `ANALYZE sessions; ANALYZE browser_auth_heads; ANALYZE users; ANALYZE login_otp_fence_records`); err != nil {
			t.Fatal(err)
		}
		planTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer planTx.Rollback(ctx)
		planRows, err := planTx.Query(ctx, otpFenceCandidateLockSQL, nil)
		if err != nil {
			t.Fatal(err)
		}
		var planUsers []uuid.UUID
		for planRows.Next() {
			var id uuid.UUID
			if err := planRows.Scan(&id); err != nil {
				planRows.Close()
				t.Fatal(err)
			}
			planUsers = append(planUsers, id)
		}
		err = planRows.Err()
		planRows.Close()
		if err != nil || len(planUsers) == 0 {
			t.Fatal("no near-capacity plan candidates")
		}
		logPlan := func(label, query string, args ...any) {
			t.Helper()
			rows, err := planTx.Query(ctx, `EXPLAIN (ANALYZE, BUFFERS) `+query, args...)
			if err != nil {
				t.Fatal(err)
			}
			for rows.Next() {
				var line string
				if err := rows.Scan(&line); err != nil {
					rows.Close()
					t.Fatal(err)
				}
				if len(line) > 256 {
					line = line[:256] + " [truncated]"
				}
				t.Log(label + ": " + line)
			}
			err = rows.Err()
			rows.Close()
			if err != nil {
				t.Fatal(err)
			}
		}
		logPlan("candidate", otpFenceCandidateLockSQL, nil)
		logPlan("candidate-resume", otpFenceCandidateLockSQL, planUsers[len(planUsers)-1])
		logPlan("update", otpFencePruneUpdateSQL, planUsers)
		logPlan("count", `SELECT count(*) FROM sessions WHERE otp_challenge_id IS NOT NULL`)
		if err = planTx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		if err := repo.RedeemLoginOTP(ctx, p, func(user.Session) error { return nil }); err != nil {
			t.Fatalf("stale capacity was not reclaimed: %v", err)
		}
		// At the end of the proof window, reclaim an unfenced marker without
		// disrupting the already-open socket's generation.
		if _, err := pool.Exec(ctx, `UPDATE login_otp_fence_records f SET created_at=clock_timestamp() WHERE EXISTS(SELECT 1 FROM browser_auth_heads h WHERE h.otp_fence_id=f.challenge_id)`); err != nil {
			t.Fatal(err)
		}
		if _, err := seed.Exec(ctx, `UPDATE login_otp_fence_records f SET created_at=clock_timestamp()-interval '61 minutes',expires_at=clock_timestamp()-interval '1 second' FROM otp_test_seed seed WHERE f.challenge_id=seed.challenge AND seed.n=60000`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_fence_records SET created_at=clock_timestamp()-interval '61 minutes',expires_at=clock_timestamp()-interval '1 second' WHERE challenge_id=$1`, openMarker); err != nil {
			t.Fatal(err)
		}
		var fencedIdentity sharedauth.Identity
		var fencedDevice uuid.UUID
		if err := seed.QueryRow(ctx, `SELECT uid,device,browser,generation FROM otp_test_seed WHERE n=65000`).Scan(&fencedIdentity.UserID, &fencedDevice, &fencedIdentity.BrowserID, &fencedIdentity.BrowserGeneration); err != nil {
			t.Fatal(err)
		}
		fencedIdentity.DeviceID = fencedDevice.String()
		fencedIdentity.SessionVersion = 1
		if _, err := seed.Exec(ctx, `UPDATE login_otp_fence_records f SET created_at=clock_timestamp()-interval '61 minutes',expires_at=clock_timestamp()-interval '1 second',fenced_at=clock_timestamp() FROM otp_test_seed seed WHERE f.challenge_id=seed.challenge AND seed.n=65000`); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE login_otp_reclaim_cursors SET after_user=NULL WHERE kind='markers'`); err != nil {
			t.Fatal(err)
		}
		if err := validator.Validate(ctx, fencedIdentity, true); !errors.Is(err, sharedauth.ErrSessionInvalid) {
			t.Fatal("fenced socket still validates")
		}
		if err := repo.ReclaimLoginOTP(ctx); err != nil {
			t.Fatal(err)
		}
		if _, err = validator.AuthenticateBearer(ctx, "Bearer "+access); err != nil {
			t.Fatal("marker reclamation revoked valid bearer")
		}
		if err = validator.Validate(ctx, protected, true); err != nil {
			t.Fatal("marker reclamation revoked open socket")
		}
		if err = validator.Validate(ctx, openSocket, true); err != nil {
			t.Fatal("expired-refresh open socket did not survive unfenced marker reclamation")
		}
		var detached bool
		if err = pool.QueryRow(ctx, `SELECT otp_fence_id IS NULL FROM browser_auth_heads WHERE browser_id=$1`, protected.BrowserID).Scan(&detached); err != nil || !detached {
			t.Fatal("fixture marker was not reclaimed before migration rerun")
		}
		// Rerunning the migration must not rebuild a deliberately detached
		// marker from still-present legacy session metadata.
		if _, err = admin.Exec(ctx, string(fenceMigration)); err != nil {
			t.Fatalf("post-reclaim migration rerun: %v", err)
		}
		if err = pool.QueryRow(ctx, `SELECT otp_fence_id IS NULL FROM browser_auth_heads WHERE browser_id=$1`, protected.BrowserID).Scan(&detached); err != nil || !detached {
			t.Fatal("migration rerun reattached a reclaimed marker")
		}
		if err = validator.Validate(ctx, protected, true); err != nil {
			t.Fatal("migration rerun disrupted active socket")
		}
		if err = validator.Validate(ctx, fencedIdentity, true); !errors.Is(err, sharedauth.ErrSessionInvalid) {
			t.Fatal("reclaimed fenced marker revived socket")
		}
		var cleared bool
		var version int64
		if err := pool.QueryRow(ctx, `SELECT h.current_refresh_hash IS NULL,u.session_version FROM browser_auth_heads h JOIN users u ON u.id=$2 WHERE h.browser_id=$1`, fencedIdentity.BrowserID, fencedIdentity.UserID).Scan(&cleared, &version); err != nil || !cleared || version != 1 {
			t.Fatal("fenced cleanup changed another account or retained head")
		}
	})
}
