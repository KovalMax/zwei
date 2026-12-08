package httptransport

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

func loginOTPClientSource(ips *IPAllowlist, r *http.Request) (string, bool) {
	if ips == nil || len(r.Header.Values("X-Forwarded-For")) > 1 ||
		len(r.Header.Values("X-Real-IP")) > 1 || len(strings.Split(r.Header.Get("X-Forwarded-For"), ",")) > 16 {
		return "", false
	}
	ip := ips.forwardedAddress(r).Unmap()
	if !ip.IsValid() || ip.Zone() != "" || ip.IsUnspecified() || ip.IsMulticast() {
		return "", false
	}
	return ip.String(), true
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
