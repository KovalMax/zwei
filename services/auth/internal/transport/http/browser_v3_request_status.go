package httptransport

import (
	"context"
	"net/http"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

func (h *browserV3Cookies) browserV3RequestStatus(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		purpose := application.BrowserCookiePurpose(fields["purpose"])
		switch purpose {
		case application.BrowserCookiePassword, application.BrowserCookieInvitation, application.BrowserCookieSetup,
			application.BrowserCookieRotation, application.BrowserCookieOTP:
		default:
			return application.ErrInvalidInput
		}
		request, err := browserV3SessionRequest(fields, purpose)
		if err != nil {
			return err
		}
		reader, ready := h.ledger.(interface {
			BrowserV3RequestStatus(context.Context, application.BrowserCookieScope, application.BrowserCookieRequest) (application.BrowserV3WriteStatus, error)
		})
		if !ready {
			return application.ErrBrowserV3Inactive
		}
		status, err := reader.BrowserV3RequestStatus(r.Context(), scope, request)
		if err != nil {
			return err
		}
		response := struct {
			State      string `json:"state"`
			CookieName string `json:"cookie_name,omitempty"`
		}{State: status.State}
		if status.State == application.BrowserV3WriteCommitted {
			response.State = "committed_unconfirmed"
			if seen, err := jar.proof(status.Proof.Name); err == nil && seen == status.Proof {
				response.State = "committed_present"
				response.CookieName = seen.Name
			}
		}
		runtime.WriteJSON(w, http.StatusOK, response)
		return nil
	})
}
