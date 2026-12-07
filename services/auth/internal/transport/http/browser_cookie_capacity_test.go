package httptransport

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

type cookieReferencesFake struct {
	discoveryRepository
	references [][]byte
	err        error
	calls      int
}

func (f *cookieReferencesFake) ReferencedBrowserRefreshHashes(_ context.Context, _ [][]byte) ([][]byte, error) {
	f.calls++
	return f.references, f.err
}

func crowdedRefreshCookies(n int) string {
	parts := make([]string, 0, n)
	for i := 0; i < n; i++ {
		token := fmt.Sprintf("observed-%03d", i)
		parts = append(parts, uniqueRefreshCookieName(token)+"="+token)
	}
	return strings.Join(parts, "; ")
}

func TestIndependentIssuanceRejectsFullCookieHeaderBeforeMutation(t *testing.T) {
	setup := &passwordSetupFake{}
	registration := &registrationFake{}
	sessions := &v2SessionsFake{}
	otp := &otpHTTPFake{}
	h := otpHTTPHandler(t, otp)
	h.login = v2LoginFake{}
	h.sessions = sessions
	h.SetRegistration(registration)
	h.SetPasswordSetup(setup)
	id := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	proof := base64.RawURLEncoding.EncodeToString(append([]byte{1}, make([]byte, 31)...))
	for _, tc := range []struct {
		name, body string
		handler    func(http.ResponseWriter, *http.Request)
	}{
		{"password", `{"email":"a","password":"b","mode":"independent"}`, h.Login},
		{"invitation", `{"email":"a","password":"b","device_id":"device-123","display_name":"User","invitation_code":"invite","mode":"independent"}`, h.RegisterAccount},
		{"setup", `{"token":"x","password":"password","device_id":"device-123"}`, h.CompletePasswordSetup},
		{"otp", `{"challenge_id":"` + id + `","code":"12345678","device_id":"device-123","mode":"independent"}`, h.VerifyLoginOTP},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := otpHTTPRequest(tc.body)
			r.Header.Set("Cookie", crowdedRefreshCookies(application.MaxV2RefreshCandidates)+"; "+otpChallengeCookiePrefix+id+"="+proof)
			w := httptest.NewRecorder()
			tc.handler(w, r)
			if w.Code != http.StatusRequestHeaderFieldsTooLarge || !strings.Contains(w.Body.String(), "browser_cookie_capacity") || len(w.Result().Cookies()) != 0 {
				t.Fatalf("status=%d", w.Code)
			}
		})
	}
	if sessions.creates != 0 || sessions.replaces != 0 || registration.calls != 0 || setup.calls != 0 || otp.verifyCalls != 0 {
		t.Fatal("full header reached a state-changing use case")
	}
}

func TestIndependentIssuanceReservesHeaderSpaceWithoutClearingCookies(t *testing.T) {
	sessions := &v2SessionsFake{}
	h := NewBrowserV2Handler(NewHandler(nil, nil, nil, nil, map[string]struct{}{"https://chat.localhost": {}}, ""), v2LoginFake{}, nil, sessions, nil)
	for _, tc := range []struct {
		name, header string
		status       int
	}{
		{"one slot remains", crowdedRefreshCookies(application.MaxV2RefreshCandidates - 1), 200},
		{"oversized unrelated cookie", "other=" + strings.Repeat("x", maxCookieHeaderBytes), http.StatusRequestHeaderFieldsTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newAllowedAuthRequest("POST", "/", strings.NewReader(`{"email":"a","password":"b","mode":"independent"}`))
			r.Header.Set("Origin", "https://chat.localhost")
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Cookie", tc.header)
			w := httptest.NewRecorder()
			h.Login(w, r)
			if w.Code != tc.status {
				t.Fatalf("status=%d", w.Code)
			}
			if tc.status == 200 {
				if len(w.Result().Cookies()) != 1 || w.Result().Cookies()[0].MaxAge < 0 {
					t.Fatal("unrelated cookie cleared")
				}
			} else if len(w.Result().Cookies()) != 0 {
				t.Fatal("full header response mutated cookies")
			}
		})
	}
}

func TestIndependentIssuanceCleansOnlyObservedUnreferencedCookies(t *testing.T) {
	refs := &cookieReferencesFake{}
	for i := 1; i < application.MaxV2RefreshCandidates; i++ {
		token := fmt.Sprintf("observed-%03d", i)
		hash := sha256.Sum256([]byte(token))
		refs.references = append(refs.references, append([]byte(nil), hash[:]...))
	}
	sessions := &v2SessionsFake{}
	h := NewBrowserV2Handler(NewHandler(nil, nil, nil, nil, map[string]struct{}{"https://chat.localhost": {}}, ""), v2LoginFake{}, refs, sessions, nil)
	r := newAllowedAuthRequest("POST", "/", strings.NewReader(`{"email":"a","password":"b","mode":"independent"}`))
	r.Header.Set("Origin", "https://chat.localhost")
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Cookie", crowdedRefreshCookies(application.MaxV2RefreshCandidates))
	w := httptest.NewRecorder()
	h.Login(w, r)
	if w.Code != 200 || sessions.creates != 1 || sessions.replaces != 0 || refs.calls != 1 {
		t.Fatalf("cleanup login status=%d references=%d", w.Code, refs.calls)
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 2 || cookies[0].Name != uniqueRefreshCookieName("observed-000") || cookies[0].MaxAge >= 0 || cookies[1].Name != uniqueRefreshCookieName("secret") {
		t.Fatal("cleanup deleted an unobserved or referenced cookie")
	}
}

func TestIndependentCookieCleanupFailsClosed(t *testing.T) {
	for _, tc := range []struct {
		name                string
		total               int
		duplicate           bool
		readerErr, loginErr error
		unknown             bool
		status              int
	}{
		{"all referenced", 128, false, nil, nil, false, 431},
		{"duplicate ambiguous name", 127, true, nil, nil, false, 431},
		{"reader failure", 128, false, errors.New("offline"), nil, false, 503},
		{"unobserved reference", 128, false, nil, nil, true, 503},
		{"failed credentials", 128, false, nil, application.ErrCredentials, false, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			refs := &cookieReferencesFake{err: tc.readerErr}
			first := 0
			if tc.name == "duplicate ambiguous name" || tc.name == "failed credentials" {
				first = 1
			}
			for i := first; i < tc.total; i++ {
				token := fmt.Sprintf("observed-%03d", i)
				hash := sha256.Sum256([]byte(token))
				refs.references = append(refs.references, append([]byte(nil), hash[:]...))
			}
			if tc.unknown {
				refs.references = append(refs.references, make([]byte, 32))
			}
			sessions := &v2SessionsFake{}
			h := NewBrowserV2Handler(NewHandler(nil, nil, nil, nil, map[string]struct{}{"https://chat.localhost": {}}, ""), v2LoginFake{err: tc.loginErr}, refs, sessions, nil)
			header := crowdedRefreshCookies(tc.total)
			if tc.duplicate {
				token := "observed-000"
				header += "; " + uniqueRefreshCookieName(token) + "=" + token
			}
			r := newAllowedAuthRequest("POST", "/", strings.NewReader(`{"email":"a","password":"b","mode":"independent"}`))
			r.Header.Set("Origin", "https://chat.localhost")
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Cookie", header)
			w := httptest.NewRecorder()
			h.Login(w, r)
			if w.Code != tc.status || sessions.creates != 0 || sessions.replaces != 0 || len(w.Result().Cookies()) != 0 {
				t.Fatalf("status=%d created=%d cookies=%d", w.Code, sessions.creates, len(w.Result().Cookies()))
			}
		})
	}
}
