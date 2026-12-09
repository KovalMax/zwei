package application

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"testing"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
	"github.com/google/uuid"
)

type otpRedeemer struct {
	params RedeemLoginOTPParams
	err    error
	calls  int
}

type otpRequestRepo struct {
	issued      bool
	err         error
	email       string
	calls       int
	deadline    time.Time
	authTime    time.Time
	deadlineErr error
}

func (r *otpRequestRepo) LoginOTPDeadline(_ context.Context, observed time.Time) (time.Time, error) {
	r.authTime = observed
	return r.deadline, r.deadlineErr
}

func (r *otpRequestRepo) ReserveLoginOTP(context.Context, []byte, []byte, []byte, []byte, []byte, []byte, ...[]byte) error {
	r.calls++
	return r.err
}
func (r *otpRequestRepo) FinalizeLoginOTP(_ context.Context, email string, _, _ []byte) (bool, error) {
	r.email = email
	return r.issued, r.err
}
func (r *otpRequestRepo) RedeemLoginOTP(context.Context, RedeemLoginOTPParams, func(user.Session) error) error {
	return nil
}
func (r *otpRequestRepo) FenceLoginOTP(context.Context, []byte, []byte, []byte) error  { return nil }
func (r *otpRequestRepo) CancelLoginOTPReservation(context.Context, []byte) error      { return nil }
func (r *otpRequestRepo) ReclaimLoginOTP(context.Context) error                        { return nil }
func (r *otpRequestRepo) RestartLoginOTP(context.Context, []byte, []byte) (int, error) { return 0, nil }

type otpCryptoFake struct{}

func (otpCryptoFake) Generate() (string, string, error)                    { return "12345678", "proof", nil }
func (otpCryptoFake) Digest([]byte, string, string) ([32]byte, error)      { return [32]byte{1}, nil }
func (otpCryptoFake) ProofDigest([]byte, string, string) ([32]byte, error) { return [32]byte{2}, nil }
func (otpCryptoFake) Source(string) ([32]byte, error)                      { return [32]byte{3}, nil }
func (otpCryptoFake) Email(string) ([32]byte, error)                       { return [32]byte{4}, nil }
func (otpCryptoFake) Browser(string) ([32]byte, error)                     { return [32]byte{5}, nil }

type otpDispatcherFake struct {
	calls   int
	full    bool
	cancels int
}

func (d *otpDispatcherFake) Reserve() (LoginOTPReservation, bool) {
	if d.full {
		return nil, false
	}
	return d, true
}
func (d *otpDispatcherFake) Submit(_, _ string, prepare func(context.Context) (bool, error)) bool {
	deliver, _ := prepare(context.Background())
	if deliver {
		d.calls++
	}
	return true
}
func (d *otpDispatcherFake) Cancel() { d.cancels++ }

func TestOTPRequestIsGenericAndOnlyDispatchesIssuedChallenges(t *testing.T) {
	repo := &otpRequestRepo{}
	dispatch := &otpDispatcherFake{}
	s := NewLoginOTP(repo, nil, otpCryptoFake{}, dispatch)
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	repo.deadline = now.Add(10 * time.Minute)
	s.clock = func() time.Time { return now }
	for _, issued := range []bool{false, true} {
		repo.issued = issued
		challenge, proof, err := s.Request(context.Background(), " User@Example.Test ", "192.0.2.1", "device-one", "")
		if err != nil || len(challenge) != 32 || binary.BigEndian.Uint32(challenge[:4]) != uint32(now.Add(10*time.Minute).Unix()) || proof != "proof" || repo.email != "user@example.test" {
			t.Fatalf("request failed: %v", err)
		}
	}
	if dispatch.calls != 1 {
		t.Fatalf("dispatches=%d", dispatch.calls)
	}
	challenge, proof, err := s.Request(context.Background(), "user@example.test", "192.0.2.1", "device-one", "existing-proof")
	if err != nil || len(challenge) != 32 || proof != "existing-proof" {
		t.Fatal("browser proof was not reused")
	}
	before := repo.calls
	dispatch.full = true
	if _, _, err := s.Request(context.Background(), "user@example.test", "192.0.2.1", "device-one", ""); !errors.Is(err, ErrLoginOTPUnavailable) || repo.calls != before {
		t.Fatal("queue saturation must reject before account lookup")
	}
	dispatch.full = false
	for _, skew := range []time.Duration{-4*time.Minute - 59*time.Second, 4*time.Minute + 59*time.Second} {
		s.clock = func() time.Time { return now.Add(skew) }
		challenge, _, err := s.Request(context.Background(), "user@example.test", "192.0.2.1", "device-one", "")
		if err != nil || binary.BigEndian.Uint32(challenge[:4]) != uint32(repo.deadline.Unix()) || !repo.authTime.Equal(now.Add(skew)) {
			t.Fatalf("database deadline under auth clock skew %v: %v", skew, err)
		}
	}
	beforeCalls, beforeCancel := repo.calls, dispatch.cancels
	repo.deadlineErr = ErrLoginOTPUnavailable
	if _, _, err := s.Request(context.Background(), "user@example.test", "192.0.2.1", "device-one", ""); !errors.Is(err, ErrLoginOTPUnavailable) || repo.calls != beforeCalls || dispatch.cancels != beforeCancel+1 {
		t.Fatal("failed database deadline leaked dispatcher reservation")
	}
	repo.deadlineErr = nil
	repo.err = errors.New("database failure")
	if _, _, err := s.Request(context.Background(), "user@example.test", "192.0.2.1", "device-one", ""); !errors.Is(err, repo.err) {
		t.Fatal("database failure not propagated")
	}
	repo.err = ErrInvalidInput
	if _, _, err := s.Request(context.Background(), "user@example.test", "192.0.2.1", "device-one", ""); !errors.Is(err, ErrLoginOTPUnavailable) {
		t.Fatal("internal timestamp rejection was exposed as user error")
	}
}

func (r *otpRedeemer) RedeemLoginOTP(_ context.Context, p RedeemLoginOTPParams, issue func(user.Session) error) error {
	r.calls++
	r.params = p
	if r.err != nil {
		return r.err
	}
	return issue(user.Session{UserID: uuid.New(), DeviceID: uuid.New(), SessionVersion: 1})
}

func TestOTPSessionPublishesOnlyCommittedResult(t *testing.T) {
	s := NewBrowserSessions(&browserRepo{}, fakeTokens{}, time.Minute, time.Hour)
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	s.clock = func() time.Time { return now }
	repo := &otpRedeemer{}
	cmd := RedeemLoginOTPCommand{ChallengeID: bytes.Repeat([]byte{1}, 32), Verifier: bytes.Repeat([]byte{2}, 32), ProofHash: bytes.Repeat([]byte{3}, 32), SourceKey: bytes.Repeat([]byte{4}, 32), ClientDeviceID: "device-123", DeviceName: "browser"}
	result, err := s.RedeemLoginOTP(context.Background(), repo, cmd)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256([]byte(result.Tokens.RefreshToken))
	if result.BrowserID == uuid.Nil || result.Generation == uuid.Nil || !bytes.Equal(hash[:], repo.params.RefreshHash) || !repo.params.RefreshExpiresAt.Equal(now.Add(time.Hour)) {
		t.Fatal("result did not match committed session")
	}
	current := BrowserCredential{BrowserID: result.BrowserID, Generation: result.Generation, RefreshToken: result.Tokens.RefreshToken}
	cmd.Current = &current
	before := repo.calls
	result, err = s.RedeemLoginOTP(context.Background(), repo, cmd)
	if !errors.Is(err, ErrInvalidInput) || repo.calls != before || result.Tokens.AccessToken != "" {
		t.Fatal("OTP replacement must be rejected before repository mutation", err)
	}
	cmd.Current = nil
	repo.err = errors.New("commit failed")
	result, err = s.RedeemLoginOTP(context.Background(), repo, cmd)
	if !errors.Is(err, repo.err) || result.Tokens.RefreshToken != "" || result.Tokens.AccessToken != "" {
		t.Fatal("failed transaction published credentials")
	}
	repo.err = nil
	s.tokens = failingBrowserIssuer{}
	result, err = s.RedeemLoginOTP(context.Background(), repo, cmd)
	if !errors.Is(err, errIssueBrowser) || result.Tokens.RefreshToken != "" || result.Tokens.AccessToken != "" {
		t.Fatal("failed token issuance published credentials")
	}
	cmd.ProofHash = nil
	if _, err := s.RedeemLoginOTP(context.Background(), repo, cmd); !errors.Is(err, ErrInvalidInput) {
		t.Fatal("missing proof accepted")
	}
}

func TestOTPVerifyRejectsAnyPriorHeadBeforeRepository(t *testing.T) {
	repo := &otpRequestRepo{}
	sessions := NewBrowserSessions(&browserRepo{}, fakeTokens{}, time.Minute, time.Hour)
	service := NewLoginOTP(repo, sessions, otpCryptoFake{}, nil)
	prior := &BrowserCredential{BrowserID: uuid.New(), Generation: uuid.New(), RefreshToken: "prior"}
	if result, err := service.Verify(context.Background(), bytes.Repeat([]byte{1}, 32), "proof", "12345678", "192.0.2.1", "device-123", "Browser", prior); !errors.Is(err, ErrInvalidInput) || result.Tokens.AccessToken != "" {
		t.Fatalf("OTP replacement accepted: %v", err)
	}
}
