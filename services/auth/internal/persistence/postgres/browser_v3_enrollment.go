package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

func (r *Repository) RegisterBrowserV3Invitation(ctx context.Context, scope application.BrowserCookieScope, request application.BrowserCookieRequest, p application.CreateUserParams, result application.BrowserV3Issue, issue func(user.Session) error) error {
	if request.Purpose != application.BrowserCookieInvitation || len(p.InvitationCode) != 32 || p.PasswordHash == "" ||
		p.ClientDeviceID == "" || !validBrowserV3Issue(result, issue) {
		return application.ErrInvalidInput
	}
	return r.ConsumeBrowserCookie(ctx, scope, request, result.Proof, func(tx pgx.Tx) error {
		if err := lockBrowserV3Epoch(ctx, tx); err != nil {
			return err
		}
		var invitation uuid.UUID
		err := tx.QueryRow(ctx, `SELECT id FROM invitation_codes WHERE email=$1 AND code_hash=$2 AND redeemed_at IS NULL
			AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`, p.Email, p.InvitationCode).Scan(&invitation)
		if errors.Is(err, pgx.ErrNoRows) {
			return application.ErrInvitationInvalid
		}
		if err != nil {
			return err
		}
		var account uuid.UUID
		err = tx.QueryRow(ctx, `INSERT INTO users(email,password_hash,display_name,kyc_status,email_verified_at)
			VALUES ($1,$2,$3,$4,clock_timestamp()) RETURNING id`, p.Email, p.PasswordHash, p.DisplayName, user.KYCActive).Scan(&account)
		if err != nil {
			return classifyRegistrationError(err)
		}
		device, err := ensureDevice(ctx, tx, account, p.ClientDeviceID, p.DeviceName)
		if err != nil {
			return err
		}
		if err := createBrowserV3Head(ctx, tx, request.Browser, request.Generation, account, device, 1, result, issue); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE invitation_codes SET redeemed_at=clock_timestamp() WHERE id=$1
			AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp()`, invitation)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return application.ErrInvitationInvalid
		}
		return browserV3ProofUnexpired(ctx, tx, result.ExpiresAt)
	})
}

func (r *Repository) CompleteBrowserV3Setup(ctx context.Context, scope application.BrowserCookieScope, request application.BrowserCookieRequest, p application.BrowserV3SetupParams, result application.BrowserV3Issue, issue func(user.Session) error) error {
	if request.Purpose != application.BrowserCookieSetup || p.TokenHash == [32]byte{} || p.PasswordHash == "" ||
		p.ClientDeviceID == "" || !validBrowserV3Issue(result, issue) {
		return application.ErrInvalidInput
	}
	return r.ConsumeBrowserCookie(ctx, scope, request, result.Proof, func(tx pgx.Tx) error {
		if err := lockBrowserV3Epoch(ctx, tx); err != nil {
			return err
		}
		var account uuid.UUID
		var version int64
		var expiry time.Time
		err := tx.QueryRow(ctx, `SELECT id,session_version,activation_expires_at FROM users
			WHERE activation_token_hash=$1 AND activation_token_purpose='setup' AND activation_expires_at>clock_timestamp()
			AND password_hash IS NULL AND kyc_status IN ($2,$3) FOR UPDATE`, p.TokenHash[:], user.KYCPending, user.KYCActive).Scan(&account, &version, &expiry)
		if errors.Is(err, pgx.ErrNoRows) {
			return application.ErrPasswordSetupInvalid
		}
		if err != nil {
			return err
		}
		device, err := ensureDevice(ctx, tx, account, p.ClientDeviceID, p.DeviceName)
		if err != nil {
			return err
		}
		if err := createBrowserV3Head(ctx, tx, request.Browser, request.Generation, account, device, version, result, issue); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE users SET password_hash=$2, email_verified_at=clock_timestamp(),
			kyc_status=$3, activation_token_hash=NULL,activation_expires_at=NULL,activation_token_purpose=NULL,updated_at=clock_timestamp()
			WHERE id=$1 AND activation_expires_at>clock_timestamp() AND $4::timestamptz>clock_timestamp()`,
			account, p.PasswordHash, user.KYCActive, expiry)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return application.ErrPasswordSetupInvalid
		}
		return browserV3ProofUnexpired(ctx, tx, result.ExpiresAt)
	})
}
