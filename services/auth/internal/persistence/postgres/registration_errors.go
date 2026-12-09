package postgres

import (
	"errors"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/jackc/pgx/v5/pgconn"
)

func classifyRegistrationError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "users_email_unique" {
		return errors.Join(application.ErrEmailAlreadyRegistered, err)
	}
	return err
}
