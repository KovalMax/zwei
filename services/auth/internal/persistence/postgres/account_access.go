package postgres

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

// The session version fences browser sessions, in-flight login and OTP proofs.
const rotateAccess = `session_version=session_version+1, updated_at=clock_timestamp(),
 activation_token_hash=NULL, activation_expires_at=NULL, activation_token_purpose=NULL,
 reset_hash=NULL, reset_expires_at=NULL, reset_version=NULL`

const managedAccount = `NOT is_admin AND password_hash IS NOT NULL AND password_hash <> ''`

// StorePushSubscription locks the same account before validating its version.
// Delete in a second statement so we also see enrollments committed while the
// UPDATE waited for that lock. Both call and message delivery read this table.
func (r *Repository) rotateAccount(ctx context.Context, invalid error, statement string, args ...any) error {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var id uuid.UUID
	err = tx.QueryRow(ctx, statement+` RETURNING id`, args...).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return invalid
	}
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `DELETE FROM push_subscriptions WHERE user_id=$1`, id); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (r *Repository) ChangeLoginEmail(ctx context.Context, id uuid.UUID, current, email string) error {
	err := r.rotateAccount(ctx, application.ErrAccountChanged, `UPDATE users SET email=$3,email_verified_at=clock_timestamp(),`+rotateAccess+`
 WHERE id=$1 AND email=$2 AND `+managedAccount+` AND kyc_status=$4`, id, current, email, user.KYCActive)
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" {
		return application.ErrEmailAlreadyRegistered
	}
	return err
}

func (r *Repository) IssueReset(ctx context.Context, id uuid.UUID, current string, hash []byte) (string, error) {
	var email string
	err := r.db.QueryRow(ctx, `UPDATE users SET reset_hash=$3,reset_version=session_version,
 reset_attempted_at=clock_timestamp(),reset_expires_at=NULL
 WHERE id=$1 AND email=$2 AND `+managedAccount+` AND kyc_status=$4
 AND (reset_attempted_at IS NULL OR reset_attempted_at<=clock_timestamp()-interval '1 minute')
 RETURNING email`, id, current, hash, user.KYCActive).Scan(&email)
	if errors.Is(err, pgx.ErrNoRows) {
		var eligible bool
		if err = r.db.QueryRow(ctx, `SELECT EXISTS(SELECT FROM users WHERE id=$1 AND email=$2 AND `+managedAccount+` AND kyc_status=$3)`, id, current, user.KYCActive).Scan(&eligible); err != nil {
			return "", err
		}
		if eligible {
			return "", application.ErrResetCooldown
		}
		return "", application.ErrAccountChanged
	}
	return email, err
}

// A pending hash cannot be redeemed. A failed or cancelled relay leaves it
// inert, and a late delivery cannot restore a credential after rotation.
func (r *Repository) ConfirmResetDelivery(ctx context.Context, id uuid.UUID, hash []byte) error {
	result, err := r.db.Exec(ctx, `UPDATE users SET reset_expires_at=clock_timestamp()+interval '30 minutes'
		WHERE id=$1 AND reset_hash=$2 AND reset_version=session_version AND reset_expires_at IS NULL
		AND `+managedAccount+` AND kyc_status=$3`, id, hash, user.KYCActive)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return application.ErrAccountChanged
	}
	return nil
}

const usableReset = `reset_hash=$1 AND reset_version=session_version AND reset_expires_at>clock_timestamp() AND ` + managedAccount + ` AND kyc_status=$2`

func (r *Repository) CheckReset(ctx context.Context, digest []byte) error {
	var id uuid.UUID
	err := r.db.QueryRow(ctx, `SELECT id FROM users WHERE `+usableReset, digest, user.KYCActive).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrInvalidInput
	}
	return err
}

func (r *Repository) RedeemReset(ctx context.Context, digest []byte, passwordHash string) error {
	return r.rotateAccount(ctx, application.ErrInvalidInput, `UPDATE users SET password_hash=$3,email_verified_at=coalesce(email_verified_at,clock_timestamp()),`+rotateAccess+` WHERE `+usableReset, digest, user.KYCActive, passwordHash)
}
