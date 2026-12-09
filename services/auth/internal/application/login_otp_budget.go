package application

import "errors"

// ErrLoginOTPBudgetExceeded must not identify which budget was exhausted.
var ErrLoginOTPBudgetExceeded = errors.New("login code request limited")

// Source/global denial applies independently of account eligibility.
var ErrLoginOTPSourceLimited = errors.New("login code source limited")

// Cooldown applies equally to every normalized address, including decoys.
var ErrLoginOTPCooldown = errors.New("login code cooldown")

// LoginOTPRetryAfterError reports a bounded delay shared by eligible and decoy
// addresses, including browser, recipient and upgrade-cutover limits.
type LoginOTPRetryAfterError struct{ Seconds int }

func (e *LoginOTPRetryAfterError) Error() string { return ErrLoginOTPCooldown.Error() }
func (e *LoginOTPRetryAfterError) Unwrap() error { return ErrLoginOTPCooldown }

// The unexpired challenge is not yet safe to abandon.
var ErrLoginOTPNotExpired = errors.New("login code not expired")

type LoginOTPOperation uint8

const (
	LoginOTPRequest LoginOTPOperation = 1
	LoginOTPVerify  LoginOTPOperation = 2
)
