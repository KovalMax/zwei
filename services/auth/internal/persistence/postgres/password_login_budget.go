package postgres

import (
	"context"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

type passwordBudgetKeys interface {
	Source(string) ([32]byte, error)
	Email(string) ([32]byte, error)
}

type PasswordLoginBudget struct {
	repository *Repository
	keys       passwordBudgetKeys
}

func NewPasswordLoginBudget(repository *Repository, keys passwordBudgetKeys) *PasswordLoginBudget {
	return &PasswordLoginBudget{repository: repository, keys: keys}
}

func (b *PasswordLoginBudget) Admit(ctx context.Context, source, email string) (func(context.Context) error, error) {
	sourceKey, err := b.keys.Source(source)
	if err != nil {
		return nil, err
	}
	emailKey, err := b.keys.Email(email)
	if err != nil {
		return nil, err
	}
	tx, err := b.repository.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	// Serialize only the short accounting transaction across replicas. Hashing
	// the password and looking up the account happen after this lock is released.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(1515149647, 40)`); err != nil {
		return nil, err
	}
	var now time.Time
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM password_login_attempts WHERE occurred_at <= $1`, now.Add(-time.Minute)); err != nil {
		return nil, err
	}
	var total, sources, emails int
	if err := tx.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE source_key=$1),
		count(*) FILTER (WHERE email_key=$2) FROM password_login_attempts`, sourceKey[:], emailKey[:]).Scan(&total, &sources, &emails); err != nil {
		return nil, err
	}
	if total >= 1200 || sources >= 30 || emails >= 12 {
		return nil, application.ErrPasswordLoginLimited
	}
	var id int64
	if err := tx.QueryRow(ctx, `INSERT INTO password_login_attempts(source_key,email_key,occurred_at) VALUES ($1,$2,$3) RETURNING id`,
		sourceKey[:], emailKey[:], now).Scan(&id); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return func(ctx context.Context) error {
		_, err := b.repository.db.Exec(ctx, `DELETE FROM password_login_attempts WHERE id=$1`, id)
		return err
	}, nil
}
