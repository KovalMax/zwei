package httptransport

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

type registrationFake struct {
	pending bool
	current *application.BrowserCredential
	calls   int
	err     error
}

func (f *registrationFake) Register(_ context.Context, _ application.Credentials, current *application.BrowserCredential) (bool, application.BrowserSessionResult, error) {
	f.calls++
	f.current = current
	return f.pending, v2Result(), f.err
}

func TestV2RegistrationIndependentIntent(t *testing.T) {
	for _, tc := range []struct {
		name, extra, origin, host string
		pending                   bool
		registrationErr           error
		want, calls, cookies      int
	}{
		{"invitation", `,"mode":"independent"`, "https://chat.localhost", "chat.localhost", false, nil, 201, 1, 1},
		{"pending", `,"mode":"independent"`, "https://chat.localhost", "chat.localhost", true, nil, 202, 1, 0},
		{"legacy", ``, "https://chat.localhost", "chat.localhost", false, nil, 409, 0, 0},
		{"unknown mode", `,"mode":"replace"`, "https://chat.localhost", "chat.localhost", false, nil, 400, 0, 0},
		{"empty mode", `,"mode":""`, "https://chat.localhost", "chat.localhost", false, nil, 400, 0, 0},
		{"null mode", `,"mode":null`, "https://chat.localhost", "chat.localhost", false, nil, 400, 0, 0},
		{"selector rejected", `,"mode":"independent","browser_id":"foreign"`, "https://chat.localhost", "chat.localhost", false, nil, 400, 0, 0},
		{"bad origin", `,"mode":"independent"`, "https://evil.example", "chat.localhost", false, nil, 403, 0, 0},
		{"admin host denied", `,"mode":"independent"`, "https://chat.localhost", "kyc.localhost", false, nil, 403, 0, 0},
		{"invalid invitation", `,"mode":"independent"`, "https://chat.localhost", "chat.localhost", false, application.ErrInvitationInvalid, 400, 1, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &registrationFake{pending: tc.pending, err: tc.registrationErr}
			h := NewBrowserV2Handler(NewHandler(nil, nil, nil, nil, map[string]struct{}{"https://chat.localhost": {}}, ""), nil, &discoveryRepository{err: application.ErrRefreshToken}, nil, nil)
			h.SetRegistration(fake)
			invitation := `,"invitation_code":"test-invite"`
			if tc.pending {
				invitation = ""
			}
			body := `{"email":"test@example.test","password":"password","display_name":"Test","device_id":"device-123"` + invitation + tc.extra + `}`
			r := httptest.NewRequest(http.MethodPost, "https://chat.localhost/api/auth/v2/register", strings.NewReader(body))
			r.Host = tc.host
			r.Header.Set("Origin", tc.origin)
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Cookie", uniqueRefreshCookieName("live-one")+"=live-one; "+uniqueRefreshCookieName("live-two")+"=live-two")
			w := httptest.NewRecorder()
			h.RegisterAccount(w, r)
			if w.Code != tc.want || fake.calls != tc.calls || len(w.Result().Cookies()) != tc.cookies {
				t.Fatalf("status=%d calls=%d cookies=%d", w.Code, fake.calls, len(w.Result().Cookies()))
			}
			if fake.current != nil {
				t.Fatal("independent registration selected an ambient head")
			}
			if tc.cookies == 1 {
				c := w.Result().Cookies()[0]
				if !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteNoneMode || c.Path != "/api/auth" || c.MaxAge < 0 || strings.Contains(w.Body.String(), "refresh_token") {
					t.Fatal("unsafe refresh response")
				}
			}
		})
	}
}

func TestV2IndependentInvitationIgnoresInvalidAmbientProof(t *testing.T) {
	fake := &registrationFake{}
	h := NewBrowserV2Handler(NewHandler(nil, nil, nil, nil, map[string]struct{}{"https://chat.localhost": {}}, ""), nil, nil, nil, nil)
	h.SetRegistration(fake)
	r := httptest.NewRequest(http.MethodPost, "https://chat.localhost/api/auth/v2/register", strings.NewReader(`{"email":"test@example.test","password":"password","display_name":"Test","device_id":"device-123","invitation_code":"test-invite","mode":"independent"}`))
	r.Header.Set("Origin", "https://chat.localhost")
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Cookie", "zwei_refresh_bad=not-a-valid-bound-cookie")
	w := httptest.NewRecorder()
	h.RegisterAccount(w, r)
	if w.Code != 201 || fake.calls != 1 || fake.current != nil || len(w.Result().Cookies()) != 1 {
		t.Fatalf("independent malformed ambient proof status=%d", w.Code)
	}
}

func TestV2RegistrationResponse(t *testing.T) {
	for _, pending := range []bool{true, false} {
		fake := &registrationFake{pending: pending}
		h := NewBrowserV2Handler(NewHandler(nil, nil, nil, nil, map[string]struct{}{"https://chat.localhost": {}}, ""), nil, nil, nil, nil)
		h.SetRegistration(fake)
		body := `{"email":"test@example.test","password":"password","display_name":"Test","device_id":"device"}`
		if !pending {
			body = `{"email":"test@example.test","password":"password","display_name":"Test","device_id":"device","invitation_code":"secret","mode":"independent"}`
		}
		r := httptest.NewRequest(http.MethodPost, "https://chat.localhost/api/auth/v2/register", strings.NewReader(body))
		r.Header.Set("Origin", "https://chat.localhost")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.RegisterAccount(w, r)
		if fake.calls != 1 {
			t.Fatalf("registration calls: %d", fake.calls)
		}
		if pending {
			if w.Code != http.StatusAccepted || len(w.Result().Cookies()) != 0 || !strings.Contains(w.Body.String(), `"pending"`) {
				t.Fatalf("pending: %d %s", w.Code, w.Body.String())
			}
		} else {
			if w.Code != http.StatusCreated || len(w.Result().Cookies()) != 1 || strings.Contains(w.Body.String(), "refresh_token") || !strings.Contains(w.Body.String(), "browser_id") {
				t.Fatalf("invited: %d %s", w.Code, w.Body.String())
			}
			cookie := w.Result().Cookies()[0]
			if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteNoneMode || cookie.Path != "/api/auth" {
				t.Fatalf("cookie attributes: %+v", cookie)
			}
		}
	}
}

func TestV2PendingRegistrationDoesNotRevealExistingEmail(t *testing.T) {
	type response struct {
		status  int
		body    string
		headers http.Header
		cookies []*http.Cookie
	}
	run := func(pending bool, err error) response {
		t.Helper()
		fake := &registrationFake{pending: pending, err: err}
		h := NewBrowserV2Handler(NewHandler(nil, nil, nil, nil, map[string]struct{}{"https://chat.localhost": {}}, ""), nil, nil, nil, nil)
		h.SetRegistration(fake)
		r := httptest.NewRequest(http.MethodPost, "https://chat.localhost/api/auth/v2/register", strings.NewReader(
			`{"email":"person@example.test","password":"password","display_name":"Person","device_id":"test-device","mode":"independent"}`))
		r.Header.Set("Origin", "https://chat.localhost")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.RegisterAccount(w, r)
		if fake.calls != 1 || len(w.Result().Cookies()) != 0 {
			t.Fatalf("calls=%d cookies=%d", fake.calls, len(w.Result().Cookies()))
		}
		return response{w.Code, w.Body.String(), w.Header().Clone(), w.Result().Cookies()}
	}

	newAddress := run(true, nil)
	existingAddress := run(false, fmt.Errorf("wrapped: %w", application.ErrEmailAlreadyRegistered))
	if newAddress.status != existingAddress.status || newAddress.body != existingAddress.body ||
		!reflect.DeepEqual(newAddress.headers, existingAddress.headers) {
		t.Fatalf("registration responses disclose address existence:\nnew:      %#v\nexisting: %#v", newAddress, existingAddress)
	}
	if newAddress.status != http.StatusAccepted || newAddress.body != "{\"status\":\"pending\"}\n" {
		t.Fatalf("unexpected generic pending response: %d %q", newAddress.status, newAddress.body)
	}
	otherFailure := run(false, errors.New("unique violation on another constraint"))
	if otherFailure.status != http.StatusInternalServerError {
		t.Fatalf("unclassified failure status=%d body=%q", otherFailure.status, otherFailure.body)
	}
}

func TestV2RegistrationRejectsInvalidBoundary(t *testing.T) {
	fake := &registrationFake{}
	h := NewBrowserV2Handler(NewHandler(nil, nil, nil, nil, map[string]struct{}{"https://chat.localhost": {}}, ""), nil, nil, nil, nil)
	h.SetRegistration(fake)
	r := httptest.NewRequest(http.MethodPost, "https://chat.localhost/api/auth/v2/register", strings.NewReader(`{"extra":true}`))
	r.Header.Set("Origin", "https://chat.localhost")
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.RegisterAccount(w, r)
	if w.Code != http.StatusBadRequest || fake.calls != 0 {
		t.Fatalf("status=%d calls=%d", w.Code, fake.calls)
	}
}
