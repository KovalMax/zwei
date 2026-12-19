package httptransport

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

func TestBrowserV3ScopeDelayedResponsesAndExpiry(t *testing.T) {
	first := uuid.MustParse("b0b48395-ca89-453d-9f4f-2cbc7e7b5118")
	second := uuid.MustParse("23895983-6b59-4564-9b82-d6f75fdf8093")
	id := func(bootstrap uuid.UUID) string {
		return application.BrowserCookieBootstrapSelector(bootstrap).String()
	}
	for _, order := range [][2]uuid.UUID{{first, second}, {second, first}} {
		t.Run(order[0].String(), func(t *testing.T) {
			ledger := &testNamedScopeLedger{confirmed: map[uuid.UUID]bool{}}
			h := newTestBrowserV3Handler(ledger, nil)
			start := func(bootstrap uuid.UUID, status int, headers ...string) *httptest.ResponseRecorder {
				t.Helper()
				return browserV3TestHTTP(t, h, "cookies/bootstrap", fmt.Sprintf(`{"bootstrap_id":%q}`, bootstrap), status, headers...)
			}
			selectScope := func(bootstrap uuid.UUID, route string, status int, headers ...string) *httptest.ResponseRecorder {
				t.Helper()
				return browserV3TestHTTP(t, h, "cookies/"+route, fmt.Sprintf(`{"scope_id":%q}`, id(bootstrap)), status, headers...)
			}
			a, b := start(order[0], 200), start(order[1], 200)
			late := cookieEcho(t, b, 0)
			winner := selectScope(order[0], "confirm", 204, cookieEcho(t, a, 0))
			durable := cookieEcho(t, winner, 0)
			// A browser may apply B's original response after A confirmed.
			selectScope(order[0], "status", 200, late, durable)
			selectScope(order[1], "status", 409, late, durable)
			selectScope(order[1], "confirm", 409, late, durable)
			// If the confirmed scope cookie disappears but its proofs are
			// still present, a late provisional scope is not a replacement.
			selectScope(order[1], "confirm", 409, late, browserV3ProofPrefix+strings.Repeat("a", 32)+"=existing")
			if r := start(order[0], 200, durable, late); len(r.Result().Cookies()) != 0 {
				t.Fatal("confirmed bootstrap retry overwrote or extended the selected cookie")
			}
			if r := start(order[0], 409); len(r.Result().Cookies()) != 0 {
				t.Fatal("confirmed scope must not issue from a bootstrap ID alone")
			}
			// If both provisional responses arrive before confirmation,
			// conflicting candidates are not arbitrarily selected.
			selectScope(order[1], "confirm", 409, late, cookieEcho(t, a, 0))
			if len(ledger.confirmed) != 1 {
				t.Fatal("late scope became active")
			}
			// A second confirmation may have been dispatched from a jar
			// snapshot before the kept confirmation's response was applied.
			delayedConfirmation := selectScope(order[1], "confirm", 204, late)
			otherConfirmed := cookieEcho(t, delayedConfirmation, 0)
			selectScope(order[0], "status", 409, durable, otherConfirmed)
			selectScope(order[1], "status", 409, durable, otherConfirmed)
			ledger.issued = application.BrowserCookieBootstrapSelector(order[0])
			recover := func(keep, discard uuid.UUID, status int) *httptest.ResponseRecorder {
				t.Helper()
				return browserV3TestHTTP(t, h, "cookies/scope/conflict", fmt.Sprintf(`{"scope_id":%q,"discard_scope_id":%q}`,
					id(keep), id(discard)), status, durable, otherConfirmed)
			}
			recover(order[1], order[0], 409)
			out := recover(order[0], order[1], 204)
			for _, cookie := range out.Result().Cookies() {
				if cookie.MaxAge != -1 || !strings.HasSuffix(cookie.Name, id(order[1])) {
					t.Fatal("conflict recovery touched an unselected or kept cookie")
				}
			}
			recover(order[0], order[1], 204) // another delayed stale response
			selectScope(order[0], "status", 200, durable)
		})
	}
	t.Run("expired provisional recovers exact name", func(t *testing.T) {
		ledger := &testNamedScopeLedger{confirmed: map[uuid.UUID]bool{}}
		h := newTestBrowserV3Handler(ledger, nil)
		a := browserV3TestHTTP(t, h, "cookies/bootstrap", fmt.Sprintf(`{"bootstrap_id":%q}`, first), 200)
		old := cookieEcho(t, a, 0)
		if got := a.Result().Cookies()[0].Expires; !got.Equal(ledger.deadline.Truncate(time.Second)) {
			t.Fatal("provisional expiry differs from the ledger's confirmation deadline")
		}
		ledger.expired = true
		r := browserV3TestHTTP(t, h, "cookies/bootstrap", fmt.Sprintf(`{"bootstrap_id":%q}`, first), 409, old)
		got := r.Result().Cookies()
		if len(got) != 1 || got[0].Name != browserV3ProvisionalPrefix+id(first) || got[0].MaxAge != -1 {
			t.Fatal("expiry recovery must clear exactly the expired provisional cookie")
		}
		ledger.expired = false
		b := browserV3TestHTTP(t, h, "cookies/bootstrap", fmt.Sprintf(`{"bootstrap_id":%q}`, second), 200)
		browserV3TestHTTP(t, h, "cookies/confirm", fmt.Sprintf(`{"scope_id":%q}`, id(second)), 204, cookieEcho(t, b, 0))
	})
}

func TestBrowserV3SessionRoutesIssueOnlyCommittedCookies(t *testing.T) {
	bootstrap := uuid.MustParse("b0b48395-ca89-453d-9f4f-2cbc7e7b5118")
	ledger := &testNamedScopeLedger{confirmed: map[uuid.UUID]bool{}}
	sessions := &testV3SessionUseCases{}
	h := newTestBrowserV3Handler(ledger, sessions)
	scope := application.BrowserCookieBootstrapSelector(bootstrap)
	start := browserV3TestHTTP(t, h, "cookies/bootstrap", fmt.Sprintf(`{"bootstrap_id":%q}`, bootstrap), 200)
	confirmed := browserV3TestHTTP(t, h, "cookies/confirm", fmt.Sprintf(`{"scope_id":%q}`, scope), 204, cookieEcho(t, start, 0))
	scopeCookie := cookieEcho(t, confirmed, 0)
	request, browser, generation := uuid.New(), uuid.New(), uuid.New()
	base := fmt.Sprintf(`{"scope_id":%q,"request_id":%q,"browser_id":%q,"generation":%q`, scope, request, browser, generation)
	email := strings.Repeat("a", 55) + "@" + strings.Repeat("b", 40) + "." + strings.Repeat("c", 40) + ".test"
	login := base + fmt.Sprintf(`,"email":%q,"password":"irrelevant-password","device_id":"test-device"}`, email)
	overlong := strings.Replace(login, email, strings.Repeat("x", 181), 1)
	browserV3TestHTTP(t, h, "login", overlong, 400, scopeCookie)
	r := browserV3TestHTTP(t, h, "login", login, 401, cookieEcho(t, start, 0))
	if len(r.Result().Cookies()) != 0 || sessions.calls != 0 {
		t.Fatal("an unconfirmed cookie reached the session writer")
	}
	sessions.err = application.ErrBrowserCookieReservation
	r = browserV3TestHTTP(t, h, "login", login, 409, scopeCookie)
	if len(r.Result().Cookies()) != 0 {
		t.Fatal("a rejected commit emitted a cookie")
	}
	sessions.err = application.ErrPasswordLoginLimited
	r = browserV3TestHTTP(t, h, "login", login, 429, scopeCookie)
	if r.Header().Get("Retry-After") != "60" || len(r.Result().Cookies()) != 0 {
		t.Fatal("a limited password attempt must expose a retry interval without issuing a cookie")
	}
	sessions.err = nil
	r = browserV3TestHTTP(t, h, "login", login, 200, scopeCookie)
	prior := cookieEcho(t, r, 0)
	priorCookie := r.Result().Cookies()[0]
	if len(r.Result().Cookies()) != 1 || priorCookie.Name != sessions.result.CookieName ||
		priorCookie.Domain != "" || !priorCookie.Secure || !priorCookie.HttpOnly || priorCookie.Path != "/" ||
		!priorCookie.Expires.Equal(sessions.result.RefreshExpiresAt.Truncate(time.Second)) ||
		strings.Contains(r.Body.String(), priorCookie.Value) ||
		sessions.request.ID != request || sessions.request.Browser != browser || sessions.request.Generation != generation ||
		sessions.request.Purpose != application.BrowserCookiePassword || sessions.email != email {
		t.Fatal("successful login must emit only its committed cookie and non-refresh JSON")
	}
	refresh := base + fmt.Sprintf(`,"cookie_name":%q}`, priorCookie.Name)
	browserV3TestHTTP(t, h, "refresh", refresh, 409, scopeCookie)
	r = browserV3TestHTTP(t, h, "refresh", refresh, 200, scopeCookie, prior)
	if len(r.Result().Cookies()) != 1 || r.Result().Cookies()[0].Name == priorCookie.Name ||
		sessions.request.PriorProofHash != sha256.Sum256([]byte(priorCookie.Value)) ||
		sessions.request.Purpose != application.BrowserCookieRotation {
		t.Fatal("rotation must bind the exact presented proof and never clear it early")
	}
	if r := browserV3TestHTTP(t, h, "cookies/status", fmt.Sprintf(`{"scope_id":%q}`, scope), 200, scopeCookie); len(r.Result().Cookies()) != 0 {
		t.Fatal("status must not reissue an auth cookie")
	}
	r = browserV3TestHTTP(t, h, "readiness", `{}`, 200)
	if r.Body.String() != "{\"ready\":false}\n" || len(r.Result().Cookies()) != 0 {
		t.Fatal("a staged composition must never report rollout readiness")
	}
	status := base + `,"purpose":"password"}`
	ledger.writeStatus = application.BrowserV3WriteStatus{
		State: application.BrowserV3WriteCommitted, Proof: application.BrowserV3RefreshProof(sha256.Sum256([]byte(priorCookie.Value))),
	}
	r = browserV3TestHTTP(t, h, "cookies/request/status", status, 200, scopeCookie)
	if r.Body.String() != "{\"state\":\"committed_unconfirmed\"}\n" || len(r.Result().Cookies()) != 0 {
		t.Fatal("status without the committed proof must not disclose its selector or replay the response")
	}
	r = browserV3TestHTTP(t, h, "cookies/request/status", status, 200, scopeCookie, prior)
	if r.Body.String() != fmt.Sprintf("{\"state\":\"committed_present\",\"cookie_name\":%q}\n", priorCookie.Name) || len(r.Result().Cookies()) != 0 {
		t.Fatal("exact proof echo does not return the nonsecret selector")
	}
}

func TestBrowserV3PasswordLoginDoesNotRevealAccountStatus(t *testing.T) {
	bootstrap := uuid.MustParse("b0b48395-ca89-453d-9f4f-2cbc7e7b5118")
	ledger := &testNamedScopeLedger{confirmed: map[uuid.UUID]bool{}}
	sessions := &testV3SessionUseCases{}
	h := newTestBrowserV3Handler(ledger, sessions)
	scope := application.BrowserCookieBootstrapSelector(bootstrap)
	start := browserV3TestHTTP(t, h, "cookies/bootstrap", fmt.Sprintf(`{"bootstrap_id":%q}`, bootstrap), 200)
	confirmed := browserV3TestHTTP(t, h, "cookies/confirm", fmt.Sprintf(`{"scope_id":%q}`, scope), 204, cookieEcho(t, start, 0))
	scopeCookie := cookieEcho(t, confirmed, 0)
	request, browser, generation := uuid.New(), uuid.New(), uuid.New()
	body := fmt.Sprintf(`{"scope_id":%q,"request_id":%q,"browser_id":%q,"generation":%q,"email":"person@example.test","password":"irrelevant-password","device_id":"test-device"}`,
		scope, request, browser, generation)

	var expected string
	for _, attempt := range []struct {
		name string
		err  error
	}{
		{name: "unknown email", err: application.ErrCredentials},
		{name: "wrong password", err: application.ErrCredentials},
		{name: "inactive account", err: application.ErrAccountInactive},
		{name: "unverified email", err: application.ErrAccountInactive},
	} {
		t.Run(attempt.name, func(t *testing.T) {
			sessions.err = attempt.err
			response := browserV3TestHTTP(t, h, "login", body, http.StatusUnauthorized, scopeCookie)
			if len(response.Result().Cookies()) != 0 {
				t.Fatal("rejected login emitted a session cookie")
			}
			if expected == "" {
				expected = response.Body.String()
			}
			if response.Body.String() != expected || response.Body.String() != "{\"error\":\"invalid credentials\"}\n" {
				t.Fatalf("public login response disclosed account state: %q, want %q", response.Body.String(), expected)
			}
		})
	}
}

func newTestBrowserV3Handler(ledger application.BrowserCookieLedger, sessions browserV3SessionUseCases) *browserV3Cookies {
	ips, err := NewIPAllowlist("198.51.100.0/24", "10.1.0.0/24")
	if err != nil {
		panic(err)
	}
	return &browserV3Cookies{bindings: map[string]string{"auth.localhost": "https://chat.localhost"}, key: [32]byte{1},
		base: &Handler{adminIPs: ips}, ledger: ledger, sessions: sessions, active: func(context.Context) (bool, error) { return true, nil }}
}

func browserV3TestHTTP(t *testing.T, h http.Handler, path, body string, status int, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "https://auth.localhost"+browserV3Prefix+path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", "https://chat.localhost")
	r.RemoteAddr = "10.1.0.1:12345"
	r.Header.Set("X-Forwarded-For", "198.51.100.1")
	for _, header := range headers {
		r.Header.Add("Cookie", header)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s returned %d, want %d", path, w.Code, status)
	}
	return w
}

func cookieEcho(t *testing.T, r *httptest.ResponseRecorder, n int) string {
	t.Helper()
	cookies := r.Result().Cookies()
	if n >= len(cookies) {
		t.Fatal("expected Set-Cookie")
	}
	return cookies[n].Name + "=" + cookies[n].Value
}

type testNamedScopeLedger struct {
	application.BrowserCookieLedger
	confirmed   map[uuid.UUID]bool
	expired     bool
	deadline    time.Time
	issued      uuid.UUID
	discarded   uuid.UUID
	writeStatus application.BrowserV3WriteStatus
}

func (l *testNamedScopeLedger) BrowserV3RequestStatus(_ context.Context, _ application.BrowserCookieScope, _ application.BrowserCookieRequest) (application.BrowserV3WriteStatus, error) {
	return l.writeStatus, nil
}

func (l *testNamedScopeLedger) AbandonDormantBrowserV3Scope(_ context.Context, keep, drop application.BrowserCookieScope) error {
	if !l.confirmed[keep.ID] || (!l.confirmed[drop.ID] && l.discarded != drop.ID) {
		return application.ErrBrowserCookieScope
	}
	if drop.ID == l.issued {
		return application.ErrBrowserCookieReservation
	}
	delete(l.confirmed, drop.ID)
	l.discarded = drop.ID
	return nil
}

func (l *testNamedScopeLedger) BootstrapBrowserCookieScopeWithDisposition(_ context.Context, _ [32]byte, bootstrap uuid.UUID, authority string, epoch int16) (application.BrowserCookieBootstrap, error) {
	id := application.BrowserCookieBootstrapSelector(bootstrap)
	if l.confirmed[id] {
		return application.BrowserCookieBootstrap{Disposition: application.BrowserCookieBootstrapProofRequired}, nil
	}
	if l.expired {
		return application.BrowserCookieBootstrap{Disposition: application.BrowserCookieBootstrapExpired}, nil
	}
	l.deadline = time.Now().Add(time.Minute).UTC()
	return application.BrowserCookieBootstrap{
		Disposition: application.BrowserCookieBootstrapProvisional, Scope: application.BrowserCookieScope{ID: id, Authority: authority, Epoch: epoch, Secret: [32]byte{2}},
		Deadline: l.deadline,
	}, nil
}

func (l *testNamedScopeLedger) ConfirmBrowserCookieScope(_ context.Context, scope application.BrowserCookieScope) error {
	l.confirmed[scope.ID] = true
	return nil
}

func (l *testNamedScopeLedger) BrowserCookieScopeStatus(_ context.Context, scope application.BrowserCookieScope) (application.BrowserCookieStatus, error) {
	if !l.confirmed[scope.ID] {
		return application.BrowserCookieStatus{}, application.ErrBrowserCookieScope
	}
	return application.BrowserCookieStatus{}, nil
}

type testV3SessionUseCases struct {
	err     error
	calls   int
	request application.BrowserCookieRequest
	result  application.BrowserV3SessionResult
	email   string
}

func (s *testV3SessionUseCases) Login(_ context.Context, _ application.BrowserCookieScope, request application.BrowserCookieRequest, credentials application.Credentials, _ string) (application.BrowserV3SessionResult, error) {
	s.email = credentials.Email
	return s.respond(request)
}

func (s *testV3SessionUseCases) Rotate(_ context.Context, _ application.BrowserCookieScope, request application.BrowserCookieRequest) (application.BrowserV3SessionResult, error) {
	return s.respond(request)
}

func (s *testV3SessionUseCases) respond(request application.BrowserCookieRequest) (application.BrowserV3SessionResult, error) {
	s.calls++
	s.request = request
	bytes := [32]byte{byte(s.calls)}
	key := browserV3Encoding.EncodeToString(bytes[:])
	s.result = application.BrowserV3SessionResult{
		BrowserSessionResult: application.BrowserSessionResult{BrowserID: request.Browser, Generation: request.Generation,
			Tokens: application.Tokens{RefreshToken: key, AccessToken: "test-access-token", TokenType: "Bearer", ExpiresIn: 60}},
		CookieName: application.BrowserV3RefreshProof(sha256.Sum256([]byte(key))).Name, RefreshExpiresAt: time.Now().Add(time.Hour),
	}
	return s.result, s.err
}
