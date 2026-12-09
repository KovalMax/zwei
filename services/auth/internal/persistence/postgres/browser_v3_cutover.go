package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

// CutoverBrowserV3 is for the explicit offline operator command only.
// The service must not call it at startup or through an HTTP route.
func (r *Repository) CutoverBrowserV3(ctx context.Context) (bool, error) {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	changed, err := cutoverBrowserV3Tx(ctx, tx)
	if err != nil {
		return false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return changed, nil
}

func cutoverBrowserV3Tx(ctx context.Context, tx pgx.Tx) (bool, error) {
	if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout='5s'`); err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(1515149647,51)`); err != nil {
		return false, err
	}
	// Acquire the strongest protocol lock before touching session rows;
	// don't upgrade an already-held row lock while doing the final DDL.
	if _, err := tx.Exec(ctx, `LOCK TABLE browser_session_protocol IN ACCESS EXCLUSIVE MODE`); err != nil {
		return false, err
	}
	var epoch int16
	if err := tx.QueryRow(ctx, `SELECT epoch FROM browser_session_protocol WHERE singleton FOR UPDATE`).Scan(&epoch); err != nil {
		return false, err
	}
	if epoch == application.BrowserCookieScopeEpoch {
		return false, nil // one-time operation; never sign out new v3 users
	}
	if epoch != 2 {
		return false, errors.New("browser v3 cutover requires epoch 2")
	}
	var ready bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version='0050_browser_cookie_otp_reservation_purpose')
		AND NOT EXISTS (SELECT 1 FROM browser_auth_heads WHERE protocol_epoch=3)`).Scan(&ready); err != nil {
		return false, err
	}
	if !ready {
		return false, errors.New("browser v3 cutover prerequisites are not satisfied")
	}
	// All valid sessions predating epoch 3 are old. Preserve their historical
	// rows, user session versions, push subscriptions, and devices.
	for _, query := range []string{
		`UPDATE sessions SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL`,
		`UPDATE browser_auth_heads SET user_id=NULL,current_refresh_hash=NULL,updated_at=clock_timestamp()
			WHERE protocol_epoch=2 AND (user_id IS NOT NULL OR current_refresh_hash IS NOT NULL)`,
		// 0047's hold is removed inside this transaction, never by startup
		// or a replayable migration. Its forward-only trigger remains.
		`ALTER TABLE browser_session_protocol DROP CONSTRAINT browser_session_v3_rollout_blocked`,
		`UPDATE browser_session_protocol SET epoch=3 WHERE singleton AND epoch=2`,
	} {
		if _, err := tx.Exec(ctx, query); err != nil {
			return false, err
		}
	}
	return true, nil
}
