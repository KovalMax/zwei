package application

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"strings"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	"github.com/google/uuid"
)

// ErrLoginOTPInvalid deliberately combines invalid, expired, exhausted and
// ineligible credentials. Transport must not disclose account existence.
var ErrLoginOTPInvalid = errors.New("invalid login code")

// WrongCode is request-local proof that this verification performed no
// session mutation. The same outcome applies to real and decoy challenges.
var ErrLoginOTPWrongCode = errors.New("incorrect login code")

type LoginOTPCrypto interface {
	Generate() (string, string, error)
	Digest([]byte, string, string) ([32]byte, error)
	ProofDigest([]byte, string, string) ([32]byte, error)
	Source(string) ([32]byte, error)
	Email(string) ([32]byte, error)
	Browser(string) ([32]byte, error)
}

type LoginOTPRepository interface {
	LoginOTPSessionRepository
	LoginOTPDeadline(context.Context, time.Time) (time.Time, error)
	ReserveLoginOTP(context.Context, []byte, []byte, []byte, []byte, []byte, []byte, ...[]byte) error
	CancelLoginOTPReservation(context.Context, []byte) error
	FinalizeLoginOTP(context.Context, string, []byte, []byte) (bool, error)
	ReclaimLoginOTP(context.Context) error
	FenceLoginOTP(context.Context, []byte, []byte, []byte) error
	RestartLoginOTP(context.Context, []byte, []byte) (int, error)
}

// Fence must complete before a client abandons a pending verification. It
// invalidates only the head minted by this challenge, not the whole account.
func (s *LoginOTP) Fence(ctx context.Context, challenge []byte, proof, source, deviceID string) error {
	deviceID = strings.TrimSpace(deviceID)
	if s == nil || s.repo == nil || s.crypto == nil || len(challenge) != 32 || source == "" || len(deviceID) < 8 || len(deviceID) > 128 {
		return ErrInvalidInput
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	sourceKey, err := s.crypto.Source(source)
	if err != nil {
		return err
	}
	proofHash, _ := s.crypto.ProofDigest(challenge, proof, deviceID)
	return s.repo.FenceLoginOTP(ctx, challenge, proofHash[:], sourceKey[:])
}

type LoginOTPReservation interface {
	Submit(string, string, func(context.Context) (bool, error)) bool
	Cancel()
}
type LoginOTPDispatcher interface {
	Reserve() (LoginOTPReservation, bool)
}

var ErrLoginOTPUnavailable = errors.New("login code temporarily unavailable")

type LoginOTP struct {
	repo     LoginOTPRepository
	sessions *BrowserSessions
	crypto   LoginOTPCrypto
	dispatch LoginOTPDispatcher
	clock    func() time.Time
}

func NewLoginOTP(repo LoginOTPRepository, sessions *BrowserSessions, crypto LoginOTPCrypto, dispatch LoginOTPDispatcher) *LoginOTP {
	return &LoginOTP{repo: repo, sessions: sessions, crypto: crypto, dispatch: dispatch, clock: time.Now}
}

// Request reserves a proof-bound decoy before asynchronously resolving an
// account. Cooldown and queue saturation are independent of eligibility.
func (s *LoginOTP) Request(ctx context.Context, email, source, deviceID, existingProof string) ([]byte, string, error) {
	return s.RequestWithProofs(ctx, email, source, deviceID, existingProof, nil)
}

// RequestWithProofs also considers challenge-specific proofs left by parallel
// first-tab responses, so a later stable-cookie overwrite cannot lose a code.
func (s *LoginOTP) RequestWithProofs(ctx context.Context, email, source, deviceID, existingProof string, otherProofs []string) ([]byte, string, error) {
	deviceID = strings.TrimSpace(deviceID)
	if s == nil || s.repo == nil || s.crypto == nil || s.dispatch == nil || !validEmail(email) || len(deviceID) < 8 || len(deviceID) > 128 || source == "" || len(otherProofs) > 64 {
		return nil, "", ErrInvalidInput
	}
	email = normalizeEmail(email)
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	reservation, ok := s.dispatch.Reserve()
	if !ok {
		return nil, "", ErrLoginOTPUnavailable
	}
	defer reservation.Cancel()
	challenge := make([]byte, 32)
	dbDeadline, err := s.repo.LoginOTPDeadline(ctx, s.clock().UTC())
	if err != nil {
		return nil, "", err
	}
	deadline := dbDeadline.UTC().Unix()
	if deadline <= 0 || deadline > int64(^uint32(0)) {
		return nil, "", ErrLoginOTPUnavailable
	}
	binary.BigEndian.PutUint32(challenge[:4], uint32(deadline))
	if _, err := rand.Read(challenge[4:]); err != nil {
		return nil, "", err
	}
	code, proof, err := s.crypto.Generate()
	if err != nil {
		return nil, "", err
	}
	if existingProof != "" {
		proof = existingProof
	}
	verifier, err := s.crypto.Digest(challenge, code, proof)
	if err != nil {
		return nil, "", err
	}
	proofHash, err := s.crypto.ProofDigest(challenge, proof, deviceID)
	if err != nil {
		return nil, "", err
	}
	sourceKey, err := s.crypto.Source(source)
	if err != nil {
		return nil, "", err
	}
	emailKey, err := s.crypto.Email(email)
	if err != nil {
		return nil, "", err
	}
	browserKey, err := s.crypto.Browser(proof)
	if err != nil {
		return nil, "", err
	}
	otherKeys := make([][]byte, 0, len(otherProofs))
	seen := map[[32]byte]bool{browserKey: true}
	for _, candidate := range otherProofs {
		key, err := s.crypto.Browser(candidate)
		if err != nil {
			return nil, "", ErrInvalidInput
		}
		if !seen[key] {
			seen[key] = true
			otherKeys = append(otherKeys, append([]byte(nil), key[:]...))
		}
	}
	if err := s.repo.ReserveLoginOTP(ctx, challenge, verifier[:], proofHash[:], sourceKey[:], emailKey[:], browserKey[:], otherKeys...); err != nil {
		// All reservation material was generated internally; a rejected
		// timestamp indicates clock/configuration failure, not bad user input.
		if errors.Is(err, ErrInvalidInput) {
			return nil, "", ErrLoginOTPUnavailable
		}
		if errors.Is(err, ErrLoginOTPUnavailable) {
			// Schedule bounded maintenance uniformly at capacity; never send mail.
			reservation.Submit("", "", func(workerCtx context.Context) (bool, error) {
				workerCtx, cancel := context.WithTimeout(workerCtx, 5*time.Second)
				defer cancel()
				return false, s.repo.ReclaimLoginOTP(workerCtx)
			})
		}
		return nil, "", err
	}
	workerChallenge := append([]byte(nil), challenge...)
	if !reservation.Submit(email, code, func(workerCtx context.Context) (bool, error) {
		workerCtx, cancel := context.WithTimeout(workerCtx, 5*time.Second)
		defer cancel()
		return s.repo.FinalizeLoginOTP(workerCtx, email, workerChallenge, emailKey[:])
	}) {
		// Queue shutdown may race the committed reservation. Cleanup has its
		// own deadline so a canceled request cannot strand an unused code.
		cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		_ = s.repo.CancelLoginOTPReservation(cleanup, challenge)
		stop()
		return nil, "", ErrLoginOTPUnavailable
	}
	return challenge, proof, nil
}

// Restart is a non-authenticating expiry barrier, not logout or session
// recovery. Only a successful result permits abandoning the pending intent.
func (s *LoginOTP) Restart(ctx context.Context, challenge []byte, source string) (int, error) {
	if s == nil || s.repo == nil || s.crypto == nil || len(challenge) != 32 || source == "" {
		return 0, ErrInvalidInput
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	key, err := s.crypto.Source(source)
	if err != nil {
		return 0, err
	}
	return s.repo.RestartLoginOTP(ctx, challenge, key[:])
}

func (s *LoginOTP) Verify(ctx context.Context, challenge []byte, proof, code, source, deviceID, deviceName string, current *BrowserCredential) (BrowserSessionResult, error) {
	deviceID = strings.TrimSpace(deviceID)
	if s == nil || s.repo == nil || s.sessions == nil || s.crypto == nil || current != nil || len(challenge) != 32 || source == "" || len(deviceID) < 8 || len(deviceID) > 128 || len(deviceName) > 128 {
		return BrowserSessionResult{}, ErrInvalidInput
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	sourceKey, err := s.crypto.Source(source)
	if err != nil {
		return BrowserSessionResult{}, err
	}
	// Invalid proof/code inputs still reach the shared source/global limiter;
	// a valid proof with a malformed code still consumes an account attempt.
	proofHash, _ := s.crypto.ProofDigest(challenge, proof, deviceID)
	verifier, _ := s.crypto.Digest(challenge, code, proof)
	return s.sessions.RedeemLoginOTP(ctx, s.repo, RedeemLoginOTPCommand{ChallengeID: challenge, Verifier: verifier[:], ProofHash: proofHash[:], SourceKey: sourceKey[:], ClientDeviceID: deviceID, DeviceName: deviceName, Current: current})
}

// RedeemLoginOTPParams contains only hashed credentials and generated session
// material. Current must be nil: OTP always creates an independent head.
type RedeemLoginOTPParams struct {
	ChallengeID, Verifier []byte
	// ProofHash is independently keyed and challenge-bound. A copied challenge
	// ID alone cannot consume the account budget or the code attempt counter.
	ProofHash []byte
	// SourceKey is a purpose-separated keyed digest of the trusted client IP.
	SourceKey                  []byte
	ClientDeviceID, DeviceName string
	Browser, Generation        uuid.UUID
	Current                    *BrowserCredential
	RefreshHash                []byte
	RefreshExpiresAt           time.Time
}

// LoginOTPSessionRepository must atomically validate and consume the challenge,
// mutate the browser session, and roll back if issuance or commit fails.
type LoginOTPSessionRepository interface {
	RedeemLoginOTP(context.Context, RedeemLoginOTPParams, func(user.Session) error) error
}

// All byte fields are server-computed digests; none are caller assertions.
type RedeemLoginOTPCommand struct {
	ChallengeID, Verifier, ProofHash, SourceKey []byte
	ClientDeviceID, DeviceName                  string
	Current                                     *BrowserCredential
}

// RedeemLoginOTP publishes credentials only after the atomic repository commit.
func (s *BrowserSessions) RedeemLoginOTP(ctx context.Context, repo LoginOTPSessionRepository, cmd RedeemLoginOTPCommand) (BrowserSessionResult, error) {
	if repo == nil || cmd.Current != nil || len(cmd.ChallengeID) != 32 || len(cmd.Verifier) != 32 || len(cmd.ProofHash) != 32 || len(cmd.SourceKey) != 32 || len(cmd.ClientDeviceID) < 8 || len(cmd.ClientDeviceID) > 128 {
		return BrowserSessionResult{}, ErrInvalidInput
	}
	browser, err := uuid.NewRandom()
	if err != nil {
		return BrowserSessionResult{}, err
	}
	generation, err := uuid.NewRandom()
	if err != nil {
		return BrowserSessionResult{}, err
	}
	refresh, hash, err := browserRefresh()
	if err != nil {
		return BrowserSessionResult{}, err
	}
	params := RedeemLoginOTPParams{ChallengeID: cmd.ChallengeID, Verifier: cmd.Verifier, ProofHash: cmd.ProofHash, SourceKey: cmd.SourceKey, ClientDeviceID: cmd.ClientDeviceID, DeviceName: cmd.DeviceName, Browser: browser, Generation: generation, Current: cmd.Current, RefreshHash: hash[:], RefreshExpiresAt: s.clock().Add(s.refreshLifetime)}
	var access string
	err = repo.RedeemLoginOTP(ctx, params, func(session user.Session) error { return s.issue(session, browser, generation, &access) })
	if err != nil {
		return BrowserSessionResult{}, err
	}
	return s.result(browser, generation, refresh, access), nil
}
