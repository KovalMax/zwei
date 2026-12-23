package httptransport

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/application"
)

func TestBrowserV3LogoutSettlementWire(t *testing.T) {
	scope := application.BrowserCookieScope{ID: uuid.New(), Secret: [32]byte{1}, Authority: "auth.localhost", Epoch: application.BrowserCookieScopeEpoch}
	scopeCookie := browserV3ConfirmedPrefix + scope.ID.String() + "=" + encodeBrowserV3Scope(scope)
	otherScopeCookie := browserV3ConfirmedPrefix + uuid.NewString() + "=other"
	value, otherValue := [32]byte{2}, [32]byte{3}
	key, otherKey := browserV3Encoding.EncodeToString(value[:]), browserV3Encoding.EncodeToString(otherValue[:])
	proof, otherProof := application.BrowserV3RefreshProof(sha256.Sum256([]byte(key))), application.BrowserV3RefreshProof(sha256.Sum256([]byte(otherKey)))
	proofCookie := proof.Name + "=" + key
	otherProofCookie := otherProof.Name + "=" + otherKey
	requestID, subject, browser, generation := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	body := fmt.Sprintf(`{"scope_id":%q,"request_id":%q,"subject":%q,"browser_id":%q,"generation":%q,"cookie_name":%q,"mode":"session_only"}`,
		scope.ID, requestID, subject, browser, generation, proof.Name)
	ledger := &testNamedScopeLedger{}

	for _, test := range []struct {
		name    string
		cookies []string
		proof   *application.BrowserCookieProof
		outcome application.BrowserV3LogoutOutcome
		body    string
	}{
		{
			name: "exact proof", cookies: []string{scopeCookie, proofCookie, otherProofCookie}, proof: &proof,
			outcome: application.BrowserV3LogoutOutcome{State: application.BrowserV3AccountConfirmed, RetirementRequired: true},
			body:    "{\"state\":\"account_confirmed\",\"retirement_required\":true}\n",
		},
		{
			name: "selected proof absent", cookies: []string{scopeCookie, otherProofCookie},
			outcome: application.BrowserV3LogoutOutcome{State: application.BrowserV3SessionEnded},
			body:    "{\"state\":\"session_ended\",\"retirement_required\":false}\n",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			sessions := &testBrowserV3LogoutSettlement{outcome: test.outcome}
			h := newTestBrowserV3Handler(ledger, sessions)
			w := browserV3TestHTTP(t, h, "logout/settle", body, http.StatusOK, test.cookies...)
			if w.Body.String() != test.body || w.Header().Get("Cache-Control") != "no-store" || len(w.Header().Values("Set-Cookie")) != 0 {
				t.Fatalf("unexpected settlement response, headers=%v body=%q", w.Header(), w.Body.String())
			}
			cmd := sessions.cmd
			if sessions.settleCalls != 1 || sessions.scope != scope || cmd.RequestID != requestID || cmd.Subject != subject ||
				cmd.Browser != browser || cmd.Generation != generation || cmd.CookieName != proof.Name || !cmd.Valid() {
				t.Fatal("settlement did not receive the exact scope and selectors")
			}
			if (test.proof == nil) != (cmd.Proof == nil) || test.proof != nil && *cmd.Proof != *test.proof {
				t.Fatal("settlement did not receive evidence specific to the selected cookie")
			}
		})
	}

	for _, test := range []struct {
		name    string
		body    string
		cookies []string
		status  int
	}{
		{"account-wide mode", strings.Replace(body, "session_only", "account_wide", 1), []string{scopeCookie, proofCookie}, http.StatusBadRequest},
		{"malformed subject", strings.Replace(body, subject.String(), "malformed", 1), []string{scopeCookie, proofCookie}, http.StatusBadRequest},
		{"invalid cookie name", strings.Replace(body, proof.Name, browserV3ProofPrefix+strings.Repeat("A", 32), 1), []string{scopeCookie}, http.StatusBadRequest},
		{"malformed cookie", body, []string{scopeCookie, proof.Name + "=malformed"}, http.StatusConflict},
		{"empty cookie", body, []string{scopeCookie, proof.Name + "="}, http.StatusConflict},
		{"mismatched cookie", body, []string{scopeCookie, proof.Name + "=" + otherKey}, http.StatusConflict},
		{"duplicate cookie", body, []string{scopeCookie, proofCookie, proofCookie}, http.StatusBadRequest},
		{"missing confirmed scope", body, []string{proofCookie}, http.StatusUnauthorized},
		{"conflicting confirmed scope", body, []string{scopeCookie, otherScopeCookie, proofCookie}, http.StatusConflict},
	} {
		t.Run(test.name, func(t *testing.T) {
			sessions := &testBrowserV3LogoutSettlement{}
			h := newTestBrowserV3Handler(ledger, sessions)
			w := browserV3TestHTTP(t, h, "logout/settle", test.body, test.status, test.cookies...)
			if sessions.settleCalls != 0 || len(w.Header().Values("Set-Cookie")) != 0 {
				t.Fatal("settlement reached the use case or wrote a cookie for a rejected request")
			}
		})
	}

	t.Run("denied origin and unverified session", func(t *testing.T) {
		sessions := &testBrowserV3LogoutSettlement{err: application.ErrBrowserCookieReservation}
		h := newTestBrowserV3Handler(ledger, sessions)
		denied := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			r.Header.Set("Origin", "https://kyc.localhost")
			h.ServeHTTP(w, r)
		})
		browserV3TestHTTP(t, denied, "logout/settle", body, http.StatusForbidden, scopeCookie, proofCookie)
		if sessions.settleCalls != 0 {
			t.Fatal("settlement accepted the wrong origin")
		}
		w := browserV3TestHTTP(t, h, "logout/settle", body, http.StatusConflict, scopeCookie)
		if sessions.settleCalls != 1 || sessions.cmd.Proof != nil || len(w.Header().Values("Set-Cookie")) != 0 {
			t.Fatal("settlement must propagate rejection when absent evidence cannot settle the session")
		}
	})
}

type testBrowserV3LogoutSettlement struct {
	testV3SessionUseCases
	settleCalls int
	scope       application.BrowserCookieScope
	cmd         application.BrowserV3LogoutSettlement
	outcome     application.BrowserV3LogoutOutcome
	err         error
}

func (s *testBrowserV3LogoutSettlement) SettleLogout(_ context.Context, scope application.BrowserCookieScope, cmd application.BrowserV3LogoutSettlement) (application.BrowserV3LogoutOutcome, error) {
	s.settleCalls++
	s.scope, s.cmd = scope, cmd
	return s.outcome, s.err
}
