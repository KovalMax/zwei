package application

import (
	"context"
	"crypto/sha256"
	"strings"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

type BrowserV3SetupParams struct {
	TokenHash                  [32]byte
	PasswordHash               string
	ClientDeviceID, DeviceName string
}

type BrowserV3EnrollmentRepository interface {
	RegisterBrowserV3Invitation(context.Context, BrowserCookieScope, BrowserCookieRequest, CreateUserParams, BrowserV3Issue, func(user.Session) error) error
	CompleteBrowserV3Setup(context.Context, BrowserCookieScope, BrowserCookieRequest, BrowserV3SetupParams, BrowserV3Issue, func(user.Session) error) error
}

func (s *BrowserV3Sessions) RegisterInvitation(ctx context.Context, scope BrowserCookieScope, request BrowserCookieRequest, input Credentials) (BrowserV3SessionResult, error) {
	invite := strings.TrimSpace(input.InvitationCode)
	if request.Validate() != nil || request.Purpose != BrowserCookieInvitation ||
		!validCredentials(input.Email, input.Password, input.DisplayName, input.DeviceID) ||
		len(input.Password) > 72 || invite == "" || len(invite) > 128 {
		return BrowserV3SessionResult{}, ErrInvalidInput
	}
	if _, err := s.repository.BrowserCookieScopeStatus(ctx, scope); err != nil {
		return BrowserV3SessionResult{}, err
	}
	password, err := s.passwords.Hash(input.Password)
	if err != nil {
		return BrowserV3SessionResult{}, err
	}
	inviteHash := sha256.Sum256([]byte(invite))
	params := CreateUserParams{
		Email: normalizeEmail(input.Email), PasswordHash: password, DisplayName: strings.TrimSpace(input.DisplayName),
		ClientDeviceID: input.DeviceID, DeviceName: input.DeviceName, InvitationCode: inviteHash[:],
	}
	return s.issue(ctx, request, func(ctx context.Context, result BrowserV3Issue, issue func(user.Session) error) error {
		return s.repository.RegisterBrowserV3Invitation(ctx, scope, request, params, result, issue)
	})
}

func (s *BrowserV3Sessions) CompleteSetup(ctx context.Context, scope BrowserCookieScope, request BrowserCookieRequest, token, password, deviceID, deviceName string) (BrowserV3SessionResult, error) {
	deviceID = strings.TrimSpace(deviceID)
	if request.Validate() != nil || request.Purpose != BrowserCookieSetup || len(token) < 32 || len(token) > 128 ||
		!validPassword(password) || len(deviceID) < 8 || len(deviceID) > 128 {
		return BrowserV3SessionResult{}, ErrInvalidInput
	}
	if _, err := s.repository.BrowserCookieScopeStatus(ctx, scope); err != nil {
		return BrowserV3SessionResult{}, err
	}
	passwordHash, err := s.passwords.Hash(password)
	if err != nil {
		return BrowserV3SessionResult{}, err
	}
	params := BrowserV3SetupParams{sha256.Sum256([]byte(token)), passwordHash, deviceID, deviceName}
	return s.issue(ctx, request, func(ctx context.Context, result BrowserV3Issue, issue func(user.Session) error) error {
		return s.repository.CompleteBrowserV3Setup(ctx, scope, request, params, result, issue)
	})
}
