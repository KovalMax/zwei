package runtime

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRunHealthcheckUsesReadinessEndpoint(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/health/ready" {
			t.Errorf("path = %q, want /health/ready", r.URL.Path)
		}
		w.WriteHeader(http.StatusOK)
	}))
	server.Listener = listener
	server.Start()
	defer server.Close()

	if err := RunHealthcheck(strings.TrimPrefix(server.URL, "http://127.0.0.1:")); err != nil {
		t.Fatalf("RunHealthcheck() error = %v", err)
	}
}

func TestRunHealthcheckRejectsUnreadyStatus(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	server.Listener = listener
	server.Start()
	defer server.Close()

	if err := RunHealthcheck(strings.TrimPrefix(server.URL, "http://127.0.0.1:")); err == nil {
		t.Fatal("RunHealthcheck() accepted HTTP 503")
	}
}

func TestConfigureHTTPServerSetsBoundedTimeouts(t *testing.T) {
	server := &http.Server{}

	ConfigureHTTPServer(server)

	if server.ReadHeaderTimeout != 5*time.Second {
		t.Fatalf("read header timeout = %s", server.ReadHeaderTimeout)
	}
	if server.ReadTimeout != 15*time.Second {
		t.Fatalf("read timeout = %s", server.ReadTimeout)
	}
	if server.WriteTimeout != 15*time.Second {
		t.Fatalf("write timeout = %s", server.WriteTimeout)
	}
	if server.IdleTimeout != 60*time.Second {
		t.Fatalf("idle timeout = %s", server.IdleTimeout)
	}
	if server.MaxHeaderBytes != 1<<20 {
		t.Fatalf("max header bytes = %d", server.MaxHeaderBytes)
	}
}

func TestConfigureWebSocketServerOnlyBoundsUpgrade(t *testing.T) {
	server := &http.Server{}

	ConfigureWebSocketServer(server)

	if server.ReadHeaderTimeout != 5*time.Second {
		t.Fatalf("read header timeout = %s", server.ReadHeaderTimeout)
	}
	if server.ReadTimeout != 0 || server.WriteTimeout != 0 || server.IdleTimeout != 0 {
		t.Fatalf("streaming server received request/response timeout: %+v", server)
	}
	if server.MaxHeaderBytes != 1<<20 {
		t.Fatalf("max header bytes = %d", server.MaxHeaderBytes)
	}
}

func TestWithCORSAllowsConfiguredOrigin(t *testing.T) {
	nextCalled := false
	handler := WithCORS(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		nextCalled = true
		w.WriteHeader(http.StatusNoContent)
	}), map[string]struct{}{"https://chat.localhost": {}})

	request := httptest.NewRequest(http.MethodGet, "/", nil)
	request.Header.Set("Origin", "https://chat.localhost")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)

	if !nextCalled || response.Code != http.StatusNoContent {
		t.Fatalf("response = %d, next called = %t", response.Code, nextCalled)
	}
	if got := response.Header().Get("Access-Control-Allow-Origin"); got != "https://chat.localhost" {
		t.Fatalf("allowed origin = %q", got)
	}
	if got := response.Header().Get("Access-Control-Allow-Credentials"); got != "true" {
		t.Fatalf("allow credentials = %q", got)
	}
	if got := response.Header().Get("Access-Control-Allow-Methods"); got != "GET, POST, PUT, PATCH, DELETE, OPTIONS" {
		t.Fatalf("allow methods = %q", got)
	}
}

func TestAllowedPreflightCachesPermissionWithoutDispatch(t *testing.T) {
	handler := WithCORS(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("preflight dispatched")
	}), map[string]struct{}{"https://chat.localhost": {}})
	req := httptest.NewRequest(http.MethodOptions, "/", nil)
	req.Header.Set("Origin", "https://chat.localhost")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, req)
	if response.Code != 204 || response.Header().Get("Access-Control-Max-Age") != "600" {
		t.Fatalf("unexpected preflight: %v", response)
	}
}

func TestWithCORSRejectsUnknownPreflightOrigin(t *testing.T) {
	handler := WithCORS(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("next handler was called")
	}), map[string]struct{}{"https://chat.localhost": {}})

	request := httptest.NewRequest(http.MethodOptions, "/", nil)
	request.Header.Set("Origin", "https://untrusted.example")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)

	if response.Code != http.StatusForbidden {
		t.Fatalf("response = %d, want %d", response.Code, http.StatusForbidden)
	}
}

func TestWithCORSExposesRetryAfterAndRequestIDToAllowedOrigins(t *testing.T) {
	handler := WithCORS(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "3599")
		w.WriteHeader(http.StatusTooManyRequests)
	}), map[string]struct{}{"https://chat.localhost": {}})
	for _, tc := range []struct{ origin, exposed string }{{"https://chat.localhost", "Retry-After, X-Request-ID"}, {"https://untrusted.example", ""}, {"", ""}} {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Header.Set("Origin", tc.origin)
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != http.StatusTooManyRequests || res.Header().Get("Retry-After") != "3599" || res.Header().Get("Access-Control-Expose-Headers") != tc.exposed {
			t.Fatalf("origin %q: status=%d expose=%q", tc.origin, res.Code, res.Header().Get("Access-Control-Expose-Headers"))
		}
	}
}
