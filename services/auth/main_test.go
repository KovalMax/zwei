package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/config"
)

type testBrowserV3Cutover struct{ calls int }

func (c *testBrowserV3Cutover) CutoverBrowserV3(context.Context) (bool, error) {
	c.calls++
	return c.calls == 1, nil
}

type testLoginEmailSender struct{}

func (testLoginEmailSender) SendActivation(context.Context, string, string, string) error { return nil }
func (testLoginEmailSender) SendPasswordSetup(context.Context, string, string, string) error {
	return nil
}
func (testLoginEmailSender) SendInvitation(context.Context, string, string) error { return nil }
func (testLoginEmailSender) SendLoginCode(context.Context, string, string) error  { return nil }

func TestBrowserV3CutoverRequiresExplicitMaintenanceAndReadiness(t *testing.T) {
	repo := &testBrowserV3Cutover{}
	confirm := []string{"--confirm-maintenance", "--confirm-global-signout"}
	for _, input := range []struct {
		ready bool
		args  []string
	}{
		{true, nil}, {true, confirm[:1]}, {true, confirm[1:]}, {false, confirm},
		{true, []string{"--confirm-maintenance", "--confirm-global-signout", "unexpected"}},
	} {
		if err := runBrowserV3Cutover(t.Context(), repo, input.ready, input.args); err == nil || repo.calls != 0 {
			t.Fatal("unconfirmed command reached the cutover repository")
		}
	}
	if err := runBrowserV3Cutover(t.Context(), repo, true, confirm); err != nil || repo.calls != 1 {
		t.Fatalf("confirmed command failed: %v", err)
	}
}

func TestBrowserV2RequestsAreAlwaysRejected(t *testing.T) {
	origins := map[string]struct{}{"https://chat.localhost": {}}
	for _, tc := range []struct {
		name         string
		active       bool
		method, path string
	}{
		{"before cutover password issuance", true, http.MethodPost, "/api/auth/v2/login"},
		{"before cutover refresh", true, http.MethodPost, "/api/auth/v2/refresh"},
		{"after cutover old route", false, http.MethodPost, "/api/auth/v2/login"},
		{"old preflight", true, http.MethodOptions, "/api/auth/v2/login"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			handler := browserV2Rejection(origins, func(context.Context) (bool, error) {
				return tc.active, nil
			})
			req := httptest.NewRequest(tc.method, "https://chat.localhost"+tc.path, strings.NewReader("{}"))
			req.Header.Set("Origin", "https://chat.localhost")
			req.Header.Set("Content-Type", "application/json")
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, req)
			if tc.method == http.MethodOptions {
				if recorder.Code != http.StatusNoContent {
					t.Fatalf("preflight response=%d", recorder.Code)
				}
				return
			}
			if recorder.Code != http.StatusConflict ||
				!strings.Contains(recorder.Body.String(), `"reason":"client_upgrade_required"`) {
				t.Fatalf("response=%d %s", recorder.Code, recorder.Body.String())
			}
		})
	}
}

func TestLoginDispatcherIsComposedWithoutRegisteringLegacyHandlers(t *testing.T) {
	cfg := config.Config{OTPVerifierKey: []byte("verifier"), OTPValidatorsReady: false}
	dispatcher, err := newLoginDispatcher(cfg, testLoginEmailSender{})
	if err != nil || dispatcher != nil {
		t.Fatalf("disabled OTP dispatcher=%v err=%v", dispatcher, err)
	}

	cfg.OTPValidatorsReady = true
	dispatcher, err = newLoginDispatcher(cfg, testLoginEmailSender{})
	if err != nil || dispatcher == nil {
		t.Fatalf("ready OTP dispatcher=%v err=%v", dispatcher, err)
	}
	defer func() {
		if err := dispatcher.Close(t.Context()); err != nil {
			t.Errorf("close dispatcher: %v", err)
		}
	}()
	for request := range 25 {
		reservation, ok := dispatcher.Reserve()
		if !ok {
			t.Fatalf("composed dispatcher refused request %d before the database budget check", request+1)
		}
		defer reservation.Cancel()
	}

	if _, err := newLoginDispatcher(cfg, nil); err == nil {
		t.Fatal("ready OTP accepted a missing login email sender")
	}

	mux := http.NewServeMux()
	mux.Handle("/api/auth/v2/", browserV2Rejection(nil, func(context.Context) (bool, error) {
		return true, nil
	}))
	req := httptest.NewRequest(http.MethodPost, "/api/auth/v2/login", strings.NewReader("{}"))
	recorder := httptest.NewRecorder()
	mux.ServeHTTP(recorder, req)
	if recorder.Code != http.StatusConflict || !strings.Contains(recorder.Body.String(), "client_upgrade_required") {
		t.Fatalf("legacy route response=%d %s", recorder.Code, recorder.Body.String())
	}
}
