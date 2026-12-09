package application

import (
	"context"
	"crypto/sha256"
	"errors"
	"strings"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	"github.com/google/uuid"
)

// BrowserRegistrationRepository commits the invitation, account, device and
// browser head together, including access-token issuance.
type BrowserRegistrationRepository interface {
	RegisterBrowserInvitation(context.Context, CreateUserParams, *BrowserCredential, uuid.UUID, uuid.UUID, []byte, time.Time, func(user.Session) error) error
}

type BrowserRegistration struct {
	auth       *Service
	sessions   *BrowserSessions
	repository BrowserRegistrationRepository
	email      EmailSender
	setupURL   string
}

func (s *BrowserRegistration) SetPasswordSetupEmail(email EmailSender, setupURL string) {
	s.email = email
	s.setupURL = strings.TrimRight(setupURL, "/")
}

func NewBrowserRegistration(auth *Service, sessions *BrowserSessions, repository BrowserRegistrationRepository) *BrowserRegistration {
	return &BrowserRegistration{auth: auth, sessions: sessions, repository: repository}
}

func (s *BrowserRegistration) Register(ctx context.Context, input Credentials, current *BrowserCredential) (bool, BrowserSessionResult, error) {
	if strings.TrimSpace(input.InvitationCode) == "" {
		err := s.RegisterPending(ctx, input)
		return err == nil, BrowserSessionResult{}, err
	}
	if !validCredentials(input.Email, input.Password, input.DisplayName, input.DeviceID) {
		return false, BrowserSessionResult{}, ErrInvalidInput
	}
	if current != nil {
		return false, BrowserSessionResult{}, ErrInvalidInput
	}
	password, err := s.auth.passwords.Hash(input.Password)
	if err != nil {
		return false, BrowserSessionResult{}, err
	}
	browser, err := uuid.NewRandom()
	if err != nil {
		return false, BrowserSessionResult{}, err
	}
	generation, err := uuid.NewRandom()
	if err != nil {
		return false, BrowserSessionResult{}, err
	}
	refresh, hash, err := browserRefresh()
	if err != nil {
		return false, BrowserSessionResult{}, err
	}
	invite := sha256.Sum256([]byte(strings.TrimSpace(input.InvitationCode)))
	params := CreateUserParams{Email: normalizeEmail(input.Email), PasswordHash: password, DisplayName: strings.TrimSpace(input.DisplayName), ClientDeviceID: input.DeviceID, DeviceName: input.DeviceName, KYCStatus: user.KYCActive, EmailVerified: true, InvitationCode: invite[:]}
	var access string
	err = s.repository.RegisterBrowserInvitation(ctx, params, nil, browser, generation, hash[:], s.sessions.clock().Add(s.sessions.refreshLifetime), func(session user.Session) error { return s.sessions.issue(session, browser, generation, &access) })
	if err != nil {
		return false, BrowserSessionResult{}, err
	}
	return false, s.sessions.result(browser, generation, refresh, access), nil
}

// RegisterPending sends a password setup link but neither selects a browser
// head nor issues a session. Invitation enrollment is a separate use case.
func (s *BrowserRegistration) RegisterPending(ctx context.Context, input Credentials) error {
	if !validRegistrationIdentity(input.Email, input.DisplayName, input.DeviceID) {
		return ErrInvalidInput
	}
	if s.email == nil || strings.TrimSpace(s.setupURL) == "" {
		return errors.New("password setup email unavailable")
	}
	token, err := s.auth.registerPending(ctx, input)
	if err != nil {
		return err
	}
	link := s.setupURL + "#setup=" + token
	return s.email.SendPasswordSetup(ctx, normalizeEmail(input.Email), strings.TrimSpace(input.DisplayName), link)
}
