package postgres

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// seedDistinctOTPHeads builds an isolated, deterministic near-capacity fixture.
// A retained temp table lets tests address exact head/session combinations.
func seedDistinctOTPHeads(t *testing.T, ctx context.Context, pool *pgxpool.Pool, count int) *pgxpool.Conn {
	t.Helper()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = conn.Exec(context.Background(), `DROP TABLE IF EXISTS otp_test_seed`); conn.Release() })
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	prefix := "otpseed" + uuid.NewString()[:8]
	_, err = tx.Exec(ctx, `CREATE TEMP TABLE otp_test_seed ON COMMIT PRESERVE ROWS AS SELECT n,
		md5($1||':u:'||n::text)::uuid AS uid,md5($1||':d:'||n::text)::uuid AS device,
		md5($1||':b:'||n::text)::uuid AS browser,md5($1||':g:'||n::text)::uuid AS generation,
		decode(md5($1||':r1:'||n::text)||md5($1||':r2:'||n::text),'hex') AS refresh,
		decode(md5($1||':c1:'||n::text)||md5($1||':c2:'||n::text),'hex') AS challenge
		FROM generate_series(1,$2::integer) n`, prefix, count)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `INSERT INTO users(id,email,email_verified_at) SELECT uid,$1||'-'||n::text||'@example.test',clock_timestamp() FROM otp_test_seed`, prefix); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `INSERT INTO devices(id,user_id,client_device_id) SELECT device,uid,'capacity-device' FROM otp_test_seed`); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,expires_at,created_at)
		SELECT challenge,decode(repeat('11',32),'hex'),decode(repeat('22',32),'hex'),decode(repeat('33',32),'hex'),clock_timestamp()+interval '10 minutes',clock_timestamp() FROM otp_test_seed`); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `INSERT INTO sessions(user_id,device_id,refresh_token_hash,user_session_version,expires_at,otp_challenge_id,otp_proof_hash,otp_browser_id,otp_generation)
		SELECT uid,device,refresh,1,clock_timestamp()+interval '1 hour',challenge,decode(repeat('11',32),'hex'),browser,generation FROM otp_test_seed`); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `INSERT INTO browser_auth_heads(browser_id,generation,user_id,current_refresh_hash,otp_fence_id)
		SELECT browser,generation,uid,refresh,challenge FROM otp_test_seed`); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `UPDATE browser_auth_heads h SET otp_access_cleanup_after=clock_timestamp()+interval '71 minutes' FROM otp_test_seed seed WHERE h.browser_id=seed.browser`); err != nil {
		t.Fatal(err)
	}
	return conn
}
