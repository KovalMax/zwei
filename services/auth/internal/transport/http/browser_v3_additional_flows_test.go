package httptransport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

func TestBrowserV3PendingRegistrationDoesNotRevealExistingEmail(t *testing.T) {
	type response struct {
		status  int
		body    string
		headers http.Header
		cookies []*http.Cookie
	}
	run := func(err error, status int) response {
		t.Helper()
		h := newTestBrowserV3Handler(&testNamedScopeLedger{confirmed: map[uuid.UUID]bool{}}, &testBrowserV3AdditionalFlows{})
		h.enrollmentOrigin = "https://chat.localhost"
		registration := &browserV3PendingRegistrationFake{err: err}
		h.registration = registration
		w := browserV3TestHTTP(t, h, "register",
			`{"email":"person@example.test","display_name":"Person","device_id":"test-device"}`,
			status)
		if registration.calls != 1 {
			t.Fatalf("RegisterPending calls=%d, want 1", registration.calls)
		}
		return response{w.Code, w.Body.String(), w.Header().Clone(), w.Result().Cookies()}
	}

	newAddress := run(nil, http.StatusAccepted)
	existingAddress := run(application.ErrEmailAlreadyRegistered, http.StatusAccepted)
	if newAddress.status != existingAddress.status || newAddress.body != existingAddress.body ||
		!reflect.DeepEqual(newAddress.headers, existingAddress.headers) || len(newAddress.cookies) != 0 || len(existingAddress.cookies) != 0 {
		t.Fatalf("registration responses disclose address existence:\nnew:      %#v\nexisting: %#v", newAddress, existingAddress)
	}
	if newAddress.status != http.StatusAccepted || newAddress.body != "{\"status\":\"pending\"}\n" {
		t.Fatalf("unexpected generic pending response: %d %q", newAddress.status, newAddress.body)
	}
	if other := run(errors.New("other unique constraint"), http.StatusServiceUnavailable); other.status != http.StatusServiceUnavailable {
		t.Fatalf("other unique violation mapped to %d", other.status)
	}
}

// Whatever a valid registration runs into, the answer must equal the one for a
// new account, and the private cause must not reach the log.
func TestBrowserV3PendingRegistrationAnswersAlikeForEveryOutcome(t *testing.T) {
	type response struct {
		status  int
		body    string
		headers http.Header
		cookies []*http.Cookie
	}
	type outcome struct {
		accounts pendingAccounts
		mailer   application.EmailSender
	}
	const valid = `{"email":"person@example.test","display_name":"Person","device_id":"test-device"}`
	const chat = "https://chat.localhost"
	register := func(t *testing.T, o *outcome, enrollmentOrigin, body string, status int) (response, string) {
		t.Helper()
		var logs bytes.Buffer
		previousLogger := slog.Default()
		slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			if a.Key == slog.TimeKey {
				return slog.Attr{}
			}
			return a
		}})))
		defer slog.SetDefault(previousLogger)
		registration := application.NewBrowserRegistration(application.NewService(&o.accounts, nil, nil, time.Minute, time.Hour), nil, nil)
		registration.SetPasswordSetupEmail(o.mailer, chat+"/activate")
		h := newTestBrowserV3Handler(&testNamedScopeLedger{confirmed: map[uuid.UUID]bool{}}, &testBrowserV3AdditionalFlows{})
		h.enrollmentOrigin, h.registration = enrollmentOrigin, registration
		w := browserV3TestHTTP(t, h, "register", body, status)
		return response{w.Code, w.Body.String(), w.Header().Clone(), w.Result().Cookies()}, logs.String()
	}

	pending, logged := register(t, &outcome{mailer: setupMailer{}}, chat, valid, http.StatusAccepted)
	if pending.body != "{\"status\":\"pending\"}\n" || len(pending.cookies) != 0 || pending.headers.Get("Retry-After") != "" || logged != "" {
		t.Fatalf("new account: %#v, logged %q", pending, logged)
	}
	duplicate := errors.Join(application.ErrEmailAlreadyRegistered, errors.New("person@example.test exists"))
	private := errors.New("private detail about person@example.test")
	const undelivered = "level=WARN msg=\"password setup delivery failed\"\n"
	for _, test := range []struct {
		name string
		outcome
		log string
	}{
		{"first handoff fails", outcome{pendingAccounts{}, setupMailer{private}}, undelivered},
		{"refused retry", outcome{pendingAccounts{create: duplicate, claim: application.ErrEmailAlreadyRegistered}, setupMailer{}}, ""},
		{"failed admission", outcome{pendingAccounts{create: duplicate, claim: private}, setupMailer{}}, undelivered},
		{"accepted replacement", outcome{pendingAccounts{create: duplicate}, setupMailer{}}, ""},
		{"replacement handoff fails", outcome{pendingAccounts{create: duplicate}, setupMailer{private}}, undelivered},
		{"superseded replacement", outcome{pendingAccounts{create: duplicate, install: application.ErrEmailAlreadyRegistered}, setupMailer{}}, ""},
		{"failed installation", outcome{pendingAccounts{create: duplicate, install: private}, setupMailer{}}, undelivered},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, logged := register(t, &test.outcome, chat, valid, http.StatusAccepted)
			if !reflect.DeepEqual(got, pending) {
				t.Fatalf("answer reveals the outcome:\ngot  %#v\nwant %#v", got, pending)
			}
			if logged != test.log {
				t.Fatalf("logged %q, want %q", logged, test.log)
			}
		})
	}
	for _, test := range []struct {
		name string
		outcome
		enrollmentOrigin, body string
		status, created        int
	}{
		{"failed account creation", outcome{pendingAccounts{create: private}, setupMailer{}}, chat, valid, http.StatusServiceUnavailable, 1},
		{"missing mail sender", outcome{}, chat, valid, http.StatusServiceUnavailable, 0},
		{"foreign origin", outcome{mailer: setupMailer{}}, "https://admin.localhost", valid, http.StatusForbidden, 0},
		{"invalid address", outcome{mailer: setupMailer{}}, chat, strings.Replace(valid, "@", " at ", 1), http.StatusBadRequest, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, logged := register(t, &test.outcome, test.enrollmentOrigin, test.body, test.status)
			if test.accounts.created != test.created || logged != "" {
				t.Fatalf("%d attempts to create an account, want %d, logged %q", test.accounts.created, test.created, logged)
			}
		})
	}
}

// pendingAccounts answers the storage calls of a pending registration.
type pendingAccounts struct {
	application.Repository
	create, claim, install error
	created                int // attempts to create an account
}

func (a *pendingAccounts) CreateUserWithDevice(context.Context, application.CreateUserParams) (uuid.UUID, uuid.UUID, error) {
	a.created++
	return uuid.New(), uuid.New(), a.create
}
func (a *pendingAccounts) ClaimPasswordSetupReissue(context.Context, string, application.PasswordSetupReissuePolicy) (application.PasswordSetupReissueClaim, error) {
	return application.PasswordSetupReissueClaim{}, a.claim
}
func (a *pendingAccounts) InstallPasswordSetupReissue(context.Context, application.PasswordSetupReissueClaim, []byte, time.Time) error {
	return a.install
}

type setupMailer struct{ err error }

func (m setupMailer) SendPasswordSetup(context.Context, string, string, string) error { return m.err }
func (setupMailer) SendActivation(context.Context, string, string, string) error {
	return errors.New("unexpected activation mail")
}
func (setupMailer) SendInvitation(context.Context, string, string) error {
	return errors.New("unexpected invitation mail")
}

type browserV3PendingRegistrationFake struct {
	err   error
	calls int
}

func (f *browserV3PendingRegistrationFake) RegisterPending(context.Context, application.Credentials) error {
	f.calls++
	return f.err
}

func TestBrowserV3EnrollmentOTPAndLogoutWire(t *testing.T) {
	ledger := &testNamedScopeLedger{confirmed: map[uuid.UUID]bool{}}
	sessions := &testBrowserV3AdditionalFlows{}
	h := newTestBrowserV3Handler(ledger, sessions)
	h.enrollmentOrigin, h.otpOrigin = "https://chat.localhost", "https://chat.localhost"
	h.otpCrypto = &testV3OTPCrypto{}
	requester := &testV3OTPRequester{challenge: [32]byte{1}}
	h.otpRequester = requester
	ips, err := NewIPAllowlist("127.0.0.1/32", "127.0.0.1/32")
	if err != nil {
		t.Fatal(err)
	}
	h.base = &Handler{adminIPs: ips}
	attempt := uuid.New()
	scope := application.BrowserCookieBootstrapSelector(attempt)
	start := browserV3TestHTTP(t, h, "cookies/bootstrap", fmt.Sprintf(`{"bootstrap_id":%q}`, attempt), 200)
	promote := browserV3TestHTTP(t, h, "cookies/confirm", fmt.Sprintf(`{"scope_id":%q}`, scope), 204, cookieEcho(t, start, 0))
	scopeCookie := cookieEcho(t, promote, 0)
	base := fmt.Sprintf(`{"scope_id":%q,"request_id":%q,"browser_id":%q,"generation":%q`,
		scope, uuid.New(), uuid.New(), uuid.New())
	r := browserV3TestHTTP(t, h, "register/invitation", base+
		`,"email":"invitee@example.test","password":"testing-password","display_name":"Invitee","device_id":"test-device","invitation_code":"one-use-invite"}`, 200, scopeCookie)
	if len(r.Result().Cookies()) != 1 || sessions.request.Purpose != application.BrowserCookieInvitation ||
		sessions.invite != "one-use-invite" || strings.Contains(r.Body.String(), sessions.invite) {
		t.Fatal("invitation wire contract did not select the invitation writer")
	}
	r = browserV3TestHTTP(t, h, "activate/setup", base+
		`,"password":"testing-password","device_id":"test-device","token":"one-use-setup-token"}`, 200, scopeCookie)
	if len(r.Result().Cookies()) != 1 || sessions.request.Purpose != application.BrowserCookieSetup ||
		sessions.setup != "one-use-setup-token" || strings.Contains(r.Body.String(), sessions.setup) {
		t.Fatal("setup wire contract did not select the setup writer")
	}
	refresh := cookieEcho(t, r, 0)
	refreshCookie := r.Result().Cookies()[0]
	logout := base + fmt.Sprintf(`,"subject":%q,"cookie_name":%q,`, uuid.New(), refreshCookie.Name)
	browserV3TestHTTP(t, h, "logout", logout+`"mode":"device"}`, 400, scopeCookie, refresh)
	r = browserV3TestHTTP(t, h, "logout", logout+`"mode":"account_wide"}`, 204, scopeCookie, refresh)
	if len(r.Result().Cookies()) != 0 || !sessions.logout.Valid() || sessions.logout.Proof.Hash != sha256.Sum256([]byte(refreshCookie.Value)) {
		t.Fatal("logout must be account-wide with exact proof, without clearing it early")
	}
	r = browserV3TestHTTP(t, h, "logout/retry", logout+`"mode":"account_wide"}`, 204, scopeCookie, refresh)
	if len(r.Result().Cookies()) != 0 || sessions.retry != sessions.logout {
		t.Fatal("logout confirmation did not match the same operation and proof")
	}
	browserV3TestHTTP(t, h, "logout/retry", logout+`"mode":"account_wide"}`, 409, scopeCookie)
	challengeID := browserV3Encoding.EncodeToString(requester.challenge[:])
	otp := base + fmt.Sprintf(`,"challenge_id":%q,"code":"","device_id":"test-device"}`, challengeID)
	sessions.err = application.ErrLoginOTPWrongCode
	browserV3TestHTTP(t, h, "login/code/verify", otp, 403, scopeCookie)
	trustedProxy := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = "127.0.0.1:8443"
		r.Header.Set("X-Forwarded-For", "192.0.2.1")
		h.ServeHTTP(w, r)
	})
	startOTP := fmt.Sprintf(`{"scope_id":%q,"email":"invitee@example.test","device_id":"test-device"}`, scope)
	r = browserV3TestHTTP(t, trustedProxy, "login/code/request", startOTP, 202, scopeCookie)
	if len(r.Result().Cookies()) != 0 || requester.proof == "" || strings.Contains(r.Body.String(), requester.proof) ||
		!strings.Contains(r.Body.String(), challengeID) {
		t.Fatal("OTP request must publish only the challenge selector")
	}
	requester.err = application.ErrLoginOTPUnavailable
	r = browserV3TestHTTP(t, trustedProxy, "login/code/request", startOTP, http.StatusServiceUnavailable, scopeCookie)
	if r.Body.String() != "{\"error\":\"login code unavailable\"}\n" ||
		r.Header().Get("Retry-After") != "" || len(r.Result().Cookies()) != 0 {
		t.Fatal("OTP admission refusal must return only generic unavailability")
	}
	requester.err = nil
	r = browserV3TestHTTP(t, trustedProxy, "login/code/verify", otp, 422, scopeCookie)
	if len(r.Result().Cookies()) != 0 || sessions.request.Purpose != application.BrowserCookieOTP ||
		sessions.otpProof != requester.proof || !strings.Contains(r.Body.String(), `"reason":"wrong_code"`) {
		t.Fatal("wrong code must reach the proof-bound OTP writer and issue no cookie")
	}
	recovery := fmt.Sprintf(`{"scope_id":%q,"challenge_id":%q,"device_id":"test-device"}`, scope, challengeID)
	browserV3TestHTTP(t, h, "login/code/fence", recovery, 403, scopeCookie)
	browserV3TestHTTP(t, trustedProxy, "login/code/fence", recovery, 401, cookieEcho(t, start, 0))
	r = browserV3TestHTTP(t, trustedProxy, "login/code/fence", recovery, 204, scopeCookie)
	if len(r.Result().Cookies()) != 0 || sessions.fenced != requester.challenge || sessions.device != "test-device" {
		t.Fatal("fence must use the exact scope-bound challenge without issuing cookies")
	}
	sessions.restartActive = true
	r = browserV3TestHTTP(t, trustedProxy, "login/code/restart", recovery, 409, scopeCookie)
	if r.Header().Get("Retry-After") != "17" || !strings.Contains(r.Body.String(), "challenge_not_expired") {
		t.Fatal("active restart must return bounded retry guidance")
	}
	sessions.restartActive = false
	r = browserV3TestHTTP(t, trustedProxy, "login/code/restart", recovery, 204, scopeCookie)
	if len(r.Result().Cookies()) != 0 || sessions.restarted != requester.challenge || sessions.device != "test-device" {
		t.Fatal("restart must acknowledge exact challenge without issuing cookies")
	}
}

type testV3OTPCrypto struct{ application.LoginOTPCrypto }

type testV3OTPRequester struct {
	challenge [32]byte
	proof     string
	err       error
}

func (s *testV3OTPRequester) RequestWithProofs(_ context.Context, _, _, _, proof string, _ []string) ([]byte, string, error) {
	s.proof = proof
	return s.challenge[:], proof, s.err
}

type testBrowserV3AdditionalFlows struct {
	testV3SessionUseCases
	invite, setup, otpProof string
	logout, retry           application.BrowserV3Logout
	fenced, restarted       [32]byte
	device                  string
	restartActive           bool
}

func (s *testBrowserV3AdditionalFlows) RegisterInvitation(_ context.Context, _ application.BrowserCookieScope, request application.BrowserCookieRequest, input application.Credentials) (application.BrowserV3SessionResult, error) {
	s.invite = input.InvitationCode
	return s.respond(request)
}

func (s *testBrowserV3AdditionalFlows) CompleteSetup(_ context.Context, _ application.BrowserCookieScope, request application.BrowserCookieRequest, token, _, _, _ string) (application.BrowserV3SessionResult, error) {
	s.setup = token
	return s.respond(request)
}

func (s *testBrowserV3AdditionalFlows) Logout(_ context.Context, _ application.BrowserCookieScope, cmd application.BrowserV3Logout) error {
	s.logout = cmd
	return nil
}

func (s *testBrowserV3AdditionalFlows) ConfirmLogout(_ context.Context, _ application.BrowserCookieScope, cmd application.BrowserV3Logout) error {
	s.retry = cmd
	return nil
}

func (s *testBrowserV3AdditionalFlows) VerifyOTP(_ context.Context, scope application.BrowserCookieScope, request application.BrowserCookieRequest, _ application.LoginOTPCrypto,
	_ []byte, _, _, _, _ string) (application.BrowserV3SessionResult, error) {
	s.otpProof = application.BrowserV3OTPProof(scope)
	return s.respond(request)
}

func (s *testBrowserV3AdditionalFlows) FenceOTP(_ context.Context, _ application.BrowserCookieScope, _ application.LoginOTPCrypto, challenge [32]byte, _, device string) error {
	s.fenced, s.device = challenge, device
	return nil
}

func (s *testBrowserV3AdditionalFlows) RestartOTP(_ context.Context, _ application.BrowserCookieScope, _ application.LoginOTPCrypto, challenge [32]byte, _, device string) (int, error) {
	s.restarted, s.device = challenge, device
	if s.restartActive {
		return 17, application.ErrLoginOTPNotExpired
	}
	return 0, nil
}
