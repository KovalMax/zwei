package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func lockOTPReclaimCursor(ctx context.Context, tx pgx.Tx, kind string) (*uuid.UUID, bool, error) {
	var after *uuid.UUID
	err := tx.QueryRow(ctx, `SELECT after_user FROM login_otp_reclaim_cursors WHERE kind=$1 FOR UPDATE SKIP LOCKED`, kind).Scan(&after)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return after, true, nil
}

func advanceOTPReclaimCursor(ctx context.Context, tx pgx.Tx, kind string, users []uuid.UUID) error {
	var after any
	if len(users) > 0 {
		after = users[len(users)-1]
	}
	_, err := tx.Exec(ctx, `UPDATE login_otp_reclaim_cursors SET after_user=$2 WHERE kind=$1`, kind, after)
	return err
}

// ReclaimLoginOTP runs only in bounded background work, never on a request's
// observable account-dependent path. It preserves live unfenced generations.
func (r *Repository) ReclaimLoginOTP(ctx context.Context) error {
	if err := r.pruneInactiveOTPFenceBindings(ctx); err != nil {
		return err
	}
	return r.pruneExpiredOTPFenceMarkers(ctx)
}

const otpExpiredMarkerCandidateLockSQL = `WITH candidates AS MATERIALIZED (
	SELECT DISTINCT h.user_id FROM browser_auth_heads h JOIN login_otp_fence_records f ON f.challenge_id=h.otp_fence_id
	WHERE h.user_id IS NOT NULL AND f.created_at<=clock_timestamp()-interval '1 hour' AND f.expires_at<=clock_timestamp() AND NOT EXISTS(SELECT 1 FROM login_otp_challenges c WHERE c.challenge_id=f.challenge_id AND c.expires_at>clock_timestamp()) AND (f.restart_blocked_until IS NULL OR f.restart_blocked_until<=clock_timestamp())
) SELECT u.id FROM users u JOIN candidates c ON c.user_id=u.id WHERE ($1::uuid IS NULL OR u.id>$1) ORDER BY u.id LIMIT 256 FOR UPDATE OF u SKIP LOCKED`

func (r *Repository) pruneExpiredOTPFenceMarkers(ctx context.Context) error {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	after, locked, err := lockOTPReclaimCursor(ctx, tx, "markers")
	if err != nil {
		return err
	}
	if !locked {
		return tx.Commit(ctx)
	}
	rows, err := tx.Query(ctx, otpExpiredMarkerCandidateLockSQL, after)
	if err != nil {
		return err
	}
	var users []uuid.UUID
	for rows.Next() {
		var id uuid.UUID
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		users = append(users, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	if len(users) == 0 {
		if after != nil {
			if err = advanceOTPReclaimCursor(ctx, tx, "markers", nil); err != nil {
				return err
			}
		}
		return tx.Commit(ctx)
	}
	if err = advanceOTPReclaimCursor(ctx, tx, "markers", users); err != nil {
		return err
	}
	rows, err = tx.Query(ctx, `SELECT h.browser_id,h.generation,h.user_id,h.otp_fence_id,f.fenced_at
		FROM browser_auth_heads h JOIN login_otp_fence_records f ON f.challenge_id=h.otp_fence_id
		WHERE h.user_id=ANY($1::uuid[]) AND f.created_at<=clock_timestamp()-interval '1 hour' AND f.expires_at<=clock_timestamp() AND NOT EXISTS(SELECT 1 FROM login_otp_challenges c WHERE c.challenge_id=f.challenge_id AND c.expires_at>clock_timestamp()) AND (f.restart_blocked_until IS NULL OR f.restart_blocked_until<=clock_timestamp())
		ORDER BY h.browser_id LIMIT 256 FOR UPDATE OF h,f SKIP LOCKED`, users)
	if err != nil {
		return err
	}
	type candidate struct {
		browser, generation, user uuid.UUID
		marker                    []byte
		fenced                    *time.Time
	}
	var found []candidate
	for rows.Next() {
		var c candidate
		if err = rows.Scan(&c.browser, &c.generation, &c.user, &c.marker, &c.fenced); err != nil {
			rows.Close()
			return err
		}
		found = append(found, c)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, c := range found {
		if c.fenced != nil {
			// An explicit fence already invalidated this generation. Clearing the
			// head preserves that denial after the marker is reclaimed.
			_, err = tx.Exec(ctx, `UPDATE browser_auth_heads SET user_id=NULL,current_refresh_hash=NULL,otp_fence_id=NULL,updated_at=clock_timestamp() WHERE browser_id=$1 AND generation=$2 AND user_id=$3 AND otp_fence_id=$4`, c.browser, c.generation, c.user, c.marker)
		} else {
			// The proof window and challenge have expired. Detaching an unfenced
			// marker does not revoke a live bearer, refresh or open socket.
			_, err = tx.Exec(ctx, `UPDATE browser_auth_heads SET otp_fence_id=NULL WHERE browser_id=$1 AND generation=$2 AND user_id=$3 AND otp_fence_id=$4`, c.browser, c.generation, c.user, c.marker)
		}
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `DELETE FROM login_otp_fence_records f WHERE f.challenge_id=$1 AND f.expires_at<=clock_timestamp() AND NOT EXISTS(SELECT 1 FROM login_otp_challenges c WHERE c.challenge_id=f.challenge_id AND c.expires_at>clock_timestamp()) AND NOT EXISTS(SELECT 1 FROM browser_auth_heads h WHERE h.otp_fence_id=f.challenge_id)`, c.marker); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
