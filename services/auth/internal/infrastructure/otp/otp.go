// Package otp provides credential primitives for an as-yet unwired login flow.
// Callers must enforce expiry, eligibility, attempt limits and single use in
// shared storage; a valid verifier alone does not authorize a session.
package otp

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"math/big"
)

const SecretSize = 32

var errInvalid = errors.New("invalid OTP credential")

// Verifier requires a dedicated, randomly generated key of at least 256 bits.
type Verifier struct{ key []byte }

// Primitives composes independent verifier and rate-limit keys behind the
// application port. Both keys must be provisioned independently.
type Primitives struct {
	verifier *Verifier
	budgets  *BudgetKeys
}

func NewPrimitives(verifierKey, budgetKey []byte) (*Primitives, error) {
	if subtle.ConstantTimeCompare(verifierKey, budgetKey) == 1 {
		return nil, errors.New("OTP keys must be independent")
	}
	v, err := NewVerifier(verifierKey)
	if err != nil {
		return nil, err
	}
	b, err := NewBudgetKeys(budgetKey)
	if err != nil {
		return nil, err
	}
	return &Primitives{verifier: v, budgets: b}, nil
}
func (*Primitives) Generate() (string, string, error) { return Generate() }
func (p *Primitives) Digest(challenge []byte, code, proof string) ([32]byte, error) {
	return p.verifier.Digest(challenge, code, proof)
}
func (p *Primitives) ProofDigest(challenge []byte, proof, device string) ([32]byte, error) {
	return p.verifier.ProofDigest(challenge, proof, device)
}
func (p *Primitives) Source(source string) ([32]byte, error) { return p.budgets.Source(source) }
func (p *Primitives) Email(email string) ([32]byte, error)   { return p.budgets.Email(email) }
func (p *Primitives) Browser(proof string) ([32]byte, error) { return p.budgets.Browser(proof) }

func NewVerifier(key []byte) (*Verifier, error) {
	if len(key) < SecretSize {
		return nil, errors.New("OTP verifier key must be at least 32 bytes")
	}
	return &Verifier{key: append([]byte(nil), key...)}, nil
}

// Generate produces a uniformly distributed eight-digit code and an independent
// browser proof. The code must only be sent by email, the proof only by cookie.
func Generate() (code, proof string, err error) {
	n, err := rand.Int(rand.Reader, big.NewInt(100000000))
	if err != nil {
		return "", "", err
	}
	var b [SecretSize]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", "", err
	}
	return fmt.Sprintf("%08d", n.Int64()), base64.RawURLEncoding.EncodeToString(b[:]), nil
}

// Digest binds the code and independent browser proof to a random challenge
// identifier. Persist only this digest and a hash of the proof, never the code.
func (v *Verifier) Digest(challenge []byte, code, proof string) ([sha256.Size]byte, error) {
	var out [sha256.Size]byte
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(proof)
	if len(challenge) != SecretSize || err != nil || len(decoded) != SecretSize ||
		base64.RawURLEncoding.EncodeToString(decoded) != proof || !validCode(code) {
		return out, errInvalid
	}
	mac := hmac.New(sha256.New, v.key)
	mac.Write([]byte("zwei/login-otp/v1\x00"))
	mac.Write(challenge)
	mac.Write([]byte(code))
	mac.Write(decoded)
	copy(out[:], mac.Sum(nil))
	return out, nil
}

// ProofDigest authenticates possession before charging code/account attempts.
// Its HMAC key is derived separately from the master verifier key and its
// input is domain-separated from the code verifier.
func (v *Verifier) ProofDigest(challenge []byte, proof, deviceID string) ([sha256.Size]byte, error) {
	var out [sha256.Size]byte
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(proof)
	if len(challenge) != SecretSize || err != nil || len(decoded) != SecretSize || base64.RawURLEncoding.EncodeToString(decoded) != proof || len(deviceID) < 8 || len(deviceID) > 128 {
		return out, errInvalid
	}
	key := hmac.New(sha256.New, v.key)
	key.Write([]byte("zwei/login-otp/proof-key/v1\x00"))
	mac := hmac.New(sha256.New, key.Sum(nil))
	mac.Write([]byte("zwei/login-otp/proof/v1\x00"))
	mac.Write(challenge)
	mac.Write(decoded)
	var size [2]byte
	binary.BigEndian.PutUint16(size[:], uint16(len(deviceID)))
	mac.Write(size[:])
	mac.Write([]byte(deviceID))
	copy(out[:], mac.Sum(nil))
	return out, nil
}

func (v *Verifier) Matches(expected, challenge []byte, code, proof string) bool {
	digest, err := v.Digest(challenge, code, proof)
	return err == nil && len(expected) == sha256.Size && subtle.ConstantTimeCompare(expected, digest[:]) == 1
}

func validCode(code string) bool {
	if len(code) != 8 {
		return false
	}
	for i := range code {
		if code[i] < '0' || code[i] > '9' {
			return false
		}
	}
	return true
}
