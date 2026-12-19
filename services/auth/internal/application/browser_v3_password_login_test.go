package application

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

func TestBrowserV3PasswordLoginChecksDummyHashAndAdmitsBeforeLookup(t *testing.T) {
	request := BrowserCookieRequest{ID: uuid.New(), Browser: uuid.New(), Generation: uuid.New(), Purpose: BrowserCookiePassword}
	input := Credentials{Email: " Person@Example.Test ", Password: "irrelevant-password", DeviceID: "test-device"}
	repo := &passwordLoginRepository{}
	hasher := &passwordLoginHasher{}
	attempts := &passwordLoginAttempts{}
	sessions := NewBrowserV3Sessions(repo, hasher, nil, time.Minute, time.Hour, attempts)
	login := func() error {
		_, err := sessions.Login(context.Background(), BrowserCookieScope{}, request, input, "198.51.100.1")
		return err
	}

	attempts.err = ErrPasswordLoginLimited
	if err := login(); !errors.Is(err, ErrPasswordLoginLimited) || repo.lookups != 0 || hasher.hash != "" {
		t.Fatalf("limited attempt reached credentials: %v", err)
	}
	if attempts.email != "person@example.test" || attempts.source != "198.51.100.1" {
		t.Fatal("attempt keys were not normalized")
	}

	attempts.err = nil
	if err := login(); !errors.Is(err, ErrCredentials) || hasher.hash != dummyPasswordHash {
		t.Fatalf("missing account did not perform a dummy comparison: %v", err)
	}
	repo.account = user.User{ID: uuid.New()}
	if err := login(); !errors.Is(err, ErrCredentials) || hasher.hash != dummyPasswordHash {
		t.Fatalf("account without a password did not perform a dummy comparison: %v", err)
	}
}

type passwordLoginRepository struct {
	BrowserV3SessionRepository
	account user.User
	lookups int
}

func (*passwordLoginRepository) BrowserCookieScopeStatus(context.Context, BrowserCookieScope) (BrowserCookieStatus, error) {
	return BrowserCookieStatus{}, nil
}

func (r *passwordLoginRepository) FindUserByEmail(context.Context, string) (user.User, error) {
	r.lookups++
	if r.account.ID == uuid.Nil {
		return user.User{}, errors.New("no account")
	}
	return r.account, nil
}

type passwordLoginHasher struct {
	PasswordHasher
	hash string
}

func (h *passwordLoginHasher) Compare(hash, _ string) error {
	h.hash = hash
	return nil
}

type passwordLoginAttempts struct {
	source, email string
	err           error
}

func (a *passwordLoginAttempts) Admit(_ context.Context, source, email string) error {
	a.source, a.email = source, email
	return a.err
}
