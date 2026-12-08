package httptransport

import (
	"context"
	"net/http"

	"github.com/KovalMax/zwei/services/internal/runtime"
)

// RequireBrowserV2Epoch retires all v2 browser routes when the authoritative
// protocol changes. A failed epoch lookup cannot admit a legacy operation.
func RequireBrowserV2Epoch(next http.Handler, active func(context.Context) (bool, error)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		enabled, err := active(r.Context())
		if err != nil {
			runtime.WriteJSON(w, http.StatusServiceUnavailable, struct {
				Error string `json:"error"`
			}{"browser session unavailable"})
			return
		}
		if !enabled {
			clientUpgradeRequired(w)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func clientUpgradeRequired(w http.ResponseWriter) {
	runtime.WriteJSON(w, http.StatusConflict, struct {
		Error  string `json:"error"`
		Reason string `json:"reason"`
	}{"client upgrade required", "client_upgrade_required"})
}
