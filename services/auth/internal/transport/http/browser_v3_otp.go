package httptransport

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

type browserV3OTPRequester interface {
	RequestWithProofs(context.Context, string, string, string, string, []string) ([]byte, string, error)
}

func (h *browserV3Cookies) otpRequestOperation() browserV3Operation {
	if h.otpRequester == nil || h.otpOperation().run == nil {
		return browserV3Operation{}
	}
	return browserV3Operation{required: "scope_id email device_id", run: h.requestV3OTP}
}

func (h *browserV3Cookies) requestV3OTP(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	if r.Header.Get("Origin") != h.otpOrigin {
		errorJSON(w, http.StatusForbidden, "login code not allowed")
		return
	}
	source, trusted := loginOTPClientSource(h.base.adminIPs, r)
	if !trusted {
		errorJSON(w, http.StatusForbidden, "client source unavailable")
		return
	}
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		if _, err := h.ledger.BrowserCookieScopeStatus(r.Context(), scope); err != nil {
			return err
		}
		start := time.Now()
		expected := application.BrowserV3OTPProof(scope)
		challenge, proof, err := h.otpRequester.RequestWithProofs(r.Context(), fields["email"], source, fields["device_id"], expected, nil)
		if wait := 250*time.Millisecond - time.Since(start); wait > 0 {
			timer := time.NewTimer(wait)
			defer timer.Stop()
			select {
			case <-timer.C:
			case <-r.Context().Done():
				return nil
			}
		}
		if err != nil || len(challenge) != 32 || proof != expected {
			w.Header().Set("Access-Control-Expose-Headers", "Retry-After, X-Request-ID")
			writeOTPFailure(w, err)
			return nil
		}
		runtime.WriteJSON(w, http.StatusAccepted, map[string]string{"challenge_id": base64.RawURLEncoding.EncodeToString(challenge)})
		return nil
	})
}

type browserV3OTPUseCases interface {
	VerifyOTP(context.Context, application.BrowserCookieScope, application.BrowserCookieRequest, application.LoginOTPCrypto,
		[]byte, string, string, string, string) (application.BrowserV3SessionResult, error)
	FenceOTP(context.Context, application.BrowserCookieScope, application.LoginOTPCrypto, [32]byte, string, string) error
	RestartOTP(context.Context, application.BrowserCookieScope, application.LoginOTPCrypto, [32]byte, string, string) (int, error)
}

func (h *browserV3Cookies) otpOperation() browserV3Operation {
	otp, ready := h.sessions.(browserV3OTPUseCases)
	if !ready || h.otpCrypto == nil || h.otpRequester == nil || h.otpOrigin == "" || h.base == nil {
		return browserV3Operation{}
	}
	return browserV3Operation{
		required: "scope_id request_id browser_id generation challenge_id code device_id", optional: "device_name",
		run: func(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
			if r.Header.Get("Origin") != h.otpOrigin {
				errorJSON(w, http.StatusForbidden, "login code not allowed")
				return
			}
			source, trusted := loginOTPClientSource(h.base.adminIPs, r)
			if !trusted {
				errorJSON(w, http.StatusForbidden, "client source unavailable")
				return
			}
			withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
				request, err := browserV3SessionRequest(fields, application.BrowserCookieOTP)
				challenge, valid := parseBrowserV3Key(fields["challenge_id"])
				if err != nil || !valid {
					return application.ErrInvalidInput
				}
				result, err := otp.VerifyOTP(r.Context(), scope, request, h.otpCrypto, challenge[:], fields["code"],
					source, fields["device_id"], fields["device_name"])
				switch {
				case errors.Is(err, application.ErrLoginOTPSourceLimited), errors.Is(err, application.ErrLoginOTPCooldown),
					errors.Is(err, application.ErrLoginOTPWrongCode), errors.Is(err, application.ErrLoginOTPInvalid),
					errors.Is(err, application.ErrLoginOTPBudgetExceeded), errors.Is(err, application.ErrRefreshToken):
					w.Header().Set("Access-Control-Expose-Headers", "Retry-After, X-Request-ID")
					writeOTPFailure(w, err)
					return nil
				case err != nil:
					return err
				}
				return writeBrowserV3Session(w, result)
			})
		},
	}
}

func (h *browserV3Cookies) otpRecoveryOperation(restart bool) browserV3Operation {
	otp, ready := h.sessions.(browserV3OTPUseCases)
	if !ready || h.otpOperation().run == nil {
		return browserV3Operation{}
	}
	return browserV3Operation{
		required: "scope_id challenge_id device_id",
		run: func(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
			if r.Header.Get("Origin") != h.otpOrigin {
				errorJSON(w, http.StatusForbidden, "login code not allowed")
				return
			}
			source, trusted := loginOTPClientSource(h.base.adminIPs, r)
			if !trusted {
				errorJSON(w, http.StatusForbidden, "client source unavailable")
				return
			}
			withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
				challenge, valid := parseBrowserV3Key(fields["challenge_id"])
				if !valid {
					return application.ErrInvalidInput
				}
				var retry int
				var err error
				if restart {
					retry, err = otp.RestartOTP(r.Context(), scope, h.otpCrypto, challenge, source, fields["device_id"])
				} else {
					err = otp.FenceOTP(r.Context(), scope, h.otpCrypto, challenge, source, fields["device_id"])
				}
				if errors.Is(err, application.ErrBrowserCookieScope) || errors.Is(err, application.ErrBrowserV3Inactive) {
					return err
				}
				w.Header().Set("Access-Control-Expose-Headers", "Retry-After, X-Request-ID")
				if restart && errors.Is(err, application.ErrLoginOTPNotExpired) && retry >= 1 && retry <= 660 {
					w.Header().Set("Retry-After", strconv.Itoa(retry))
					runtime.WriteJSON(w, http.StatusConflict, map[string]string{"error": "login code still active", "reason": "challenge_not_expired"})
					return nil
				}
				if err != nil {
					writeOTPFailure(w, err)
					return nil
				}
				w.WriteHeader(http.StatusNoContent)
				return nil
			})
		},
	}
}
