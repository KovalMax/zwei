package httptransport

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

type browserV3PendingRegistration interface {
	RegisterPending(context.Context, application.Credentials) error
}

type browserV3EnrollmentUseCases interface {
	RegisterInvitation(context.Context, application.BrowserCookieScope, application.BrowserCookieRequest, application.Credentials) (application.BrowserV3SessionResult, error)
	CompleteSetup(context.Context, application.BrowserCookieScope, application.BrowserCookieRequest, string, string, string, string) (application.BrowserV3SessionResult, error)
}

type browserV3LogoutUseCases interface {
	Logout(context.Context, application.BrowserCookieScope, application.BrowserV3Logout) error
	ConfirmLogout(context.Context, application.BrowserCookieScope, application.BrowserV3Logout) error
}

type browserV3LogoutSettlementUseCase interface {
	SettleLogout(context.Context, application.BrowserCookieScope, application.BrowserV3LogoutSettlement) (application.BrowserV3LogoutOutcome, error)
}

const browserV3LogoutFields = "scope_id request_id subject browser_id generation cookie_name mode"

func (h *browserV3Cookies) enrollmentLogoutOperation(path string) browserV3Operation {
	enrollment, enrollmentReady := h.sessions.(browserV3EnrollmentUseCases)
	logout, logoutReady := h.sessions.(browserV3LogoutUseCases)
	switch path {
	case browserV3Prefix + "register":
		if h.registration != nil && h.enrollmentOrigin != "" {
			return browserV3Operation{required: "email display_name device_id", optional: "device_name", run: h.pendingRegistration}
		}
	case browserV3Prefix + "register/invitation":
		if enrollmentReady && h.enrollmentOrigin != "" {
			return browserV3Operation{required: "scope_id request_id browser_id generation email password display_name device_id invitation_code",
				optional: "device_name", run: h.enroll(application.BrowserCookieInvitation, enrollment)}
		}
	case browserV3Prefix + "activate/setup":
		if enrollmentReady && h.enrollmentOrigin != "" {
			return browserV3Operation{required: "scope_id request_id browser_id generation token password device_id",
				optional: "device_name", run: h.enroll(application.BrowserCookieSetup, enrollment)}
		}
	case browserV3Prefix + "logout":
		if logoutReady {
			return browserV3Operation{required: browserV3LogoutFields, run: h.accountLogout(logout.Logout)}
		}
	case browserV3Prefix + "logout/retry":
		if logoutReady {
			return browserV3Operation{required: browserV3LogoutFields, run: h.accountLogout(logout.ConfirmLogout)}
		}
	case browserV3Prefix + "logout/settle":
		if settlement, ready := h.sessions.(browserV3LogoutSettlementUseCase); ready {
			return browserV3Operation{required: browserV3LogoutFields, run: settleBrowserV3Logout(settlement)}
		}
	}
	return browserV3Operation{}
}

func (h *browserV3Cookies) pendingRegistration(w http.ResponseWriter, r *http.Request, fields map[string]string, _ browserV3CookieJar) {
	if r.Header.Get("Origin") != h.enrollmentOrigin {
		errorJSON(w, http.StatusForbidden, "enrollment origin not allowed")
		return
	}
	err := h.registration.RegisterPending(r.Context(), application.Credentials{
		Email: fields["email"], DisplayName: fields["display_name"], DeviceID: fields["device_id"], DeviceName: fields["device_name"],
	})
	switch {
	case errors.Is(err, application.ErrPasswordSetupDelivery):
		// Relay and database errors can contain private account details.
		slog.WarnContext(r.Context(), "password setup delivery failed")
	case err != nil && !errors.Is(err, application.ErrEmailAlreadyRegistered):
		browserV3Error(w, err)
		return
	}
	// The answer must not tell whether the account already existed.
	runtime.WriteJSON(w, http.StatusAccepted, map[string]string{"status": "pending"})
}
func (h *browserV3Cookies) enroll(purpose application.BrowserCookiePurpose, service browserV3EnrollmentUseCases) func(http.ResponseWriter, *http.Request, map[string]string, browserV3CookieJar) {
	return func(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
		if r.Header.Get("Origin") != h.enrollmentOrigin {
			errorJSON(w, http.StatusForbidden, "enrollment origin not allowed")
			return
		}
		withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
			request, err := browserV3SessionRequest(fields, purpose)
			if err != nil {
				return err
			}
			var result application.BrowserV3SessionResult
			switch purpose {
			case application.BrowserCookieInvitation:
				result, err = service.RegisterInvitation(r.Context(), scope, request, application.Credentials{
					Email: fields["email"], Password: fields["password"], DisplayName: fields["display_name"],
					DeviceID: fields["device_id"], DeviceName: fields["device_name"], InvitationCode: fields["invitation_code"],
				})
				if errors.Is(err, application.ErrEmailAlreadyRegistered) {
					errorJSON(w, http.StatusConflict, "email already registered")
					return nil
				}
			case application.BrowserCookieSetup:
				result, err = service.CompleteSetup(r.Context(), scope, request, fields["token"], fields["password"], fields["device_id"], fields["device_name"])
			}
			if errors.Is(err, application.ErrPasswordSetupInvalid) || errors.Is(err, application.ErrInvitationInvalid) {
				errorJSON(w, http.StatusBadRequest, "invalid or expired enrollment link")
				return nil
			}
			if err != nil {
				return err
			}
			return writeBrowserV3Session(w, result)
		})
	}
}

func (h *browserV3Cookies) accountLogout(run func(context.Context, application.BrowserCookieScope, application.BrowserV3Logout) error) func(http.ResponseWriter, *http.Request, map[string]string, browserV3CookieJar) {
	return func(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
		withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
			request, err := browserV3SessionRequest(fields, "")
			subject, valid := browserV3UUID(fields["subject"])
			if err != nil || !valid || fields["mode"] != "account_wide" {
				return application.ErrInvalidInput
			}
			proof, err := jar.proof(fields["cookie_name"])
			if err != nil {
				return err
			}
			if err := run(r.Context(), scope, application.BrowserV3Logout{
				RequestID: request.ID, Subject: subject, Browser: request.Browser, Generation: request.Generation, Proof: proof,
			}); err != nil {
				return err
			}
			// Leave the revoked proof in place until the separate, receipt-
			// confirmed retire operation. A lost logout response can be
			// confirmed without minting credentials or revoking again.
			w.WriteHeader(http.StatusNoContent)
			return nil
		})
	}
}

func settleBrowserV3Logout(service browserV3LogoutSettlementUseCase) func(http.ResponseWriter, *http.Request, map[string]string, browserV3CookieJar) {
	return func(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
		withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
			request, err := browserV3SessionRequest(fields, "")
			subject, valid := browserV3UUID(fields["subject"])
			if err != nil || !valid || fields["mode"] != "session_only" {
				return application.ErrInvalidInput
			}
			cmd := application.BrowserV3LogoutSettlement{
				RequestID: request.ID, Subject: subject, Browser: request.Browser, Generation: request.Generation,
				CookieName: fields["cookie_name"],
			}
			if !cmd.Valid() {
				return application.ErrInvalidInput
			}
			if jar.contains(cmd.CookieName) {
				proof, err := jar.proof(cmd.CookieName)
				if err != nil {
					return err
				}
				cmd.Proof = &proof
			}
			outcome, err := service.SettleLogout(r.Context(), scope, cmd)
			if err != nil {
				return err
			}
			runtime.WriteJSON(w, http.StatusOK, struct {
				State              string `json:"state"`
				RetirementRequired bool   `json:"retirement_required"`
			}{State: outcome.State, RetirementRequired: outcome.RetirementRequired})
			return nil
		})
	}
}
