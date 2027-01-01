package httptransport

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

func TestBrowserV3Boundary(t *testing.T) {
	h := &browserV3Cookies{bindings: map[string]string{"auth.localhost": "https://chat.localhost"}}
	for _, test := range []struct {
		name, host, origin, method, path, body string
		status                                 int
	}{
		{"missing origin", "auth.localhost", "", "POST", "status", `{}`, 403},
		{"wrong origin", "auth.localhost", "https://kyc.localhost", "POST", "status", `{}`, 403},
		{"wrong authority", "auth.localhost:443", "https://chat.localhost", "POST", "status", `{}`, 403},
		{"auth mutations absent", "auth.localhost", "https://chat.localhost", "POST", "/api/auth/v3/refresh", `{}`, 404},
		{"malformed object", "auth.localhost", "https://chat.localhost", "POST", "status", `null`, 400},
		{"duplicate keys", "auth.localhost", "https://chat.localhost", "POST", "status", `{"scope_id":"a","scope_id":"b"}`, 400},
		{"unknown fields", "auth.localhost", "https://chat.localhost", "POST", "status", `{"scope_id":"a","scope_secret":"b"}`, 400},
		{"wrong method", "auth.localhost", "https://chat.localhost", "GET", "status", `{}`, 405},
	} {
		t.Run(test.name, func(t *testing.T) {
			path := test.path
			if !strings.HasPrefix(path, "/") {
				path = browserV3CookiePrefix + path
			}
			r := httptest.NewRequest(test.method, "https://"+test.host+path, strings.NewReader(test.body))
			r.Header.Set("Content-Type", "application/json")
			if test.origin != "" {
				r.Header.Set("Origin", test.origin)
			}
			// A forwarded host may not turn a rejected authority into an accepted one.
			r.Header.Set("X-Forwarded-Host", "auth.localhost")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != test.status || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d headers=%v", w.Code, w.Header())
			}
			if test.status == http.StatusForbidden && w.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Fatal("wrong origin or authority received CORS permission")
			}
		})
	}
}

func TestBrowserV3CookiesAreNotForwardedToOtherAuthRoutes(t *testing.T) {
	var received []string
	var receivedAuthorization string
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received = r.Header.Values("Cookie")
		receivedAuthorization = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusNoContent)
	})
	handler := WithBrowserV3Cookies(next, nil, nil, [32]byte{}, nil, nil, nil)
	v3Cookies := strings.Join([]string{
		"__Host-zwei_v3_scope_p_01234567=provisional",
		"__Host-zwei_v3_scope_c_01234567=confirmed",
		"__Host-zwei_v3_refresh_0123456789abcdef0123456789abcdef=proof",
		"__Host-zwei_v3_delete_01234567_0123456789abcdef0123456789abcdef=receipt",
	}, "; ")
	for _, path := range []string{"/api/auth/v2/refresh", "/api/auth/v3x"} {
		t.Run(path, func(t *testing.T) {
			received = nil
			receivedAuthorization = ""
			request := httptest.NewRequest(http.MethodPost, "https://auth.localhost"+path, nil)
			request.Header.Add("Cookie", uniqueRefreshCookieName("legacy")+"=legacy; "+v3Cookies)
			request.Header.Add("Cookie", "theme=dark")
			request.Header.Set("Authorization", "Bearer retained")
			response := httptest.NewRecorder()

			handler.ServeHTTP(response, request)

			if response.Code != http.StatusNoContent {
				t.Fatalf("status=%d, want %d", response.Code, http.StatusNoContent)
			}
			if got, want := strings.Join(received, "; "),
				uniqueRefreshCookieName("legacy")+"=legacy; theme=dark"; got != want {
				t.Fatalf("downstream Cookie header=%q, want %q", got, want)
			}
			if receivedAuthorization != "Bearer retained" {
				t.Fatalf("unrelated Authorization header was not retained: %q", receivedAuthorization)
			}
			if got := strings.Join(request.Header.Values("Cookie"), "; "); !strings.Contains(got, "__Host-zwei_v3_") {
				t.Fatalf("middleware mutated the caller's request headers: %q", got)
			}
		})
	}

	t.Run("malformed cookie header fails closed", func(t *testing.T) {
		received = nil
		request := httptest.NewRequest(http.MethodPost, "https://auth.localhost/api/auth/v2/refresh", nil)
		request.Header.Add("Cookie", uniqueRefreshCookieName("legacy")+"=legacy")
		request.Header.Add("Cookie", `__Host-zwei_v3_refresh="unterminated`)
		response := httptest.NewRecorder()

		handler.ServeHTTP(response, request)

		if response.Code != http.StatusNoContent || len(received) != 0 {
			t.Fatalf("status=%d downstream Cookie=%v, want no cookies on malformed input", response.Code, received)
		}
		if len(request.Header.Values("Cookie")) != 2 {
			t.Fatal("middleware mutated original headers on malformed input")
		}
	})
}

func TestBrowserV3RoutesRetainV3Cookies(t *testing.T) {
	bootstrap := uuid.MustParse("b0b48395-ca89-453d-9f4f-2cbc7e7b5118")
	scope := application.BrowserCookieScope{
		ID: application.BrowserCookieBootstrapSelector(bootstrap), Secret: [32]byte{1},
		Authority: "auth.localhost", Epoch: application.BrowserCookieScopeEpoch,
	}
	ledger := &testBrowserV3Ledger{scope: scope, key: [32]byte{1}, confirmed: true}
	handler := WithBrowserV3Cookies(http.NotFoundHandler(), nil, ledger, [32]byte{1},
		map[string]string{"auth.localhost": "https://chat.localhost"},
		func(context.Context) (bool, error) { return true, nil }, &BrowserV3Runtime{
			Sessions: &application.BrowserV3Sessions{}, Registration: &application.BrowserRegistration{},
			OTP: &application.LoginOTP{}, OTPCrypto: &testV3OTPCrypto{}, ChatOrigin: "https://chat.localhost",
		})
	request := httptest.NewRequest(http.MethodPost, "https://auth.localhost"+browserV3CookiePrefix+"bootstrap",
		strings.NewReader(fmt.Sprintf(`{"bootstrap_id":%q}`, bootstrap)))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "https://chat.localhost")
	request.Header.Set("Cookie", browserV3ConfirmedPrefix+scope.ID.String()+"="+encodeBrowserV3Scope(scope))
	response := httptest.NewRecorder()

	handler.ServeHTTP(response, request)

	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), scope.ID.String()) {
		t.Fatalf("v3 request did not retain its scope cookie: status=%d body=%s", response.Code, response.Body.String())
	}

	t.Run("recovers one confirmed scope when bootstrap storage is missing", func(t *testing.T) {
		freshBootstrap := uuid.MustParse("b43785b0-092b-40ae-9b2b-0f0b3a5db442")
		recoveryRequest := httptest.NewRequest(http.MethodPost, "https://auth.localhost"+browserV3CookiePrefix+"bootstrap",
			strings.NewReader(fmt.Sprintf(`{"bootstrap_id":%q}`, freshBootstrap)))
		recoveryRequest.Header.Set("Content-Type", "application/json")
		recoveryRequest.Header.Set("Origin", "https://chat.localhost")
		recoveryRequest.Header.Set("Cookie", browserV3ConfirmedPrefix+scope.ID.String()+"="+encodeBrowserV3Scope(scope))
		recoveryResponse := httptest.NewRecorder()

		handler.ServeHTTP(recoveryResponse, recoveryRequest)

		var body map[string]any
		if err := json.Unmarshal(recoveryResponse.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if recoveryResponse.Code != http.StatusOK || body["scope_id"] != scope.ID.String() || body["recovered"] != true {
			t.Fatalf("status=%d body=%v, want recovered existing scope", recoveryResponse.Code, body)
		}
		if len(recoveryResponse.Result().Cookies()) != 0 || ledger.bootstrapCalls != 0 {
			t.Fatal("scope recovery must not mint or renew cookie-scope authority")
		}

		other := application.BrowserCookieScope{
			ID: uuid.MustParse("1a9bd0e5-8814-4a56-bcde-895046130e1d"), Secret: [32]byte{9},
			Authority: "auth.localhost", Epoch: application.BrowserCookieScopeEpoch,
		}
		conflictingRequest := httptest.NewRequest(http.MethodPost, "https://auth.localhost"+browserV3CookiePrefix+"bootstrap",
			strings.NewReader(fmt.Sprintf(`{"bootstrap_id":%q}`, freshBootstrap)))
		conflictingRequest.Header.Set("Content-Type", "application/json")
		conflictingRequest.Header.Set("Origin", "https://chat.localhost")
		conflictingRequest.Header.Set("Cookie", strings.Join([]string{
			browserV3ConfirmedPrefix + scope.ID.String() + "=" + encodeBrowserV3Scope(scope),
			browserV3ConfirmedPrefix + other.ID.String() + "=" + encodeBrowserV3Scope(other),
		}, "; "))
		conflictingResponse := httptest.NewRecorder()

		handler.ServeHTTP(conflictingResponse, conflictingRequest)

		var conflict map[string]string
		if err := json.Unmarshal(conflictingResponse.Body.Bytes(), &conflict); err != nil {
			t.Fatal(err)
		}
		if conflictingResponse.Code != http.StatusConflict || conflict["reason"] != "browser_cookie_scope_conflict" {
			t.Fatalf("status=%d body=%v, want explicit fail-closed scope conflict", conflictingResponse.Code, conflict)
		}
		if ledger.bootstrapCalls != 0 {
			t.Fatal("ambiguous scopes must not trigger a new bootstrap")
		}
	})
}

func TestBrowserV3CapacityAndAdmissionUnavailableRemainDistinct(t *testing.T) {
	for _, test := range []struct {
		name   string
		err    error
		want   int
		reason string
	}{
		{"browser cookie slots", application.ErrBrowserCookieCapacity, http.StatusRequestHeaderFieldsTooLarge, "browser_cookie_capacity"},
		{"permanent ledger quota", application.ErrBrowserCookieLedgerCapacity, http.StatusConflict, "browser_cookie_ledger_capacity"},
		{"admission policy unavailable", errors.New("browser cookie admission unavailable"), http.StatusServiceUnavailable, ""},
		{"database failure", errors.New("database timeout"), http.StatusServiceUnavailable, ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			browserV3Error(response, test.err)
			if response.Code != test.want {
				t.Fatalf("status=%d, want %d", response.Code, test.want)
			}
			if test.reason != "" {
				var body map[string]string
				if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
					t.Fatal(err)
				}
				if body["reason"] != test.reason {
					t.Fatalf("reason=%q, want %q", body["reason"], test.reason)
				}
			}
			if response.Header().Get("Retry-After") != "" {
				t.Fatal("capacity response must not request automatic retry")
			}
			if test.want != http.StatusRequestHeaderFieldsTooLarge &&
				strings.Contains(response.Body.String(), test.err.Error()) {
				t.Fatal("infrastructure error leaked in response")
			}
		})
	}
}

func TestBrowserV3LedgerLifecycle(t *testing.T) {
	bootstrap := uuid.MustParse("b0b48395-ca89-453d-9f4f-2cbc7e7b5118")
	id := application.BrowserCookieBootstrapSelector(bootstrap)
	scope := application.BrowserCookieScope{ID: id, Secret: [32]byte{1, 2, 3}, Authority: "auth.localhost", Epoch: 3}
	bootstrapKey := [32]byte{4, 5, 6}
	refreshKey := [32]byte{7, 8, 9}
	refreshToken := browserV3Encoding.EncodeToString(refreshKey[:])
	refreshHash := sha256.Sum256([]byte(refreshToken))
	proof := application.BrowserCookieProof{Name: browserV3ProofPrefix + hex.EncodeToString(refreshHash[:16]), Hash: refreshHash}
	receipt := [32]byte{10, 11, 12}
	store := &testBrowserV3Ledger{
		scope: scope, bootstrap: bootstrap, key: bootstrapKey, proof: proof, receipt: receipt,
	}
	h := &browserV3Cookies{
		bindings: map[string]string{"auth.localhost": "https://chat.localhost"}, key: bootstrapKey, ledger: store,
		active: func(context.Context) (bool, error) { return true, nil },
	}
	call := func(op, body string, status int, headers ...string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "https://auth.localhost"+browserV3CookiePrefix+op, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json; charset=utf-8")
		r.Header.Set("Origin", "https://chat.localhost")
		for _, line := range headers {
			r.Header.Add("Cookie", line)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("Access-Control-Allow-Credentials") != "true" || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s status=%d headers=%v body=%s", op, w.Code, w.Header(), w.Body)
		}
		for _, secret := range []string{bootstrap.String(), browserV3Encoding.EncodeToString(scope.Secret[:]), refreshToken, browserV3Encoding.EncodeToString(receipt[:])} {
			if strings.Contains(w.Body.String(), secret) {
				t.Fatalf("%s returned a capability in JSON", op)
			}
		}
		return w
	}
	bootstrapBody := fmt.Sprintf(`{"bootstrap_id":%q}`, bootstrap)
	scopedBody := fmt.Sprintf(`{"scope_id":%q}`, id)
	proofBody := fmt.Sprintf(`{"scope_id":%q,"cookie_name":%q}`, id, proof.Name)
	response := call("bootstrap", bootstrapBody, 409, proof.Name+"="+refreshToken)
	if len(response.Result().Cookies()) != 0 || store.bootstrapCalls != 0 {
		t.Fatal("proof without scope must not cause reprovisioning")
	}
	response = call("bootstrap", bootstrapBody, 200)
	cookies := response.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != browserV3ProvisionalPrefix+id.String() || cookies[0].Expires.IsZero() ||
		!cookies[0].HttpOnly || !cookies[0].Secure || cookies[0].Domain != "" || cookies[0].Path != "/" ||
		cookies[0].SameSite != http.SameSiteNoneMode {
		t.Fatal("scope must be a host-only credential")
	}
	var result map[string]string
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || len(result) != 1 || result["scope_id"] != id.String() {
		t.Fatal("bootstrap must expose only the separate selector")
	}
	provisionalCookie := cookies[0].Name + "=" + cookies[0].Value
	response = call("bootstrap", bootstrapBody, 200, provisionalCookie)
	if len(response.Result().Cookies()) != 0 || store.confirmed {
		t.Fatal("retry must not overwrite an echoed scope or implicitly confirm it")
	}
	call("confirm", scopedBody, 401)
	call("confirm", `{"scope_id":"b0b48395-ca89-453d-9f4f-2cbc7e7b5118"}`, 409, provisionalCookie)
	call("status", scopedBody, 401, provisionalCookie)
	response = call("confirm", scopedBody, 204, provisionalCookie)
	cookies = response.Result().Cookies()
	if len(cookies) != 2 || cookies[0].Name != browserV3ConfirmedPrefix+id.String() || cookies[0].MaxAge <= 0 ||
		cookies[1].Name != browserV3ProvisionalPrefix+id.String() || cookies[1].MaxAge != -1 {
		t.Fatal("confirmation must promote to a distinct name and clear only the exact provisional cookie")
	}
	scopeCookie := cookies[0].Name + "=" + cookies[0].Value
	if response := call("confirm", scopedBody, 204, scopeCookie, provisionalCookie); len(response.Result().Cookies()) != 0 {
		t.Fatal("an already-confirmed scope must not be reissued")
	}
	response = call("status", scopedBody, 200, scopeCookie)
	if response.Body.String() != "{\"deleting\":0,\"observed\":0,\"pending\":2,\"unseen\":1}\n" {
		t.Fatalf("status returned non-aggregate data: %s", response.Body)
	}

	proofCookie := proof.Name + "=" + refreshToken
	call("retire/recover", scopedBody, 401, proofCookie)
	call("retire/recover", scopedBody, 409, scopeCookie, proofCookie)
	call("retire/recover", scopedBody, 409, scopeCookie, proofCookie, browserV3ConfirmedPrefix+uuid.NewString()+"=invalid")
	if store.prepared || store.retired {
		t.Fatal("unobserved or ambiguous cookie was changed")
	}
	call("observe", proofBody, 409, scopeCookie)
	call("observe", proofBody, 409, scopeCookie, proof.Name+"="+browserV3Encoding.EncodeToString(receipt[:]))
	call("observe", proofBody, 200, scopeCookie, proofCookie)
	reserveBody := fmt.Sprintf(`{"scope_id":%q,"request_id":%q,"browser_id":%q,"generation":%q,"purpose":"rotation","cookie_name":%q}`, id, bootstrap, id, bootstrap, proof.Name)
	call("reserve", reserveBody, 409, scopeCookie)
	response = call("reserve", reserveBody, 201, scopeCookie, proofCookie)
	if len(response.Result().Cookies()) != 0 || store.reserved.PriorProofHash != refreshHash ||
		store.reserved.Browser != id || store.reserved.Generation != bootstrap || store.reserved.ID != bootstrap {
		t.Fatal("reservation did not bind the exact presented proof and explicit selectors")
	}

	t.Run("capacity evidence stays internal", func(t *testing.T) {
		var logs strings.Builder
		previous := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
		defer slog.SetDefault(previous)
		store.reserveErr = &application.BrowserCookieCapacityReport{Protected: 1, Missing: 15}
		defer func() { store.reserveErr = nil }()
		w := call("reserve", reserveBody, 431, scopeCookie, proofCookie, "unrelated=private-marker")
		if store.reserved.Evidence == nil || !store.reserved.Evidence.Contains(proof) {
			t.Fatal("exact presented proof missing from diagnostic evidence")
		}
		var body map[string]any
		if json.Unmarshal(w.Body.Bytes(), &body) != nil || len(body) != 3 ||
			body["reason"] != "browser_cookie_capacity" || body["error"] != "browser cookie capacity" ||
			body["recovery_available"] != true {
			t.Fatal("capacity response changed or exposed internal counters")
		}
		for _, secret := range []string{proof.Name, refreshToken, id.String(), bootstrap.String(),
			browserV3Encoding.EncodeToString(scope.Secret[:]), "private-marker", hex.EncodeToString(refreshHash[:])} {
			if strings.Contains(logs.String(), secret) {
				t.Fatal("sensitive value in capacity diagnostics")
			}
		}
		if !strings.Contains(logs.String(), `"protected":1`) || !strings.Contains(logs.String(), `"observed_missing":15`) {
			t.Fatal("missing protected and absent proof counts")
		}
	})

	fullReceipts := []string{scopeCookie, proofCookie}
	for i := range 15 {
		key := [32]byte{byte(i + 1)}
		token := browserV3Encoding.EncodeToString(key[:])
		hash := sha256.Sum256([]byte(token))
		fullReceipts = append(fullReceipts, browserV3ProofPrefix+hex.EncodeToString(hash[:16])+"="+token)
	}
	for i := range 16 {
		fullReceipts = append(fullReceipts, fmt.Sprintf("%s%s_%032x=%s", browserV3ReceiptPrefix, id, i, browserV3Encoding.EncodeToString(receipt[:])))
	}
	// A confirmed scope, sixteen proofs and sixteen deletion receipts must
	// fit the existing header budget, even with split Cookie fields.
	call("status", scopedBody, 200, strings.Join(fullReceipts, "; "))
	response = call("retire", proofBody, 431, fullReceipts...)
	if len(response.Result().Cookies()) != 0 || store.prepared {
		t.Fatal("full receipt jar must reject another handoff before mutation")
	}
	response = call("retire", proofBody, 200, fullReceipts[:len(fullReceipts)-1]...)
	cookies = response.Result().Cookies()
	if len(cookies) != 2 || cookies[0].Name != proof.Name || cookies[0].MaxAge != -1 ||
		cookies[1].Name != browserV3ReceiptName(id.String(), proof.Name) || cookies[1].MaxAge != browserV3ReceiptMaxAge {
		t.Fatal("retirement must clear only the exact proof and set its receipt")
	}
	for _, cookie := range cookies {
		if !cookie.HttpOnly || !cookie.Secure || cookie.Domain != "" || cookie.Path != "/" ||
			cookie.SameSite != http.SameSiteNoneMode {
			t.Fatal("retirement and receipt must retain the exact cookie scope")
		}
	}
	receiptCookie := cookies[1].Name + "=" + cookies[1].Value
	store.prepared = false
	saturated := []string{scopeCookie}
	for i := range browserV3ReceiptLimit {
		saturated = append(saturated, fmt.Sprintf("%s%s_%032x=invalid", browserV3ReceiptPrefix, id, i))
	}
	before := store.missingCalls
	call("retire/recover", scopedBody, 409, saturated...)
	if store.missingCalls != before {
		t.Fatal("full receipt jar must block missing-proof preparation")
	}
	response = call("retire/recover", scopedBody, 204, scopeCookie)
	missing := response.Result().Cookies()
	if !store.prepared || store.retired || len(missing) != 2 || response.Body.Len() != 0 ||
		missing[0].Name != proof.Name || missing[0].MaxAge != -1 || missing[1].Name != cookies[1].Name ||
		!missing[1].HttpOnly || !missing[1].Secure || missing[1].Path != "/" || missing[1].Domain != "" {
		t.Fatal("missing proof must use a separate secure receipt handoff")
	}
	store.prepared = false
	response = call("retire/recover", scopedBody, 204, scopeCookie, proofCookie)
	recovered := response.Result().Cookies()
	if !store.prepared || store.retired || len(recovered) != 2 || recovered[0].Name != proof.Name ||
		recovered[0].MaxAge != -1 || recovered[1].Name != cookies[1].Name || response.Body.Len() != 0 {
		t.Fatal("recovery must use exact deletion and wait for an independent cookie echo")
	}
	call("retire/recover", scopedBody, 409, scopeCookie, receiptCookie, proofCookie)
	call("retire/confirm", proofBody, 409, scopeCookie)
	call("retire/confirm", proofBody, 409, scopeCookie, receiptCookie, proof.Name+"=malformed")
	call("retire/confirm", proofBody, 400, scopeCookie, receiptCookie, "not-a-pair")
	call("retire/confirm", proofBody, 400, scopeCookie, receiptCookie, receiptCookie)
	call("retire/confirm", proofBody, 400, scopeCookie, receiptCookie, "theme="+strings.Repeat("x", maxCookieHeaderBytes))
	if store.retired {
		t.Fatal("unconfirmed or incomplete retirement refunded a debit")
	}
	response = call("retire/recover", scopedBody, 204, scopeCookie, receiptCookie, "theme=dark")
	if !store.retired || len(response.Result().Cookies()) != 1 || response.Result().Cookies()[0].Name != cookies[1].Name {
		t.Fatal("recovery did not acknowledge the exact echoed receipt")
	}
	store.retired = false
	response = call("retire/confirm", proofBody, 204, scopeCookie, receiptCookie, "theme=dark")
	if !store.retired || len(response.Result().Cookies()) != 1 || response.Result().Cookies()[0].Name != cookies[1].Name ||
		response.Result().Cookies()[0].MaxAge != -1 {
		t.Fatal("successful confirmation must revoke only the used receipt")
	}
}

func TestBrowserV3RegisteredRoutesAndPreflight(t *testing.T) {
	bindings := map[string]string{"auth.localhost": "https://chat.localhost"}
	legacy := runtime.WithCORS(http.NotFoundHandler(), map[string]struct{}{"https://kyc.localhost": {}})
	// No configured ledger means even an origin allowed by v2 cannot get
	// credentialed preflight or a successful mutation response.
	disabled := WithBrowserV3Cookies(legacy, nil, nil, [32]byte{}, nil, nil, nil)
	active := WithBrowserV3Cookies(legacy, nil, &testBrowserV3Ledger{}, [32]byte{1}, bindings,
		func(context.Context) (bool, error) { return false, nil }, nil)
	call := func(h http.Handler, method, path, origin, headers string, status int, allow bool) {
		t.Helper()
		r := httptest.NewRequest(method, "https://auth.localhost"+path, strings.NewReader(`{"scope_id":"s"}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", origin)
		if method == http.MethodOptions {
			r.Header.Set("Access-Control-Request-Method", http.MethodPost)
			r.Header.Set("Access-Control-Request-Headers", headers)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status || (w.Header().Get("Access-Control-Allow-Methods") == "POST") != allow ||
			w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s: code=%d headers=%v", method, path, w.Code, w.Header())
		}
	}
	call(disabled, "OPTIONS", browserV3CookiePrefix+"status", "https://kyc.localhost", "content-type", 404, false)
	call(active, "OPTIONS", browserV3CookiePrefix+"status", "https://kyc.localhost", "content-type", 403, false)
	call(active, "OPTIONS", browserV3CookiePrefix+"status", "https://chat.localhost", "content-type, authorization", 403, false)
	call(active, "OPTIONS", browserV3CookiePrefix+"status", "https://chat.localhost", "content-type", 204, true)
	call(active, "POST", browserV3CookiePrefix+"status", "https://chat.localhost", "", 503, false)
	for _, route := range []string{"login", "refresh", "continue", "logout", "logout/retry", "discovery", "register", "activate/setup", "login/code/verify"} {
		call(active, "POST", browserV3Prefix+route, "https://chat.localhost", "", 404, false)
		call(active, "OPTIONS", browserV3Prefix+route, "https://chat.localhost", "content-type", 404, false)
	}
}

func TestBrowserV3ConfiguredRuntimeRequiresActiveEpoch(t *testing.T) {
	const origin = "https://chat.localhost"
	bindings := map[string]string{"auth.localhost": origin}
	runtime := &BrowserV3Runtime{
		Sessions: &application.BrowserV3Sessions{}, Registration: &application.BrowserRegistration{},
		OTP: &application.LoginOTP{}, OTPCrypto: &testV3OTPCrypto{}, ChatOrigin: origin,
	}
	active := false
	h := WithBrowserV3Cookies(http.NotFoundHandler(), nil, &testNamedScopeLedger{}, [32]byte{1}, bindings,
		func(context.Context) (bool, error) { return active, nil }, runtime)
	r := browserV3TestHTTP(t, h, "readiness", `{}`, 200)
	if r.Body.String() != "{\"ready\":false}\n" {
		t.Fatal("configured v3 must not be ready before cutover")
	}
	login := `{"scope_id":"b0b48395-ca89-453d-9f4f-2cbc7e7b5118","request_id":"b0b48395-ca89-453d-9f4f-2cbc7e7b5118",` +
		`"browser_id":"b0b48395-ca89-453d-9f4f-2cbc7e7b5118","generation":"b0b48395-ca89-453d-9f4f-2cbc7e7b5118",` +
		`"email":"user@example.test","password":"testing-password","device_id":"test-device"}`
	browserV3TestHTTP(t, h, "login", login, 503)
	active = true
	r = browserV3TestHTTP(t, h, "readiness", `{}`, 200)
	if r.Body.String() != "{\"ready\":true}\n" {
		t.Fatal("complete configuration on epoch 3 did not report readiness")
	}
	browserV3TestHTTP(t, h, "login", login, 401) // reachable but no confirmed proof
}

type testBrowserV3Ledger struct {
	application.BrowserCookieLedger
	scope          application.BrowserCookieScope
	bootstrap      uuid.UUID
	key            [32]byte
	proof          application.BrowserCookieProof
	receipt        [32]byte
	confirmed      bool
	observed       bool
	prepared       bool
	missingCalls   int
	retired        bool
	bootstrapCalls int
	reserved       application.BrowserCookieRequest
	reserveErr     error
}

func (s *testBrowserV3Ledger) BootstrapBrowserCookieScopeWithDisposition(_ context.Context, key [32]byte, bootstrap uuid.UUID, authority string, epoch int16) (application.BrowserCookieBootstrap, error) {
	s.bootstrapCalls++
	if key != s.key || bootstrap != s.bootstrap || authority != s.scope.Authority || epoch != s.scope.Epoch {
		return application.BrowserCookieBootstrap{}, application.ErrInvalidInput
	}
	return application.BrowserCookieBootstrap{Disposition: application.BrowserCookieBootstrapProvisional, Scope: s.scope, Deadline: time.Now().Add(5 * time.Minute)}, nil
}

func (s *testBrowserV3Ledger) ConfirmBrowserCookieScope(_ context.Context, scope application.BrowserCookieScope) error {
	if scope != s.scope {
		return application.ErrBrowserCookieScope
	}
	s.confirmed = true
	return nil
}

func (s *testBrowserV3Ledger) BrowserCookieScopeStatus(_ context.Context, scope application.BrowserCookieScope) (application.BrowserCookieStatus, error) {
	if scope != s.scope || !s.confirmed {
		return application.BrowserCookieStatus{}, application.ErrBrowserCookieScope
	}
	return application.BrowserCookieStatus{Pending: 2, Unseen: 1}, nil
}

func (s *testBrowserV3Ledger) ObserveBrowserCookie(_ context.Context, scope application.BrowserCookieScope, proof application.BrowserCookieProof) (bool, error) {
	if scope != s.scope || proof != s.proof {
		return false, application.ErrInvalidInput
	}
	s.observed = true
	return true, nil
}

func (s *testBrowserV3Ledger) ReserveBrowserCookie(_ context.Context, scope application.BrowserCookieScope, request application.BrowserCookieRequest) (time.Time, error) {
	if scope != s.scope || !s.confirmed {
		return time.Time{}, application.ErrBrowserCookieScope
	}
	s.reserved = request
	return time.Unix(1, 0), s.reserveErr
}

func (s *testBrowserV3Ledger) PrepareMissingBrowserCookieDeletion(ctx context.Context, scope application.BrowserCookieScope, snapshot application.BrowserCookieSnapshot, receipts []string) (application.BrowserCookieDeletion, error) {
	s.missingCalls++
	if !snapshot.Valid() || snapshot.Contains(s.proof.Name) || len(receipts) != 0 {
		return application.BrowserCookieDeletion{}, application.ErrBrowserCookieReservation
	}
	return s.PrepareBrowserCookieDeletion(ctx, scope, s.proof)
}

func (s *testBrowserV3Ledger) PrepareBrowserCookieDeletion(_ context.Context, scope application.BrowserCookieScope, proof application.BrowserCookieProof) (application.BrowserCookieDeletion, error) {
	if scope != s.scope || proof != s.proof || !s.observed {
		return application.BrowserCookieDeletion{}, application.ErrBrowserCookieReservation
	}
	s.prepared = true
	return application.BrowserCookieDeletion{Name: proof.Name, Key: s.receipt, Deadline: time.Unix(1, 0)}, nil
}

func (s *testBrowserV3Ledger) ConfirmBrowserCookieDeletion(_ context.Context, scope application.BrowserCookieScope, name string, receipt [32]byte, snapshot application.BrowserCookieSnapshot) error {
	if scope != s.scope || name != s.proof.Name || receipt != s.receipt || snapshot.Contains(name) ||
		!snapshot.Contains(browserV3ConfirmedPrefix+scope.ID.String()) || !snapshot.Contains(browserV3ReceiptName(scope.ID.String(), name)) || !snapshot.Contains("theme") {
		return application.ErrInvalidInput
	}
	s.retired = true
	return nil
}
