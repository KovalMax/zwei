package httptransport

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestClientDiagnosticsIntake(t *testing.T) {
	const origin = "https://chat.localhost"
	const body = `{"version":1,"attempt":"bcd1af39-768e-4efb-864d-60fc42469423","flow":"unknown","outcome":"link_missing","mode":"standalone","browser":"webkit","elapsed_ms":12,"http_status":0}`
	h := &Handler{allowedOrigins: map[string]struct{}{origin: {}}}
	mux := http.NewServeMux()
	h.Register(mux)
	for _, tt := range []struct {
		name, origin, body string
		status             int
	}{
		{"accepted", origin, body, 204},
		{"cross origin", "https://another.localhost", body, 403},
		{"unexpected field", origin, strings.Replace(body, `"version":1`, `"version":1,"token":"private"`, 1), 400},
		{"unrecognized outcome", origin, strings.Replace(body, "link_missing", "raw exception message", 1), 400},
		{"unrecognized build", origin, strings.Replace(body, `"version":1`, `"version":1,"build":"/private/path"`, 1), 400},
		{"unrecognized request reference", origin, strings.Replace(body, `"version":1`, `"version":1,"request_id":"private"`, 1), 400},
		{"oversize", origin, body + strings.Repeat(" ", 1024), 400},
		{"trailing data", origin, body + `{}`, 400},
	} {
		t.Run(tt.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, origin+"/api/auth/client-diagnostics", strings.NewReader(tt.body))
			request.Header.Set("Origin", tt.origin)
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, request)
			if response.Code != tt.status || response.Body.Len() != 0 {
				t.Fatalf("got status %d and %d response bytes; want %d and no body", response.Code, response.Body.Len(), tt.status)
			}
		})
	}
}

func TestClientDiagnosticsBudgetResets(t *testing.T) {
	var budget clientDiagnosticsBudget
	now := time.Now()
	for range 120 {
		if !budget.allow(now) {
			t.Fatal("budget rejected an event before reaching its limit")
		}
	}
	if budget.allow(now) || !budget.allow(now.Add(time.Minute)) {
		t.Fatal("budget did not enforce or reset the per-minute limit")
	}
}
