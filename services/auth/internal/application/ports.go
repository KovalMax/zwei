package application

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

type Repository interface {
	CreateUserWithDevice(context.Context, CreateUserParams) (uuid.UUID, uuid.UUID, error)
	FindUserByEmail(context.Context, string) (user.User, error)
	EnsureDevice(context.Context, uuid.UUID, string, string) (uuid.UUID, error)
	StorePushSubscription(context.Context, uuid.UUID, uuid.UUID, int64, uuid.UUID, uuid.UUID, PushSubscription) error
	VerifyPushSubscription(context.Context, uuid.UUID, uuid.UUID, int64, PushSubscription) (bool, error)
	DeletePushSubscription(context.Context, uuid.UUID, uuid.UUID, int64, uuid.UUID, uuid.UUID, string) error
	DeleteCurrentPushSubscription(context.Context, uuid.UUID, uuid.UUID, int64, uuid.UUID, uuid.UUID) error
	Profile(context.Context, uuid.UUID) (user.Profile, error)
	UpdateProfile(context.Context, uuid.UUID, *string, *string, *string, *bool) error
	GiphyEnabled(context.Context) (bool, error)
	SetGiphyEnabled(context.Context, bool) (bool, error)
	IsAdmin(context.Context, uuid.UUID) (bool, error)
	ListAdminUsers(context.Context) ([]user.AdminUser, error)
	SetKYCStatus(context.Context, uuid.UUID, user.KYCStatus) error
	PrepareActivation(context.Context, uuid.UUID, []byte, time.Time) (string, string, bool, bool, error)
	PrepareActivationEmail(context.Context, uuid.UUID, []byte, time.Time) (string, string, bool, error)
	// Claim and install report ErrEmailAlreadyRegistered when the account may not,
	// or no longer, get this link.
	ClaimPasswordSetupReissue(context.Context, string, PasswordSetupReissuePolicy) (PasswordSetupReissueClaim, error)
	InstallPasswordSetupReissue(context.Context, PasswordSetupReissueClaim, []byte, time.Time) error
	VerifyActivation(context.Context, []byte, time.Time) error
	CreateInvitation(context.Context, string, []byte, uuid.UUID, time.Time) (user.Invitation, error)
	ListInvitations(context.Context) ([]user.Invitation, error)
	RevokeInvitation(context.Context, uuid.UUID) error
	CreateAdmin(context.Context, string, string, string) error
}

type PushSubscription struct {
	Endpoint string
	P256DH   string
	Auth     string
}

type CreateUserParams struct {
	Email          string
	PasswordHash   string
	DisplayName    string
	ClientDeviceID string
	DeviceName     string
	KYCStatus      user.KYCStatus
	EmailVerified  bool
	InvitationCode []byte
	SetupTokenHash []byte
	SetupExpiresAt time.Time
}

// PasswordSetupReissuePolicy limits replacement links for one account. The mail
// of the registration itself is no attempt, but Interval counts from any setup
// link. Window is fixed: it starts with an attempt and does not slide.
type PasswordSetupReissuePolicy struct {
	LinkLifetime time.Duration
	Interval     time.Duration
	Window       time.Duration
	MaxAttempts  int
}

// PasswordSetupReissueClaim is one admitted attempt and the account state it
// was admitted for. A replacement link may be installed only while both still
// match. The previous credential is absent when the account had none.
type PasswordSetupReissueClaim struct {
	UserID            uuid.UUID
	Email             string
	DisplayName       string
	SessionVersion    int64
	AttemptedAt       time.Time
	PreviousHash      []byte
	PreviousPurpose   *string
	PreviousExpiresAt *time.Time
}

type EmailSender interface {
	SendActivation(context.Context, string, string, string) error
	SendPasswordSetup(context.Context, string, string, string) error
	SendInvitation(context.Context, string, string) error
}

type PasswordHasher interface {
	Hash(string) (string, error)
	Compare(string, string) error
}

type TokenIssuer interface {
	IssueAccess(sharedauth.Identity, time.Duration) (string, error)
	IssueWebSocketTicket(sharedauth.Identity, time.Duration) (string, error)
}
