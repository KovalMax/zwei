package postgres

import (
	"errors"
	"fmt"
	"testing"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/jackc/pgx/v5/pgconn"
)

func TestClassifyRegistrationError(t *testing.T) {
	tests := []struct {
		name string
		err  error
		want bool
	}{
		{"wrapped matching violation", fmt.Errorf("insert user: %w", &pgconn.PgError{Code: "23505", ConstraintName: "users_email_unique"}), true},
		{"wrong constraint", &pgconn.PgError{Code: "23505", ConstraintName: "users_email_key"}, false},
		{"wrong SQLSTATE", &pgconn.PgError{Code: "23503", ConstraintName: "users_email_unique"}, false},
		{"not PostgreSQL", errors.New("duplicate key users_email_unique"), false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := classifyRegistrationError(tt.err)
			if errors.Is(got, application.ErrEmailAlreadyRegistered) != tt.want {
				t.Fatalf("classified=%v, want %v (err=%v)", errors.Is(got, application.ErrEmailAlreadyRegistered), tt.want, got)
			}
		})
	}
}
