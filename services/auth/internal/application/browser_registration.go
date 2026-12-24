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

// ErrPasswordSetupDelivery reports that an existing account did not get a usable
// setup link. The joined cause is private: callers must neither return nor log it.
var ErrPasswordSetupDelivery = errors.New("password setup delivery failed")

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
// Repeating it for an unfinished account mails a new link within a fixed budget.
func (s *BrowserRegistration) RegisterPending(ctx context.Context, input Credentials) error {
	if !validRegistrationIdentity(input.Email, input.DisplayName, input.DeviceID) {
		return ErrInvalidInput
	}
	if s.email == nil || strings.TrimSpace(s.setupURL) == "" {
		return errors.New("password setup email unavailable")
	}
	email := normalizeEmail(input.Email)
	token, err := s.auth.registerPending(ctx, input)
	switch {
	case err == nil:
		// The stored link stays valid if this fails, since the relay may still
		// have accepted the message.
		err = s.sendPasswordSetup(ctx, email, strings.TrimSpace(input.DisplayName), token)
	case errors.Is(err, ErrEmailAlreadyRegistered):
		err = s.reissuePasswordSetup(ctx, email)
	default:
		return err
	}
	if err == nil || errors.Is(err, ErrEmailAlreadyRegistered) {
		return err
	}
	return errors.Join(ErrPasswordSetupDelivery, err)
}

// reissuePasswordSetup mails a replacement link for an unfinished account. The
// admitted attempt is committed before the relay is contacted, and the earlier
// link keeps working until the relay has accepted the new one.
func (s *BrowserRegistration) reissuePasswordSetup(ctx context.Context, email string) error {
	claim, err := s.auth.repository.ClaimPasswordSetupReissue(ctx, email, PasswordSetupReissuePolicy{
		LinkLifetime: setupLinkLifetime,
		Interval:     15 * time.Minute,
		Window:       24 * time.Hour,
		MaxAttempts:  6,
	})
	if err != nil {
		return err
	}
	token, hash, err := activationToken()
	if err != nil {
		return err
	}
	if err := s.sendPasswordSetup(ctx, claim.Email, claim.DisplayName, token); err != nil {
		return err
	}
	// The mailed link is useless until it is stored, so a client that has
	// disconnected by now must not prevent that. The write gets its own deadline.
	install, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	return s.auth.repository.InstallPasswordSetupReissue(install, claim, hash, claim.AttemptedAt.Add(setupLinkLifetime))
}

func (s *BrowserRegistration) sendPasswordSetup(ctx context.Context, email, displayName, token string) error {
	return s.email.SendPasswordSetup(ctx, email, displayName, s.setupURL+"#setup="+token)
}
