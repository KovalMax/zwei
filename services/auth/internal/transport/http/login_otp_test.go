package httptransport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/google/uuid"
)

type otpHTTPFake struct {
	calls         int
	verifyCalls   int
	source, proof string
	err           error
	current       *application.BrowserCredential
}

func (f *otpHTTPFake) Request(_ context.Context, _, source, _, proof string) ([]byte, string, error) {
	f.calls++
	f.source = source
	if f.err != nil {
		return nil, "", f.err
	}
	if proof == "" {
		proof = base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{byte(f.calls)}, 32))
	}
	return bytes.Repeat([]byte{byte(f.calls + 10)}, 32), proof, nil
}
func (f *otpHTTPFake) RequestWithProofs(ctx context.Context, email, source, device, proof string, _ []string) ([]byte, string, error) {
	return f.Request(ctx, email, source, device, proof)
}
func (f *otpHTTPFake) Verify(_ context.Context, _ []byte, proof, _, source, _, _ string, current *application.BrowserCredential) (application.BrowserSessionResult, error) {
	f.verifyCalls++
	f.proof, f.source = proof, source
	f.current = current
	return v2Result(), f.err
}

func TestOTPVerifyRequiresIndependentHead(t *testing.T) {
	fake := &otpHTTPFake{}
	h := otpHTTPHandler(t, fake)
	browser, generation := uuid.New(), uuid.New()
	hash := sha256.Sum256([]byte("selected-proof"))
	h.SetCandidateDiscovery(filteringCandidates{heads: []application.BrowserCandidateHead{{BrowserID: browser, Generation: generation, RefreshHash: hash[:]}}})
	id := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
	proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32))
	makeRequest := func(extra string) *http.Request {
		r := otpHTTPRequest(`{"challenge_id":"` + id + `","code":"12345678","device_id":"device-123"` + extra + `}`)
		r.AddCookie(&http.Cookie{Name: otpChallengeCookiePrefix + id, Value: proof})
		r.AddCookie(&http.Cookie{Name: uniqueRefreshCookieName("selected-proof"), Value: "selected-proof"})
		return r
	}
	w := httptest.NewRecorder()
	h.VerifyLoginOTP(w, makeRequest(""))
	if w.Code != 400 {
		t.Fatal("implicit head intent accepted")
	}
	w = httptest.NewRecorder()
	h.VerifyLoginOTP(w, makeRequest(`,"mode":"independent"`))
	if w.Code != 200 || fake.current != nil {
		t.Fatal("independent mode used ambient refresh")
	}
	w = httptest.NewRecorder()
	h.VerifyLoginOTP(w, makeRequest(`,"mode":"replace","browser_id":"`+browser.String()+`","generation":"`+generation.String()+`"`))
	if w.Code != 400 || fake.verifyCalls != 1 || len(w.Result().Cookies()) != 0 {
		t.Fatalf("replacement reached verifier or mutated cookies status=%d", w.Code)
	}
}

func TestOTPRestartIsNonMutatingAndBounded(t *testing.T) {
	fake := &otpHTTPFake{}
	h := otpHTTPHandler(t, fake)
	mux := http.NewServeMux()
	h.Register(mux)
	id := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
	request := func() *http.Request {
		r := otpHTTPRequest(`{"challenge_id":"` + id + `"}`)
		r.URL.Path = "/api/auth/v2/login/code/restart"
		return r
	}
	fake.err = application.ErrLoginOTPNotExpired
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, request())
	if w.Code != 409 || w.Header().Get("Retry-After") != "45" || w.Header().Get("Cache-Control") != "no-store" || len(w.Result().Cookies()) != 0 {
		t.Fatal("active restart response unsafe")
	}
	fake.err = nil
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, request())
	if w.Code != 204 || w.Body.Len() != 0 || len(w.Result().Cookies()) != 0 {
		t.Fatal("restart must not mutate cookies or return a session")
	}
	fake.err = context.DeadlineExceeded
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, request())
	if w.Code != 503 || len(w.Result().Cookies()) != 0 {
		t.Fatal("timeout incorrectly reported closure")
	}
}

func TestOTPRecoveryOnlyGate(t *testing.T) {
	fake := &otpHTTPFake{}
	h := otpHTTPHandler(t, fake)
	h.SetLoginOTPRecovery(fake, "https://chat.localhost")
	id := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
	proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 32))
	for _, tc := range []struct {
		name, body string
		handler    func(http.ResponseWriter, *http.Request)
		status     int
	}{
		{"request", `{"email":"user@example.test","device_id":"device-123"}`, h.RequestLoginOTP, 503},
		{"verify", `{"challenge_id":"` + id + `","code":"12345678","device_id":"device-123","mode":"independent"}`, h.VerifyLoginOTP, 503},
		{"fence", `{"challenge_id":"` + id + `","device_id":"device-123"}`, h.FenceLoginOTP, 204},
		{"restart", `{"challenge_id":"` + id + `"}`, h.RestartLoginOTP, 204},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := otpHTTPRequest(tc.body)
			r.AddCookie(&http.Cookie{Name: otpChallengeCookiePrefix + id, Value: proof})
			w := httptest.NewRecorder()
			tc.handler(w, r)
			if w.Code != tc.status {
				t.Fatalf("status=%d", w.Code)
			}
		})
	}
	if fake.calls != 0 || fake.proof != proof {
		t.Fatal("recovery-only gate issued a challenge or failed to pass proof")
	}
	r := otpHTTPRequest("")
	r.Method = http.MethodGet
	r.Host = "chat.localhost"
	r.Header.Del("Origin")
	w := httptest.NewRecorder()
	h.LoginOTPAvailability(w, r)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"enabled":false`) {
		t.Fatal("recovery-only mode advertised issuance")
	}
}
func (f *otpHTTPFake) Fence(_ context.Context, _ []byte, proof, source, _ string) error {
	f.proof, f.source = proof, source
	return f.err
}
func (f *otpHTTPFake) Restart(_ context.Context, _ []byte, source string) (int, error) {
	f.source = source
	if errors.Is(f.err, application.ErrLoginOTPNotExpired) {
		return 45, f.err
	}
	return 0, f.err
}

func otpHTTPHandler(t *testing.T, fake *otpHTTPFake) *BrowserV2Handler {
	t.Helper()
	allow, err := NewIPAllowlist("127.0.0.1/32", "172.30.0.250/32")
	if err != nil {
		t.Fatal(err)
	}
	h := NewBrowserV2Handler(NewHandler(nil, nil, nil, allow, map[string]struct{}{"https://chat.localhost": {}, "https://kyc.localhost": {}}, ""), nil, nil, nil, nil)
	h.SetLoginOTP(fake, "https://chat.localhost")
	return h
}

func otpHTTPRequest(body string) *http.Request {
	r := newAllowedAuthRequest("POST", "/api/auth/v2/login/code/request", strings.NewReader(body))
	r.Header.Set("Origin", "https://chat.localhost")
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Forwarded-For", "198.51.100.8")
	r.RemoteAddr = "172.30.0.250:5000"
	return r
}

func TestOTPHTTPSourceHostsAndGenericLimits(t *testing.T) {
	fake := &otpHTTPFake{}
	h := otpHTTPHandler(t, fake)
	for _, tc := range []struct {
		name   string
		mutate func(*http.Request)
		status int
	}{
		{"direct spoof", func(r *http.Request) { r.RemoteAddr = "203.0.113.1:5000" }, 403},
		{"duplicate forwarded", func(r *http.Request) { r.Header.Add("X-Forwarded-For", "203.0.113.5") }, 403},
		{"kyc host", func(r *http.Request) { r.Host = "kyc.localhost" }, 403},
		{"kyc origin", func(r *http.Request) { r.Header.Set("Origin", "https://kyc.localhost") }, 403},
		{"malformed stable cookie", func(r *http.Request) { r.Header.Set("Cookie", otpStableCookie+"=bad") }, 400},
		{"duplicate stable cookie", func(r *http.Request) {
			v := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
			r.Header.Set("Cookie", otpStableCookie+"="+v+"; "+otpStableCookie+"="+v)
		}, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := otpHTTPRequest(`{"email":"user@example.test","device_id":"device-123"}`)
			tc.mutate(r)
			w := httptest.NewRecorder()
			h.RequestLoginOTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("status=%d", w.Code)
			}
		})
	}
	if fake.calls != 0 {
		t.Fatal("rejected request reached application")
	}
	fake.err = application.ErrLoginOTPSourceLimited
	w := httptest.NewRecorder()
	h.RequestLoginOTP(w, otpHTTPRequest(`{"email":"user@example.test","device_id":"device-123"}`))
	if w.Code != 429 || w.Header().Get("Retry-After") != "60" || fake.source != "198.51.100.8" {
		t.Fatalf("rate/source status=%d", w.Code)
	}
	fake.err = &application.LoginOTPRetryAfterError{Seconds: 420}
	w = httptest.NewRecorder()
	h.RequestLoginOTP(w, otpHTTPRequest(`{"email":"user@example.test","device_id":"device-123"}`))
	if w.Code != 429 || w.Header().Get("Retry-After") != "420" || len(w.Result().Cookies()) != 0 {
		t.Fatal("active-challenge delay was not preserved")
	}
	fake.err = &application.LoginOTPRetryAfterError{Seconds: 3599}
	w = httptest.NewRecorder()
	h.RequestLoginOTP(w, otpHTTPRequest(`{"email":"user@example.test","device_id":"device-123"}`))
	if w.Code != 429 || w.Header().Get("Retry-After") != "3599" || len(w.Result().Cookies()) != 0 || strings.Contains(w.Body.String(), "challenge_id") {
		t.Fatal("recipient delay did not preserve the no-challenge response")
	}
	id := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
	proof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32))
	r := otpHTTPRequest(`{"challenge_id":"` + id + `","code":"malformed","device_id":"device-123","mode":"independent"}`)
	r.AddCookie(&http.Cookie{Name: otpChallengeCookiePrefix + id, Value: proof})
	w = httptest.NewRecorder()
	h.VerifyLoginOTP(w, r)
	if w.Code != 429 || w.Header().Get("Retry-After") != "3599" || len(w.Result().Cookies()) != 0 {
		t.Fatal("recipient verification delay was not preserved")
	}
	fake.err = application.ErrLoginOTPUnavailable
	w = httptest.NewRecorder()
	h.RequestLoginOTP(w, otpHTTPRequest(`{"email":"user@example.test","device_id":"device-123"}`))
	if w.Code != 503 || w.Header().Get("Retry-After") != "" || len(w.Result().Cookies()) != 0 || strings.Contains(w.Body.String(), "challenge_id") {
		t.Fatal("delivery saturation was not a generic no-challenge 503")
	}
}

func TestOTPTrustedSourceChainAndRegisteredRoutes(t *testing.T) {
	fake := &otpHTTPFake{}
	h := otpHTTPHandler(t, fake)
	for _, tc := range []struct{ header, want string }{
		{"::ffff:198.51.100.8", "198.51.100.8"},
		{"203.0.113.8, 172.30.0.250", "203.0.113.8"},
		{"not-an-ip", ""},
		{"fe80::1%spoofed-zone", ""},
	} {
		r := otpHTTPRequest(`{}`)
		r.Header.Set("X-Forwarded-For", tc.header)
		got, ok := h.otpSource(r)
		if (tc.want != "") != ok || got != tc.want {
			t.Fatalf("source parse %q got %q", tc.header, got)
		}
	}
	mux := http.NewServeMux()
	h.Register(mux)
	r := otpHTTPRequest(`{"email":"user@example.test","device_id":"device-123"}`)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	if w.Code != http.StatusAccepted {
		t.Fatalf("registered request route status=%d", w.Code)
	}
	availability := func(origin, host string) string {
		r := otpHTTPRequest("")
		r.Method = http.MethodGet
		r.URL.Path = "/api/auth/v2/login/code/availability"
		r.Header.Set("Origin", origin)
		r.Host = host
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("availability status=%d", w.Code)
		}
		return w.Body.String()
	}
	if !strings.Contains(availability("https://chat.localhost", "auth.localhost"), `"enabled":true`) {
		t.Fatal("enabled OTP not advertised")
	}
	sameOrigin := otpHTTPRequest("")
	sameOrigin.Method = http.MethodGet
	sameOrigin.URL.Path = "/api/auth/v2/login/code/availability"
	sameOrigin.Host = "chat.localhost"
	sameOrigin.Header.Del("Origin")
	sameResponse := httptest.NewRecorder()
	mux.ServeHTTP(sameResponse, sameOrigin)
	if sameResponse.Code != 200 || !strings.Contains(sameResponse.Body.String(), `"enabled":true`) {
		t.Fatalf("same-origin availability status=%d", sameResponse.Code)
	}
	kycSame := otpHTTPRequest("")
	kycSame.Method = http.MethodGet
	kycSame.URL.Path = "/api/auth/v2/login/code/availability"
	kycSame.Host = "kyc.localhost"
	kycSame.Header.Del("Origin")
	kycSame.Header.Set("X-Forwarded-For", "127.0.0.1")
	kycResponse := httptest.NewRecorder()
	mux.ServeHTTP(kycResponse, kycSame)
	if kycResponse.Code != 200 || !strings.Contains(kycResponse.Body.String(), `"enabled":false`) {
		t.Fatalf("same-origin KYC availability status=%d", kycResponse.Code)
	}
	unrelated := otpHTTPRequest("")
	unrelated.Method = http.MethodGet
	unrelated.URL.Path = "/api/auth/v2/login/code/availability"
	unrelated.Host = "auth.localhost"
	unrelated.Header.Del("Origin")
	denied := httptest.NewRecorder()
	mux.ServeHTTP(denied, unrelated)
	if denied.Code != 403 {
		t.Fatalf("originless unrelated host accepted: %d", denied.Code)
	}
	if !strings.Contains(availability("https://kyc.localhost", "auth.localhost"), `"enabled":false`) {
		t.Fatal("KYC must be password only")
	}
	h.SetLoginOTP(nil, "")
	if !strings.Contains(availability("https://chat.localhost", "auth.localhost"), `"enabled":false`) {
		t.Fatal("disabled OTP not advertised")
	}
}

func TestOTPHTTPCrossTabCookiesAndLifecycle(t *testing.T) {
	fake := &otpHTTPFake{}
	h := otpHTTPHandler(t, fake)
	type issued struct {
		id      string
		cookies []*http.Cookie
	}
	request := func(cookie *http.Cookie) issued {
		r := otpHTTPRequest(`{"email":"user@example.test","device_id":"device-123"}`)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		h.RequestLoginOTP(w, r)
		if w.Code != 202 {
			t.Fatalf("request status %d", w.Code)
		}
		var body struct {
			ChallengeID string `json:"challenge_id"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return issued{body.ChallengeID, w.Result().Cookies()}
	}
	a, b := request(nil), request(nil) // simultaneous first-tab requests
	if len(a.cookies) != 2 || len(b.cookies) != 2 {
		t.Fatal("expected stable and challenge proofs")
	}
	for _, item := range []issued{a, b} {
		var challengeCookie *http.Cookie
		for _, cookie := range item.cookies {
			if !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteNoneMode || cookie.Path != otpCookiePath {
				t.Fatal("unsafe proof cookie")
			}
			if cookie.Name == otpChallengeCookiePrefix+item.id {
				challengeCookie = cookie
			}
		}
		if challengeCookie == nil {
			t.Fatal("missing challenge cookie")
		}
		r := otpHTTPRequest(`{"challenge_id":"` + item.id + `","code":"12345678","device_id":"device-123","device_name":"tab","mode":"independent"}`)
		// The other tab's stable cookie may have won the response race.
		r.AddCookie(b.cookies[0])
		r.AddCookie(challengeCookie)
		w := httptest.NewRecorder()
		h.VerifyLoginOTP(w, r)
		if w.Code != 200 || fake.proof != challengeCookie.Value || strings.Contains(w.Body.String(), challengeCookie.Value) {
			t.Fatalf("verify status=%d", w.Code)
		}
		for _, cookie := range w.Result().Cookies() {
			if cookie.Name == challengeCookie.Name {
				t.Fatal("verification cleared the recovery proof")
			}
		}
		fence := otpHTTPRequest(`{"challenge_id":"` + item.id + `","device_id":"device-123"}`)
		fence.AddCookie(challengeCookie)
		closed := httptest.NewRecorder()
		h.FenceLoginOTP(closed, fence)
		if closed.Code != 204 || len(closed.Result().Cookies()) != 0 {
			t.Fatal("fence did not preserve retry proof")
		}
	}
	c := request(b.cookies[0])
	if len(c.cookies) != 1 || c.cookies[0].Value != b.cookies[0].Value {
		t.Fatal("existing browser proof was not reused")
	}
}
