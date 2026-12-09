package httptransport

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBrowserV2EpochGate(t *testing.T) {
	for _, tc := range []struct {
		name   string
		active bool
		err    error
		status int
	}{
		{"v2 active", true, nil, http.StatusNoContent},
		{"v2 retired", false, nil, http.StatusConflict},
		{"no authoritative epoch", false, errors.New("db unavailable"), http.StatusServiceUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				http.SetCookie(w, &http.Cookie{Name: "issued", Value: "yes"})
				w.WriteHeader(http.StatusNoContent)
			})
			gate := RequireBrowserV2Epoch(next, func(context.Context) (bool, error) {
				return tc.active, tc.err
			})
			for _, path := range []string{"login", "refresh", "register", "activate/setup", "login/code/verify", "discovery", "continue", "logout", "logout/retry"} {
				w := httptest.NewRecorder()
				gate.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/auth/v2/"+path, nil))
				if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("%s: status=%d headers=%v", path, w.Code, w.Header())
				}
				if got := w.Header().Get("Set-Cookie") != ""; got != tc.active {
					t.Fatalf("%s: unexpected cookie state: %v", path, got)
				}
				if w.Code == http.StatusConflict && !strings.Contains(w.Body.String(), `"reason":"client_upgrade_required"`) {
					t.Fatalf("%s: missing upgrade reason: %s", path, w.Body)
				}
			}
		})
	}
}
