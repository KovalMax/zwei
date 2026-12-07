package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/config"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/password"
	"github.com/KovalMax/zwei/services/auth/internal/infrastructure/token"
	"github.com/KovalMax/zwei/services/auth/internal/persistence/postgres"
	httptransport "github.com/KovalMax/zwei/services/auth/internal/transport/http"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

type testBrowserV3Cutover struct{ calls int }

func (c *testBrowserV3Cutover) CutoverBrowserV3(context.Context) (bool, error) {
	c.calls++
	return c.calls == 1, nil
}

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
func TestBrowserV2CompositionRoutes(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef")
	repo := postgres.NewRepository(nil, nil)
	issuer := token.NewJWTIssuer(secret)
	service := application.NewService(repo, password.NewBcryptHasher(), issuer, time.Minute, time.Hour)
	validator := sharedauth.NewSessionValidator(nil, secret)
	base := httptransport.NewHandler(service, nil, validator, nil, map[string]struct{}{"https://chat.localhost": {}}, "")
	{
		mux := http.NewServeMux()
		base.Register(mux)
		registerBrowserV2(mux, config.Config{AccessLifetime: time.Minute, RefreshLifetime: time.Hour}, base, service, repo, issuer, validator)
		for _, path := range []string{"register", "login", "refresh", "logout", "discovery", "continue"} {
			req := httptest.NewRequest("POST", "https://chat.localhost/api/auth/v2/"+path, strings.NewReader("{}"))
			req.Header.Set("Origin", "https://chat.localhost")
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, req)
			if w.Code == http.StatusNotFound || w.Code >= 500 {
				t.Errorf("enabled %s: %d %s", path, w.Code, w.Body.String())
			}
			if path == "logout" && w.Code != http.StatusUnauthorized {
				t.Errorf("unauthenticated logout: %d", w.Code)
			}
		}
		for _, path := range []string{"register", "login", "refresh", "logout"} {
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, httptest.NewRequest("POST", "/api/auth/"+path, strings.NewReader("{}")))
			if w.Code != http.StatusNotFound {
				t.Errorf("legacy %s: %d", path, w.Code)
			}
		}
	}
}

func TestOTPStagedGateKeepsPasswordRouteAvailable(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef")
	repo := postgres.NewRepository(nil, nil)
	issuer := token.NewJWTIssuer(secret)
	service := application.NewService(repo, password.NewBcryptHasher(), issuer, time.Minute, time.Hour)
	allow, err := httptransport.NewIPAllowlist("127.0.0.1/32", "172.30.0.250/32")
	if err != nil {
		t.Fatal(err)
	}
	base := httptransport.NewHandler(service, nil, nil, allow, map[string]struct{}{"https://chat.localhost": {}}, "")
	mux := http.NewServeMux()
	base.Register(mux)
	config := config.Config{AccessLifetime: time.Minute, RefreshLifetime: time.Hour, OTPVerifierKey: []byte("11111111111111111111111111111111"), OTPBudgetKey: []byte("22222222222222222222222222222222"), OTPChatOrigin: "https://chat.localhost"}
	dispatch, err := registerBrowserV2(mux, config, base, service, repo, issuer, nil)
	if err != nil || dispatch != nil {
		t.Fatalf("disabled OTP composition: %v", err)
	}
	availability := httptest.NewRequest("GET", "https://chat.localhost/api/auth/v2/login/code/availability", nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, availability)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"enabled":false`) {
		t.Fatalf("OTP availability status=%d", w.Code)
	}
	login := httptest.NewRequest("POST", "https://chat.localhost/api/auth/v2/login", strings.NewReader(`{"mode":"independent"}`))
	login.Header.Set("Origin", "https://chat.localhost")
	login.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, login)
	if w.Code != 400 {
		t.Fatalf("password route status=%d", w.Code)
	}
	for _, tc := range []struct {
		path, body string
		want       int
	}{
		{"request", `{"email":"user@example.test","device_id":"device-123"}`, 503},
		{"verify", `{"challenge_id":"bad","code":"12345678","device_id":"device-123","mode":"independent"}`, 503},
		{"fence", `{"challenge_id":"bad","device_id":"device-123"}`, 400},
		{"restart", `{"challenge_id":"bad"}`, 400},
	} {
		r := httptest.NewRequest("POST", "https://chat.localhost/api/auth/v2/login/code/"+tc.path, strings.NewReader(tc.body))
		r.RemoteAddr = "172.30.0.250:5000"
		r.Header.Set("Origin", "https://chat.localhost")
		r.Header.Set("X-Forwarded-For", "127.0.0.1")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatalf("recovery-only %s status=%d", tc.path, w.Code)
		}
	}
}
