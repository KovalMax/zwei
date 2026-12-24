package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

// awaitsPasswordSetup matches an ordinary account that has not finished
// registration. A stored credential qualifies only as an explicit setup link.
// It takes the pending and active KYC states as $1 and $2.
const awaitsPasswordSetup = `password_hash IS NULL AND email_verified_at IS NULL AND NOT is_admin AND kyc_status IN ($1,$2)
	AND CASE WHEN activation_token_hash IS NULL THEN activation_token_purpose IS NULL ELSE activation_token_purpose='setup' END`

// ClaimPasswordSetupReissue admits and charges one attempt. It reads the
// database clock only after it holds the account row, so every replica and every
// queued retry decides on the same spacing and budget. The commit releases the
// row before the caller contacts the mail relay.
func (r *Repository) ClaimPasswordSetupReissue(ctx context.Context, email string, policy application.PasswordSetupReissuePolicy) (application.PasswordSetupReissueClaim, error) {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return application.PasswordSetupReissueClaim{}, err
	}
	defer tx.Rollback(ctx)
	var claim application.PasswordSetupReissueClaim
	err = tx.QueryRow(ctx, `SELECT id FROM users WHERE email=$1 FOR UPDATE`, email).Scan(&claim.UserID)
	if err == nil {
		err = tx.QueryRow(ctx, `WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS at), limits AS (
				SELECT at, at-make_interval(secs => $4) AS interval_ago, at-make_interval(secs => $5) AS window_ago FROM clock
			)
			UPDATE users SET setup_reissue_attempted_at=at,
				setup_reissue_window_started_at=CASE WHEN setup_reissue_window_started_at>window_ago THEN setup_reissue_window_started_at ELSE at END,
				setup_reissue_attempts=CASE WHEN setup_reissue_window_started_at>window_ago THEN setup_reissue_attempts+1 ELSE 1 END
			FROM limits WHERE id=$3 AND `+awaitsPasswordSetup+`
				AND (activation_token_hash IS NULL OR activation_expires_at IS NULL OR activation_expires_at-make_interval(secs => $6)<=interval_ago)
				AND (setup_reissue_attempted_at IS NULL OR setup_reissue_attempted_at<=interval_ago)
				AND (setup_reissue_window_started_at IS NULL OR setup_reissue_window_started_at<=window_ago OR setup_reissue_attempts<$7)
			RETURNING email, display_name, session_version, setup_reissue_attempted_at,
				activation_token_hash, activation_token_purpose, activation_expires_at`,
			user.KYCPending, user.KYCActive, claim.UserID, policy.Interval.Seconds(), policy.Window.Seconds(),
			policy.LinkLifetime.Seconds(), policy.MaxAttempts).
			Scan(&claim.Email, &claim.DisplayName, &claim.SessionVersion, &claim.AttemptedAt,
				&claim.PreviousHash, &claim.PreviousPurpose, &claim.PreviousExpiresAt)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return application.PasswordSetupReissueClaim{}, application.ErrEmailAlreadyRegistered
	}
	if err != nil {
		return application.PasswordSetupReissueClaim{}, err
	}
	return claim, tx.Commit(ctx)
}

// InstallPasswordSetupReissue makes a mailed link usable if the account is still
// as the attempt found it. A newer attempt, a finished setup and any
// administrative change win over a relay that answers late.
func (r *Repository) InstallPasswordSetupReissue(ctx context.Context, claim application.PasswordSetupReissueClaim, hash []byte, expiresAt time.Time) error {
	// An UPDATE that outlives the caller's deadline must stay uncommitted.
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	result, err := tx.Exec(ctx, `UPDATE users SET activation_token_hash=$3, activation_expires_at=$4,
			activation_token_purpose='setup', updated_at=clock_timestamp()
		WHERE `+awaitsPasswordSetup+` AND id=$5 AND email=$6 AND session_version=$7 AND setup_reissue_attempted_at=$8
			AND activation_token_hash IS NOT DISTINCT FROM $9
			AND activation_token_purpose IS NOT DISTINCT FROM $10
			AND activation_expires_at IS NOT DISTINCT FROM $11`,
		user.KYCPending, user.KYCActive, hash, expiresAt, claim.UserID, claim.Email, claim.SessionVersion, claim.AttemptedAt,
		claim.PreviousHash, claim.PreviousPurpose, claim.PreviousExpiresAt)
	if err != nil {
		return err
	}
	if result.RowsAffected() == 0 {
		return application.ErrEmailAlreadyRegistered
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
