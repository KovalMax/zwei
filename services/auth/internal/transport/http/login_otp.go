package httptransport

import (
	"context"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

type browserOTP interface {
	RequestWithProofs(context.Context, string, string, string, string, []string) ([]byte, string, error)
	Verify(context.Context, []byte, string, string, string, string, string, *application.BrowserCredential) (application.BrowserSessionResult, error)
	Fence(context.Context, []byte, string, string, string) error
	Restart(context.Context, []byte, string) (int, error)
}

const otpStableCookie = "zwei_otp_proof"
const otpChallengeCookiePrefix = "zwei_otp_ch_"
const otpCookiePath = "/api/auth/v2/login/code"

func otpSecret(value string) bool {
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(value)
	return err == nil && len(decoded) == 32 && base64.RawURLEncoding.EncodeToString(decoded) == value
}

func readOTPCookies(r *http.Request) (map[string]string, int, error) {
	values := make(map[string]string)
	count := 0
	for _, header := range r.Header.Values("Cookie") {
		cookies, err := http.ParseCookie(header)
		if err != nil {
			return nil, 0, application.ErrInvalidInput
		}
		for _, cookie := range cookies {
			challengeCookie := strings.HasPrefix(cookie.Name, otpChallengeCookiePrefix)
			if cookie.Name != otpStableCookie && !challengeCookie {
				continue
			}
			if _, exists := values[cookie.Name]; exists || !otpSecret(cookie.Value) || (challengeCookie && !otpSecret(strings.TrimPrefix(cookie.Name, otpChallengeCookiePrefix))) {
				return nil, 0, application.ErrInvalidInput
			}
			if challengeCookie {
				count++
			}
			if count > 64 {
				return nil, 0, application.ErrLoginOTPUnavailable
			}
			values[cookie.Name] = cookie.Value
		}
	}
	return values, count, nil
}

func otpCookie(r *http.Request, name string) (string, bool, error) {
	values, _, err := readOTPCookies(r)
	if err != nil {
		return "", false, err
	}
	value, found := values[name]
	return value, found, nil
}

func writeOTPCookie(w http.ResponseWriter, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: otpCookiePath, Secure: true, HttpOnly: true, SameSite: http.SameSiteNoneMode, MaxAge: maxAge})
}

func (h *BrowserV2Handler) otpRequestAllowed(w http.ResponseWriter, r *http.Request, requireEnabled bool) bool {
	if h.otp == nil || h.otpOrigin == "" {
		errorJSON(w, http.StatusServiceUnavailable, "login code unavailable")
		return false
	}
	host := r.Host
	if strings.Contains(host, ":") {
		var err error
		host, _, err = net.SplitHostPort(host)
		if err != nil {
			errorJSON(w, 403, "auth host not allowed")
			return false
		}
	}
	if strings.EqualFold(host, "kyc.localhost") || strings.EqualFold(host, "kyc.chat.false.tel") || len(r.Header.Values("Origin")) != 1 || r.Header.Get("Origin") != h.otpOrigin {
		errorJSON(w, http.StatusForbidden, "login code not allowed")
		return false
	}
	if requireEnabled && !h.otpEnabled {
		errorJSON(w, http.StatusServiceUnavailable, "login code unavailable")
		return false
	}
	return true
}

// Availability contains no account information and lets clients retain a
// password-only fallback when OTP is unconfigured or on the KYC surface.
func (h *BrowserV2Handler) LoginOTPAvailability(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !h.base.authHostAllowed(w, r) {
		return
	}
	origin := r.Header.Get("Origin")
	if len(r.Header.Values("Origin")) == 0 {
		// Browsers can omit Origin on same-origin GETs. Infer only an exact
		// configured HTTPS authority; this endpoint discloses no account data.
		for allowed := range h.base.allowedOrigins {
			parsed, err := url.Parse(allowed)
			if err == nil && parsed.Scheme == "https" && strings.EqualFold(parsed.Host, r.Host) {
				origin = allowed
				break
			}
		}
		if origin == "" {
			errorJSON(w, http.StatusForbidden, "origin not allowed")
			return
		}
	} else if !h.base.refreshOriginAllowed(w, r) {
		return
	}
	host := r.Host
	if strings.Contains(host, ":") {
		var err error
		host, _, err = net.SplitHostPort(host)
		if err != nil {
			errorJSON(w, 403, "auth host not allowed")
			return
		}
	}
	enabled := h.otp != nil && h.otpEnabled && h.otpOrigin != "" && origin == h.otpOrigin && !strings.EqualFold(host, "kyc.localhost") && !strings.EqualFold(host, "kyc.chat.false.tel")
	runtime.WriteJSON(w, http.StatusOK, struct {
		Enabled bool `json:"enabled"`
	}{enabled})
}

func (h *BrowserV2Handler) otpSource(r *http.Request) (string, bool) {
	return loginOTPClientSource(h.base.adminIPs, r)
}

func loginOTPClientSource(ips *IPAllowlist, r *http.Request) (string, bool) {
	if ips == nil || len(r.Header.Values("X-Forwarded-For")) > 1 || len(r.Header.Values("X-Real-IP")) > 1 || len(strings.Split(r.Header.Get("X-Forwarded-For"), ",")) > 16 {
		return "", false
	}
	ip := ips.forwardedAddress(r).Unmap()
	if !ip.IsValid() || ip.Zone() != "" || ip.IsUnspecified() || ip.IsMulticast() {
		return "", false
	}
	return ip.String(), true
}

func (h *BrowserV2Handler) otpFail(w http.ResponseWriter, err error) {
	writeOTPFailure(w, err)
}

func writeOTPFailure(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, application.ErrLoginOTPSourceLimited), errors.Is(err, application.ErrLoginOTPCooldown):
		retry := 60
		var delay *application.LoginOTPRetryAfterError
		if errors.As(err, &delay) && delay.Seconds > 0 && delay.Seconds <= 3600 {
			retry = delay.Seconds
		}
		w.Header().Set("Retry-After", strconv.Itoa(retry))
		errorJSON(w, http.StatusTooManyRequests, "login code temporarily limited")
	case errors.Is(err, application.ErrLoginOTPWrongCode):
		runtime.WriteJSON(w, http.StatusUnprocessableEntity, struct {
			Error  string `json:"error"`
			Reason string `json:"reason"`
		}{"invalid login code", "wrong_code"})
	case errors.Is(err, application.ErrLoginOTPInvalid), errors.Is(err, application.ErrLoginOTPBudgetExceeded), errors.Is(err, application.ErrRefreshToken):
		errorJSON(w, http.StatusUnauthorized, "invalid login code")
	case errors.Is(err, application.ErrInvalidInput):
		errorJSON(w, http.StatusBadRequest, "invalid request")
	default:
		errorJSON(w, http.StatusServiceUnavailable, "login code unavailable")
	}
}

func (h *BrowserV2Handler) RequestLoginOTP(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	var req struct {
		Email    string `json:"email"`
		DeviceID string `json:"device_id"`
	}
	if !h.otpRequestAllowed(w, r, true) || !h.request(w, r, &req) {
		return
	}
	source, ok := h.otpSource(r)
	if !ok {
		errorJSON(w, http.StatusForbidden, "client source unavailable")
		return
	}
	values, count, err := readOTPCookies(r)
	if err != nil {
		h.otpFail(w, err)
		return
	}
	if count >= 64 {
		h.otpFail(w, application.ErrLoginOTPUnavailable)
		return
	}
	proof, exists := values[otpStableCookie]
	otherProofs := make([]string, 0, count)
	for name, candidate := range values {
		if strings.HasPrefix(name, otpChallengeCookiePrefix) {
			otherProofs = append(otherProofs, candidate)
		}
	}
	challenge, proof, err := h.otp.RequestWithProofs(r.Context(), req.Email, source, req.DeviceID, proof, otherProofs)
	// Equalize common fast account paths, without retaining work after client cancellation.
	if wait := 250*time.Millisecond - time.Since(started); wait > 0 {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-r.Context().Done():
			return
		}
	}
	if err != nil {
		h.otpFail(w, err)
		return
	}
	if len(challenge) != 32 || !otpSecret(proof) {
		h.otpFail(w, application.ErrLoginOTPUnavailable)
		return
	}
	id := base64.RawURLEncoding.EncodeToString(challenge)
	if !exists {
		writeOTPCookie(w, otpStableCookie, proof, 3600)
	}
	// Per-challenge copies preserve simultaneous first-request responses even
	// when their initial stable-cookie writes race across tabs.
	writeOTPCookie(w, otpChallengeCookiePrefix+id, proof, 3600)
	runtime.WriteJSON(w, http.StatusAccepted, struct {
		ChallengeID string `json:"challenge_id"`
	}{id})
}

func (h *BrowserV2Handler) VerifyLoginOTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ChallengeID string `json:"challenge_id"`
		Code        string `json:"code"`
		DeviceID    string `json:"device_id"`
		DeviceName  string `json:"device_name"`
		Mode        string `json:"mode"`
		BrowserID   string `json:"browser_id"`
		Generation  string `json:"generation"`
	}
	if !h.otpRequestAllowed(w, r, true) || !h.request(w, r, &req) {
		return
	}
	source, ok := h.otpSource(r)
	if !ok {
		errorJSON(w, 403, "client source unavailable")
		return
	}
	if !otpSecret(req.ChallengeID) {
		h.otpFail(w, application.ErrInvalidInput)
		return
	}
	challenge, _ := base64.RawURLEncoding.DecodeString(req.ChallengeID)
	if _, _, err := otpCookie(r, otpStableCookie); err != nil {
		h.otpFail(w, err)
		return
	}
	proof, found, err := otpCookie(r, otpChallengeCookiePrefix+req.ChallengeID)
	if err != nil {
		h.otpFail(w, err)
		return
	}
	if !found {
		proof = ""
	}
	if req.Mode != "independent" || req.BrowserID != "" || req.Generation != "" {
		h.otpFail(w, application.ErrInvalidInput)
		return
	}
	cleanup, ok := h.prepareIndependentCookies(w, r)
	if !ok {
		return
	}
	result, err := h.otp.Verify(r.Context(), challenge, proof, req.Code, source, req.DeviceID, req.DeviceName, nil)
	if err != nil {
		h.otpFail(w, err)
		return
	}
	// Do not clear the challenge proof here: a client can lose this response
	// after the browser applied Set-Cookie and must still be able to fence it.
	clearUnusedObservedCookies(w, cleanup)
	h.write(w, result, nil)
}

func (h *BrowserV2Handler) FenceLoginOTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ChallengeID string `json:"challenge_id"`
		DeviceID    string `json:"device_id"`
	}
	if !h.otpRequestAllowed(w, r, false) || !h.request(w, r, &req) {
		return
	}
	source, ok := h.otpSource(r)
	if !ok {
		errorJSON(w, 403, "client source unavailable")
		return
	}
	if !otpSecret(req.ChallengeID) {
		h.otpFail(w, application.ErrInvalidInput)
		return
	}
	if _, _, err := otpCookie(r, otpStableCookie); err != nil {
		h.otpFail(w, err)
		return
	}
	proof, found, err := otpCookie(r, otpChallengeCookiePrefix+req.ChallengeID)
	if err != nil {
		h.otpFail(w, err)
		return
	}
	if !found {
		h.otpFail(w, application.ErrLoginOTPInvalid)
		return
	}
	challenge, _ := base64.RawURLEncoding.DecodeString(req.ChallengeID)
	if err = h.otp.Fence(r.Context(), challenge, proof, source, req.DeviceID); err != nil {
		h.otpFail(w, err)
		return
	}
	// Retain the proof so a lost fence response can be retried idempotently.
	w.WriteHeader(http.StatusNoContent)
}

// Restart performs an expiry barrier only. It never authenticates, revokes a
// session, adopts a head, or clears a cookie.
func (h *BrowserV2Handler) RestartLoginOTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var req struct {
		ChallengeID string `json:"challenge_id"`
	}
	if !h.otpRequestAllowed(w, r, false) || !h.request(w, r, &req) {
		return
	}
	source, ok := h.otpSource(r)
	if !ok {
		errorJSON(w, 403, "client source unavailable")
		return
	}
	if !otpSecret(req.ChallengeID) {
		h.otpFail(w, application.ErrInvalidInput)
		return
	}
	challenge, _ := base64.RawURLEncoding.DecodeString(req.ChallengeID)
	retry, err := h.otp.Restart(r.Context(), challenge, source)
	if errors.Is(err, application.ErrLoginOTPNotExpired) {
		if retry < 1 || retry > 660 {
			h.otpFail(w, application.ErrLoginOTPUnavailable)
			return
		}
		w.Header().Set("Retry-After", strconv.Itoa(retry))
		errorJSON(w, http.StatusConflict, "login code still active")
		return
	}
	if err != nil {
		h.otpFail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
