package auth

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var ErrSessionInvalid = errors.New("invalid or revoked session")
var ErrSessionUnavailable = errors.New("session validation unavailable")

type sessionVersionReader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// SessionValidator verifies the account version and active browser protocol epoch.
type SessionValidator struct {
	reader sessionVersionReader
	secret []byte
}

func NewSessionValidator(reader sessionVersionReader, secret []byte) *SessionValidator {
	return &SessionValidator{reader: reader, secret: secret}
}

func (v *SessionValidator) AuthenticateBearer(ctx context.Context, authorization string) (Identity, error) {
	identity, err := ParseBearerHeader(authorization, v.secret)
	if err != nil {
		return Identity{}, err
	}
	return identity, v.Validate(ctx, identity, false)
}

func (v *SessionValidator) AuthenticateWebSocketTicket(ctx context.Context, ticket string) (Identity, error) {
	identity, err := ParseWebSocketTicket(ticket, v.secret)
	if err != nil {
		return Identity{}, err
	}
	return identity, v.Validate(ctx, identity, true)
}

func (v *SessionValidator) Validate(ctx context.Context, identity Identity, requireDevice bool) error {
	if identity.UserID == uuid.Nil || (requireDevice && identity.DeviceID == "") {
		return ErrSessionInvalid
	}
	if identity.BrowserID == uuid.Nil || identity.BrowserGeneration == uuid.Nil {
		return ErrSessionInvalid
	}
	epoch := identity.BrowserEpoch
	switch epoch {
	case 0:
		epoch = BrowserEpochV2
	case BrowserEpochV3:
	default:
		return ErrSessionInvalid
	}
	query := `SELECT EXISTS (
		SELECT 1 FROM users u JOIN browser_auth_heads h ON h.user_id = u.id
		JOIN browser_session_protocol p ON p.singleton AND p.epoch = h.protocol_epoch
		WHERE u.id = $1 AND u.session_version = $2 AND h.browser_id = $3 AND h.generation = $4
		AND h.protocol_epoch = $5 AND h.current_refresh_hash IS NOT NULL
		AND (h.otp_fence_id IS NULL OR EXISTS (SELECT 1 FROM login_otp_fence_records f
			WHERE f.challenge_id=h.otp_fence_id AND f.fenced_at IS NULL))`
	if epoch == BrowserEpochV3 {
		query += ` AND EXISTS (SELECT 1 FROM sessions s
			WHERE s.user_id=u.id AND s.refresh_token_hash=h.current_refresh_hash AND s.user_session_version=u.session_version
			AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())`
	}
	var active bool
	err := v.reader.QueryRow(ctx, query+")", identity.UserID, identity.SessionVersion, identity.BrowserID, identity.BrowserGeneration, epoch).Scan(&active)
	if err != nil {
		return ErrSessionUnavailable
	}
	if !active {
		return ErrSessionInvalid
	}
	return nil
}
