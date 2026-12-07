package otp

import (
	"bytes"
	"encoding/base64"
	"testing"
)

func TestGenerateAndVerify(t *testing.T) {
	v, err := NewVerifier(bytes.Repeat([]byte{1}, 32))
	if err != nil {
		t.Fatal(err)
	}
	code, proof, err := Generate()
	if err != nil || !validCode(code) {
		t.Fatal("invalid generated credential")
	}
	challenge := bytes.Repeat([]byte{2}, 32)
	digest, err := v.Digest(challenge, code, proof)
	if err != nil || !v.Matches(digest[:], challenge, code, proof) {
		t.Fatal("generated credential did not verify")
	}
	otherProof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32))
	otherChallenge := bytes.Repeat([]byte{4}, 32)
	otherCode := "00000000"
	if code == otherCode {
		otherCode = "00000001"
	}
	if v.Matches(digest[:], challenge, otherCode, proof) ||
		v.Matches(digest[:], challenge, code, otherProof) ||
		v.Matches(digest[:], otherChallenge, code, proof) {
		t.Fatal("credential was not bound to code, proof and challenge")
	}
}

func TestProofDigestSeparatesBrowserAndChallenge(t *testing.T) {
	v, _ := NewVerifier(bytes.Repeat([]byte{1}, 32))
	challenge := bytes.Repeat([]byte{2}, 32)
	proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32))
	other := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	first, err := v.ProofDigest(challenge, proof, "device-one")
	if err != nil {
		t.Fatal(err)
	}
	changed, err := v.ProofDigest(challenge, other, "device-one")
	if err != nil || changed == first {
		t.Fatal("proof not bound")
	}
	changed, err = v.ProofDigest(bytes.Repeat([]byte{5}, 32), proof, "device-one")
	if err != nil || changed == first {
		t.Fatal("challenge not bound")
	}
	code, err := v.Digest(challenge, "00001234", proof)
	if err != nil || code == first {
		t.Fatal("proof and code not purpose separated")
	}
	changed, err = v.ProofDigest(challenge, proof, "device-two")
	if err != nil || changed == first {
		t.Fatal("device not bound")
	}
	if _, err := v.ProofDigest(challenge, proof+"=", "device-one"); err == nil {
		t.Fatal("noncanonical proof accepted")
	}
}

func TestRejectInvalidInputsAndCopyKey(t *testing.T) {
	if _, err := NewVerifier(make([]byte, 31)); err == nil {
		t.Fatal("accepted short key")
	}
	key := bytes.Repeat([]byte{1}, 32)
	v, _ := NewVerifier(key)
	challenge := bytes.Repeat([]byte{2}, 32)
	proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32))
	digest, err := v.Digest(challenge, "00001234", proof)
	if err != nil {
		t.Fatal(err)
	}
	key[0]++
	if !v.Matches(digest[:], challenge, "00001234", proof) {
		t.Fatal("verifier retained mutable key")
	}
	for _, code := range []string{"1234567", "123456789", "1234x678", "１２３４５６７８"} {
		if _, err := v.Digest(challenge, code, proof); err == nil {
			t.Fatal("accepted malformed code")
		}
	}
	if v.Matches(digest[:], challenge, "00001234", proof+"=") ||
		v.Matches(digest[:], challenge[:31], "00001234", proof) ||
		v.Matches(digest[:31], challenge, "00001234", proof) {
		t.Fatal("accepted malformed credential")
	}
}

func TestBudgetKeysArePurposeSeparatedAndCopied(t *testing.T) {
	if _, err := NewBudgetKeys(make([]byte, 31)); err == nil {
		t.Fatal("accepted short budget key")
	}
	key := bytes.Repeat([]byte{7}, 32)
	keys, err := NewBudgetKeys(key)
	if err != nil {
		t.Fatal(err)
	}
	source, err := keys.Source("same-identity")
	if err != nil {
		t.Fatal(err)
	}
	email, err := keys.Email("same-identity")
	if err != nil || source == email {
		t.Fatal("budget identities not purpose separated")
	}
	key[0]++
	again, err := keys.Source("same-identity")
	if err != nil || again != source {
		t.Fatal("budget key retained mutable input")
	}
	if _, err := keys.Email(""); err == nil {
		t.Fatal("accepted empty identity")
	}
	proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32))
	browser, err := keys.Browser(proof)
	if err != nil {
		t.Fatal(err)
	}
	proofAsEmail, err := keys.Email(proof)
	if err != nil || browser == proofAsEmail {
		t.Fatal("browser key is not purpose separated")
	}
	if _, err = keys.Browser(proof + "="); err == nil {
		t.Fatal("accepted malformed browser proof")
	}
}
