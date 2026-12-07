package application

import (
	"context"
	"encoding/hex"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

var ErrBrowserV3Inactive = errors.New("browser v3 epoch inactive")

const BrowserV3RefreshPrefix = "__Host-zwei_v3_refresh_"

func BrowserV3RefreshProof(hash [32]byte) BrowserCookieProof {
	return BrowserCookieProof{Name: BrowserV3RefreshPrefix + hex.EncodeToString(hash[:16]), Hash: hash}
}

// BrowserV3PasswordTarget is the credential snapshot checked under the user
// lock. Device enrollment is part of the resulting session transaction.
type BrowserV3PasswordTarget struct {
	UserID                     uuid.UUID
	SessionVersion             int64
	PasswordHash               string
	ClientDeviceID, DeviceName string
}

type BrowserV3Issue struct {
	Proof     BrowserCookieProof
	ExpiresAt time.Time
}

type BrowserV3WriteStatus struct {
	State string
	Proof BrowserCookieProof // internal only, never serialize the hash
}

const (
	BrowserV3WriteUnavailable = "unavailable"
	BrowserV3WritePending     = "pending"
	BrowserV3WriteCommitted   = "committed"
)

type BrowserV3SessionRepository interface {
	BrowserV3EnrollmentRepository
	BrowserV3LogoutRepository
	BrowserV3OTPRepository
	FindUserByEmail(context.Context, string) (user.User, error)
	BrowserCookieScopeStatus(context.Context, BrowserCookieScope) (BrowserCookieStatus, error)
	CreateBrowserV3Session(context.Context, BrowserCookieScope, BrowserCookieRequest, BrowserV3PasswordTarget, BrowserV3Issue, func(user.Session) error) error
	RotateBrowserV3Session(context.Context, BrowserCookieScope, BrowserCookieRequest, BrowserV3Issue, func(user.Session) error) error
}

type BrowserV3SessionResult struct {
	BrowserSessionResult
	CookieName       string
	RefreshExpiresAt time.Time
}

type BrowserV3Sessions struct {
	repository                    BrowserV3SessionRepository
	passwords                     PasswordHasher
	tokens                        TokenIssuer
	accessLifetime, proofLifetime time.Duration
	clock                         func() time.Time
}

func NewBrowserV3Sessions(repo BrowserV3SessionRepository, passwords PasswordHasher, tokens TokenIssuer, accessLifetime, proofLifetime time.Duration) *BrowserV3Sessions {
	return &BrowserV3Sessions{repo, passwords, tokens, accessLifetime, proofLifetime, time.Now}
}

func (s *BrowserV3Sessions) Login(ctx context.Context, scope BrowserCookieScope, request BrowserCookieRequest, credentials Credentials) (BrowserV3SessionResult, error) {
	if request.Validate() != nil || request.Purpose != BrowserCookiePassword ||
		!validLogin(credentials.Email, credentials.Password, credentials.DeviceID) || len(credentials.Password) > 72 {
		return BrowserV3SessionResult{}, ErrInvalidInput
	}
	// Authenticate the scope before returning any account-specific outcome.
	// The write transaction revalidates it and claims the exact reservation.
	if _, err := s.repository.BrowserCookieScopeStatus(ctx, scope); err != nil {
		return BrowserV3SessionResult{}, err
	}
	account, err := s.repository.FindUserByEmail(ctx, normalizeEmail(credentials.Email))
	if err != nil || s.passwords.Compare(account.PasswordHash, credentials.Password) != nil {
		return BrowserV3SessionResult{}, ErrCredentials
	}
	if account.KYCStatus != user.KYCActive || !account.EmailVerified {
		return BrowserV3SessionResult{}, ErrAccountInactive
	}
	target := BrowserV3PasswordTarget{account.ID, account.SessionVersion, account.PasswordHash, credentials.DeviceID, credentials.DeviceName}
	return s.issue(ctx, request, func(ctx context.Context, result BrowserV3Issue, issue func(user.Session) error) error {
		return s.repository.CreateBrowserV3Session(ctx, scope, request, target, result, issue)
	})
}

// Rotate takes only the hash of the exact prior proof presented to the HTTP
// boundary. The database binds it to the reservation and rechecks live state.
func (s *BrowserV3Sessions) Rotate(ctx context.Context, scope BrowserCookieScope, request BrowserCookieRequest) (BrowserV3SessionResult, error) {
	if request.Validate() != nil || request.Purpose != BrowserCookieRotation {
		return BrowserV3SessionResult{}, ErrInvalidInput
	}
	return s.issue(ctx, request, func(ctx context.Context, result BrowserV3Issue, issue func(user.Session) error) error {
		return s.repository.RotateBrowserV3Session(ctx, scope, request, result, issue)
	})
}

func (s *BrowserV3Sessions) issue(ctx context.Context, request BrowserCookieRequest, commit func(context.Context, BrowserV3Issue, func(user.Session) error) error) (BrowserV3SessionResult, error) {
	if s.proofLifetime < time.Second || s.accessLifetime < time.Second {
		return BrowserV3SessionResult{}, ErrBrowserV3Inactive
	}
	raw, hash, err := browserRefresh()
	if err != nil {
		return BrowserV3SessionResult{}, err
	}
	next := BrowserV3Issue{Proof: BrowserV3RefreshProof(hash), ExpiresAt: s.clock().Add(s.proofLifetime).UTC().Truncate(time.Microsecond)}
	var access string
	err = commit(ctx, next, func(session user.Session) error {
		var issuanceErr error
		access, issuanceErr = s.tokens.IssueAccess(sharedauth.Identity{
			UserID: session.UserID, DeviceID: session.DeviceID.String(), SessionVersion: session.SessionVersion,
			BrowserID: request.Browser, BrowserGeneration: request.Generation, BrowserEpoch: sharedauth.BrowserEpochV3,
		}, s.accessLifetime)
		if issuanceErr == nil && access == "" {
			return errors.New("empty browser v3 access token")
		}
		return issuanceErr
	})
	if err != nil {
		return BrowserV3SessionResult{}, err
	}
	return BrowserV3SessionResult{
		BrowserSessionResult: BrowserSessionResult{
			BrowserID: request.Browser, Generation: request.Generation,
			Tokens: Tokens{AccessToken: access, RefreshToken: raw, TokenType: "Bearer", ExpiresIn: int64(s.accessLifetime.Seconds())},
		},
		CookieName: next.Proof.Name, RefreshExpiresAt: next.ExpiresAt,
	}, nil
}
