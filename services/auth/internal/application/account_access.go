package application

import (
	"context"
	"crypto/sha256"
	"errors"

	"github.com/google/uuid"
)

var (
	ErrAccountChanged = errors.New("account changed")
	ErrResetCooldown  = errors.New("reset cooldown")
	ErrResetMail      = errors.New("reset delivery unavailable")
)

type AccountAccess interface {
	ChangeLoginEmail(context.Context, uuid.UUID, string, string) error
	IssueReset(context.Context, uuid.UUID, string, []byte) (string, error)
	ConfirmResetDelivery(context.Context, uuid.UUID, []byte) error
	CheckReset(context.Context, []byte) error
	RedeemReset(context.Context, []byte, string) error
}

type resetMailer interface {
	SendPasswordReset(context.Context, string, string) error
}

func (s *AdminService) accountAccess(ctx context.Context, actor, target uuid.UUID) (AccountAccess, error) {
	if err := s.requireAdmin(ctx, actor); err != nil {
		return nil, err
	}
	store, ok := s.repository.(AccountAccess)
	if !ok || actor == target {
		return nil, ErrAdminTarget
	}
	return store, nil
}

func (s *AdminService) ChangeLoginEmail(ctx context.Context, actor, target uuid.UUID, current, email string) error {
	store, err := s.accountAccess(ctx, actor, target)
	if err != nil {
		return err
	}
	email = normalizeEmail(email)
	if !validEmail(email) || email == current {
		return ErrInvalidInput
	}
	return store.ChangeLoginEmail(ctx, target, current, email)
}

func (s *AdminService) SendReset(ctx context.Context, actor, target uuid.UUID, current string) error {
	store, err := s.accountAccess(ctx, actor, target)
	if err != nil {
		return err
	}
	mailer, ok := s.email.(resetMailer)
	if !ok || s.activationURL == "" {
		return ErrResetMail
	}
	token, hash, err := activationToken()
	if err != nil {
		return err
	}
	recipient, err := store.IssueReset(ctx, target, current, hash)
	if err != nil {
		return err
	}
	if err = mailer.SendPasswordReset(ctx, recipient, s.activationURL+"#reset="+token); err != nil {
		return ErrResetMail
	}
	return store.ConfirmResetDelivery(ctx, target, hash)
}

func (s *Service) ResetPassword(ctx context.Context, token, password string) error {
	store, ok := s.repository.(AccountAccess)
	if !ok || len(token) != 43 || !validPassword(password) {
		return ErrInvalidInput
	}
	digest := sha256.Sum256([]byte(token))
	// Reject unknown credentials before paying the password hashing cost.
	if err := store.CheckReset(ctx, digest[:]); err != nil {
		return err
	}
	hash, err := s.passwords.Hash(password)
	if err != nil {
		return err
	}
	return store.RedeemReset(ctx, digest[:], hash)
}
