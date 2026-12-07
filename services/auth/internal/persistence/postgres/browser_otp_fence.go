package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/jackc/pgx/v5"
)

// Caller holds the browser head lock. SHARE serializes the final mutation with
// fence updates without making the fence acquire an account/head lock.
func lockOTPFenceForMutation(ctx context.Context, tx pgx.Tx, marker []byte) error {
	if marker == nil {
		return nil
	}
	if len(marker) != 32 {
		return application.ErrRefreshToken
	}
	var fenced *time.Time
	err := tx.QueryRow(ctx, `SELECT fenced_at FROM login_otp_fence_records WHERE challenge_id=$1 FOR SHARE`, marker).Scan(&fenced)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && fenced != nil) {
		return application.ErrRefreshToken
	}
	return err
}
