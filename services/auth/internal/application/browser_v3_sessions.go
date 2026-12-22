package application

import (
	"context"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

var ErrBrowserV3Inactive = errors.New("browser v3 epoch inactive")
var ErrPasswordLoginLimited = errors.New("password sign-in temporarily limited")

// A public dummy bcrypt hash at the same cost as stored passwords.
const dummyPasswordHash = "$2y$10$U./erSU4hG3UU25sCFGF0.SEhqxurOj9xsQXOSA6b8Zc/b9yXxtkC"

type PasswordAttemptBudget interface {
	Admit(context.Context, string, string) (func(context.Context) error, error)
}

const BrowserV3RefreshPrefix = "__Host-zwei_v3_refresh_"
const browserV3ProofNameHashBytes = 16

func BrowserV3RefreshProof(hash [32]byte) BrowserCookieProof {
	return BrowserCookieProof{Name: BrowserV3RefreshPrefix + hex.EncodeToString(hash[:browserV3ProofNameHashBytes]), Hash: hash}
}

func ValidBrowserV3ProofName(name string) bool {
	suffix, found := strings.CutPrefix(name, BrowserV3RefreshPrefix)
	return found && len(suffix) == hex.EncodedLen(browserV3ProofNameHashBytes) && !strings.ContainsFunc(suffix, func(c rune) bool {
		return !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f')
	})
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
	VoidBrowserCookieReservation(context.Context, BrowserCookieScope, BrowserCookieRequest) error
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
	attempts                      PasswordAttemptBudget
}

func NewBrowserV3Sessions(repo BrowserV3SessionRepository, passwords PasswordHasher, tokens TokenIssuer, accessLifetime, proofLifetime time.Duration, attempts PasswordAttemptBudget) *BrowserV3Sessions {
	return &BrowserV3Sessions{repo, passwords, tokens, accessLifetime, proofLifetime, time.Now, attempts}
}

func (s *BrowserV3Sessions) Login(ctx context.Context, scope BrowserCookieScope, request BrowserCookieRequest, credentials Credentials, source string) (BrowserV3SessionResult, error) {
	if request.Validate() != nil || request.Purpose != BrowserCookiePassword ||
		!validLogin(credentials.Email, credentials.Password, credentials.DeviceID) || len(credentials.Password) > 72 {
		return BrowserV3SessionResult{}, ErrInvalidInput
	}
	// Authenticate the scope before returning any account-specific outcome.
	// The write transaction revalidates it and claims the exact reservation.
	if _, err := s.repository.BrowserCookieScopeStatus(ctx, scope); err != nil {
		return BrowserV3SessionResult{}, err
	}
	email := normalizeEmail(credentials.Email)
	if s.attempts == nil {
		return BrowserV3SessionResult{}, ErrBrowserV3Inactive
	}
	release, err := s.attempts.Admit(ctx, source, email)
	if err != nil {
		return BrowserV3SessionResult{}, err
	}
	account, err := s.repository.FindUserByEmail(ctx, email)
	hash := account.PasswordHash
	if err != nil || hash == "" {
		hash = dummyPasswordHash
	}
	passwordErr := s.passwords.Compare(hash, credentials.Password)
	if err != nil || account.PasswordHash == "" || passwordErr != nil {
		return BrowserV3SessionResult{}, ErrCredentials
	}
	if account.KYCStatus != user.KYCActive || !account.EmailVerified {
		return BrowserV3SessionResult{}, ErrAccountInactive
	}
	// Keep failed and in-flight checks charged. A verified credential is not
	// a guess; release only its own debit, never another request's failures.
	_ = release(ctx)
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
	result, err := s.issue(ctx, request, func(ctx context.Context, result BrowserV3Issue, issue func(user.Session) error) error {
		return s.repository.RotateBrowserV3Session(ctx, scope, request, result, issue)
	})
	if errors.Is(err, ErrRefreshToken) {
		// Report a definitive rejection only after fencing delayed copies.
		if voidErr := s.repository.VoidBrowserCookieReservation(ctx, scope, request); voidErr != nil {
			return BrowserV3SessionResult{}, voidErr
		}
	}
	return result, err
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
