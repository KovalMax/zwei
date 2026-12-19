package httptransport

import (
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

type browserV3SessionUseCases interface {
	Login(context.Context, application.BrowserCookieScope, application.BrowserCookieRequest, application.Credentials, string) (application.BrowserV3SessionResult, error)
	Rotate(context.Context, application.BrowserCookieScope, application.BrowserCookieRequest) (application.BrowserV3SessionResult, error)
}

func (h *browserV3Cookies) sessionOperation(path string) browserV3Operation {
	if h.sessions == nil {
		return browserV3Operation{}
	}
	switch path {
	case browserV3Prefix + "login":
		return browserV3Operation{required: "scope_id request_id browser_id generation email password device_id", optional: "device_name", run: h.passwordLogin}
	case browserV3Prefix + "refresh":
		return browserV3Operation{required: "scope_id request_id browser_id generation cookie_name", run: h.rotateSession}
	case browserV3Prefix + "login/code/verify":
		return h.otpOperation()
	case browserV3Prefix + "login/code/request":
		return h.otpRequestOperation()
	case browserV3Prefix + "login/code/availability":
		return browserV3Operation{run: func(w http.ResponseWriter, r *http.Request, _ map[string]string, _ browserV3CookieJar) {
			runtime.WriteJSON(w, http.StatusOK, map[string]bool{"enabled": r.Header.Get("Origin") == h.otpOrigin && h.otpRequestOperation().run != nil})
		}}
	case browserV3Prefix + "login/code/fence":
		return h.otpRecoveryOperation(false)
	case browserV3Prefix + "login/code/restart":
		return h.otpRecoveryOperation(true)
	default:
		return h.enrollmentLogoutOperation(path)
	}
}

func browserV3SessionRequest(fields map[string]string, purpose application.BrowserCookiePurpose) (application.BrowserCookieRequest, error) {
	request, a := browserV3UUID(fields["request_id"])
	browser, b := browserV3UUID(fields["browser_id"])
	generation, c := browserV3UUID(fields["generation"])
	if !a || !b || !c {
		return application.BrowserCookieRequest{}, application.ErrInvalidInput
	}
	return application.BrowserCookieRequest{ID: request, Browser: browser, Generation: generation, Purpose: purpose}, nil
}

func (h *browserV3Cookies) passwordLogin(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		request, err := browserV3SessionRequest(fields, application.BrowserCookiePassword)
		if err != nil {
			return err
		}
		if h.base == nil {
			return application.ErrBrowserV3Inactive
		}
		source, trusted := loginOTPClientSource(h.base.adminIPs, r)
		if !trusted {
			errorJSON(w, http.StatusForbidden, "client source unavailable")
			return nil
		}
		result, err := h.sessions.Login(r.Context(), scope, request, application.Credentials{
			Email: fields["email"], Password: fields["password"], DeviceID: fields["device_id"], DeviceName: fields["device_name"],
		}, source)
		if err != nil {
			// Account eligibility remains a typed application outcome, but
			// password login must not reveal whether the account exists.
			if errors.Is(err, application.ErrAccountInactive) {
				return application.ErrCredentials
			}
			return err
		}
		return writeBrowserV3Session(w, result)
	})
}

func (h *browserV3Cookies) rotateSession(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		request, err := browserV3SessionRequest(fields, application.BrowserCookieRotation)
		if err != nil {
			return err
		}
		proof, err := jar.proof(fields["cookie_name"])
		if err != nil {
			return err
		}
		request.PriorProofHash = proof.Hash
		result, err := h.sessions.Rotate(r.Context(), scope, request)
		if err != nil {
			return err
		}
		// Deleting the prior cookie here could drop the receipt/observation
		// needed to refund its debit. Use the independent retire workflow.
		return writeBrowserV3Session(w, result)
	})
}

func writeBrowserV3Session(w http.ResponseWriter, result application.BrowserV3SessionResult) error {
	// The cookie's absolute expiration comes from the same clock reading as
	// the persisted proof. HTTP dates have second precision.
	expiry := result.RefreshExpiresAt.UTC().Truncate(time.Second)
	refresh := result.Tokens.RefreshToken
	if _, ok := parseBrowserV3Key(refresh); !ok || !expiry.After(time.Now()) ||
		result.CookieName != application.BrowserV3RefreshProof(sha256.Sum256([]byte(refresh))).Name {
		return application.ErrBrowserV3Inactive
	}
	http.SetCookie(w, &http.Cookie{
		Name: result.CookieName, Value: refresh, Expires: expiry,
		Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteNoneMode,
	})
	runtime.WriteJSON(w, http.StatusOK, struct {
		BrowserID   string `json:"browser_id"`
		Generation  string `json:"generation"`
		CookieName  string `json:"cookie_name"`
		AccessToken string `json:"access_token"`
		TokenType   string `json:"token_type"`
		ExpiresIn   int64  `json:"expires_in"`
	}{result.BrowserID.String(), result.Generation.String(), result.CookieName, result.Tokens.AccessToken,
		result.Tokens.TokenType, result.Tokens.ExpiresIn})
	return nil
}
