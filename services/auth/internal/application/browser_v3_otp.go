package application

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"strings"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

type BrowserV3OTPRepository interface {
	RedeemBrowserV3OTP(context.Context, BrowserCookieScope, BrowserCookieRequest, RedeemLoginOTPParams, BrowserV3Issue, func(user.Session) error) error
	FenceBrowserV3OTP(context.Context, BrowserCookieScope, [32]byte, [32]byte, [32]byte) error
	RestartBrowserV3OTP(context.Context, BrowserCookieScope, [32]byte, [32]byte, [32]byte) (int, error)
}

// BrowserV3OTPProof is server-only and purpose separated from the scope
// credential. It binds a challenge to one selected scope without adding a
// separate browser cookie or allowing a v2 proof to authorize a v3 request.
func BrowserV3OTPProof(scope BrowserCookieScope) string {
	mac := hmac.New(sha256.New, scope.Secret[:])
	mac.Write([]byte("zwei/browser-v3-otp-proof/v1\x00"))
	mac.Write(scope.ID[:])
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// VerifyOTP shares proof derivation and budgets with existing login-code
// verification, but it can never use a password reservation or a v2 writer.
func (s *BrowserV3Sessions) VerifyOTP(ctx context.Context, scope BrowserCookieScope, request BrowserCookieRequest, crypto LoginOTPCrypto,
	challenge []byte, code, source, deviceID, deviceName string) (BrowserV3SessionResult, error) {
	deviceID = strings.TrimSpace(deviceID)
	if request.Validate() != nil || request.Purpose != BrowserCookieOTP || crypto == nil ||
		len(challenge) != 32 || source == "" || len(deviceID) < 8 || len(deviceID) > 128 || len(deviceName) > 128 {
		return BrowserV3SessionResult{}, ErrInvalidInput
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	sourceKey, err := crypto.Source(source)
	if err != nil {
		return BrowserV3SessionResult{}, err
	}
	proof := BrowserV3OTPProof(scope)
	proofHash, _ := crypto.ProofDigest(challenge, proof, deviceID)
	verifier, _ := crypto.Digest(challenge, code, proof)
	return s.issue(ctx, request, func(ctx context.Context, result BrowserV3Issue, issue func(user.Session) error) error {
		p := RedeemLoginOTPParams{
			ChallengeID: challenge, Verifier: verifier[:], ProofHash: proofHash[:], SourceKey: sourceKey[:],
			ClientDeviceID: deviceID, DeviceName: deviceName, Browser: request.Browser, Generation: request.Generation,
			RefreshHash: result.Proof.Hash[:], RefreshExpiresAt: result.ExpiresAt,
		}
		return s.repository.RedeemBrowserV3OTP(ctx, scope, request, p, result, issue)
	})
}

func (s *BrowserV3Sessions) FenceOTP(ctx context.Context, scope BrowserCookieScope, crypto LoginOTPCrypto, challenge [32]byte, source, deviceID string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	proof, key, err := browserV3OTPRecoveryMaterial(scope, crypto, challenge, source, deviceID)
	if err != nil {
		return err
	}
	return s.repository.FenceBrowserV3OTP(ctx, scope, challenge, proof, key)
}

func (s *BrowserV3Sessions) RestartOTP(ctx context.Context, scope BrowserCookieScope, crypto LoginOTPCrypto, challenge [32]byte, source, deviceID string) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	proof, key, err := browserV3OTPRecoveryMaterial(scope, crypto, challenge, source, deviceID)
	if err != nil {
		return 0, err
	}
	return s.repository.RestartBrowserV3OTP(ctx, scope, challenge, proof, key)
}

func browserV3OTPRecoveryMaterial(scope BrowserCookieScope, crypto LoginOTPCrypto, challenge [32]byte, source, deviceID string) (proof, key [32]byte, err error) {
	deviceID = strings.TrimSpace(deviceID)
	if challenge == [32]byte{} || crypto == nil || source == "" || len(deviceID) < 8 || len(deviceID) > 128 {
		return proof, key, ErrInvalidInput
	}
	key, err = crypto.Source(source)
	if err != nil {
		return
	}
	proof, err = crypto.ProofDigest(challenge[:], BrowserV3OTPProof(scope), deviceID)
	return
}
