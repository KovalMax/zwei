package application

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"

	"github.com/google/uuid"
)

type BrowserV3Logout struct {
	RequestID, Subject, Browser, Generation uuid.UUID
	Proof                                   BrowserCookieProof
}

func (c BrowserV3Logout) Valid() bool {
	return c.RequestID != uuid.Nil && c.Subject != uuid.Nil && c.Browser != uuid.Nil && c.Generation != uuid.Nil &&
		c.Proof.Valid() && c.Proof == BrowserV3RefreshProof(c.Proof.Hash)
}

// ReceiptDigest binds confirmation to the selected scope, proof, operation
// and account. A selector by itself is not a receipt or logout credential.
func (c BrowserV3Logout) ReceiptDigest(scope BrowserCookieScope) [32]byte {
	mac := hmac.New(sha256.New, scope.Secret[:])
	mac.Write([]byte("zwei/browser-v3-account-logout/v1\x00"))
	mac.Write(scope.ID[:])
	mac.Write(c.RequestID[:])
	mac.Write(c.Subject[:])
	mac.Write(c.Browser[:])
	mac.Write(c.Generation[:])
	mac.Write(c.Proof.Hash[:])
	var digest [32]byte
	mac.Sum(digest[:0])
	return digest
}

type BrowserV3LogoutSettlement struct {
	RequestID, Subject, Browser, Generation uuid.UUID
	CookieName                              string
	Proof                                   *BrowserCookieProof // nil only when the exact cookie is absent
}

func (c BrowserV3LogoutSettlement) Valid() bool {
	if c.RequestID == uuid.Nil || c.Subject == uuid.Nil || c.Browser == uuid.Nil || c.Generation == uuid.Nil {
		return false
	}
	if c.Proof != nil {
		return c.CookieName == c.Proof.Name && c.Proof.Valid() && *c.Proof == BrowserV3RefreshProof(c.Proof.Hash)
	}
	return ValidBrowserV3ProofName(c.CookieName)
}

const (
	BrowserV3AccountConfirmed = "account_confirmed"
	BrowserV3SessionEnded     = "session_ended"
)

type BrowserV3LogoutOutcome struct {
	State              string
	RetirementRequired bool
}

type BrowserV3LogoutRepository interface {
	LogoutBrowserV3Account(context.Context, BrowserCookieScope, BrowserV3Logout) error
	ConfirmBrowserV3AccountLogout(context.Context, BrowserCookieScope, BrowserV3Logout) error
	SettleBrowserV3Logout(context.Context, BrowserCookieScope, BrowserV3LogoutSettlement) (BrowserV3LogoutOutcome, error)
}

func (s *BrowserV3Sessions) Logout(ctx context.Context, scope BrowserCookieScope, cmd BrowserV3Logout) error {
	return s.repository.LogoutBrowserV3Account(ctx, scope, cmd)
}

func (s *BrowserV3Sessions) ConfirmLogout(ctx context.Context, scope BrowserCookieScope, cmd BrowserV3Logout) error {
	return s.repository.ConfirmBrowserV3AccountLogout(ctx, scope, cmd)
}

func (s *BrowserV3Sessions) SettleLogout(ctx context.Context, scope BrowserCookieScope, cmd BrowserV3LogoutSettlement) (BrowserV3LogoutOutcome, error) {
	return s.repository.SettleBrowserV3Logout(ctx, scope, cmd)
}
