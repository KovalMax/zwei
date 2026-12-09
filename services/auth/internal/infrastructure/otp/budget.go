package otp

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
)

// BudgetKeys hashes already-normalized identities before they enter the
// database. Use an independently generated key, not the OTP verifier key.
type BudgetKeys struct{ key []byte }

func NewBudgetKeys(key []byte) (*BudgetKeys, error) {
	if len(key) < SecretSize {
		return nil, errors.New("OTP budget key must be at least 32 bytes")
	}
	return &BudgetKeys{key: append([]byte(nil), key...)}, nil
}

func (k *BudgetKeys) Source(normalized string) ([sha256.Size]byte, error) {
	return k.digest("source", normalized)
}

func (k *BudgetKeys) Email(normalized string) ([sha256.Size]byte, error) {
	return k.digest("email", normalized)
}

// Browser accepts only a canonical high-entropy proof; raw proof material is
// never stored and its budget namespace differs from email and source keys.
func (k *BudgetKeys) Browser(proof string) ([sha256.Size]byte, error) {
	if len(proof) != base64.RawURLEncoding.EncodedLen(SecretSize) {
		return [sha256.Size]byte{}, errors.New("invalid OTP browser proof")
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(proof)
	if err != nil || len(decoded) != SecretSize || base64.RawURLEncoding.EncodeToString(decoded) != proof {
		return [sha256.Size]byte{}, errors.New("invalid OTP browser proof")
	}
	return k.digest("browser", proof)
}

func (k *BudgetKeys) digest(kind, value string) ([sha256.Size]byte, error) {
	var out [sha256.Size]byte
	if len(value) == 0 || len(value) > 320 {
		return out, errors.New("invalid OTP budget identity")
	}
	mac := hmac.New(sha256.New, k.key)
	mac.Write([]byte("zwei/login-otp-budget/v1\x00"))
	mac.Write([]byte(kind))
	mac.Write([]byte{0})
	mac.Write([]byte(value))
	copy(out[:], mac.Sum(nil))
	return out, nil
}
