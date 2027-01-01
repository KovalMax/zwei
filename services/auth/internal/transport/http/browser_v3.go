package httptransport

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
)

const (
	browserV3Root         = "/api/auth/v3"
	browserV3Prefix       = browserV3Root + "/"
	browserV3CookiePrefix = browserV3Prefix + "cookies/"
	browserV3MaxJSON      = 2048
)

type BrowserV3Runtime struct {
	Sessions     *application.BrowserV3Sessions
	Registration *application.BrowserRegistration
	OTP          *application.LoginOTP
	OTPCrypto    application.LoginOTPCrypto
	ChatOrigin   string
}

// WithBrowserV3Cookies handles the prefix outside the shared CORS wrapper
// so its generic OPTIONS response cannot grant a wrong-authority route.
// A production session composition is given only after operator readiness;
// all operations still require the authoritative database epoch.
func WithBrowserV3Cookies(next http.Handler, base *Handler, ledger application.BrowserCookieLedger, key [32]byte, bindings map[string]string, active func(context.Context) (bool, error), config *BrowserV3Runtime) http.Handler {
	h := &browserV3Cookies{base: base, ledger: ledger, key: key, bindings: bindings, active: active}
	if config != nil && config.Sessions != nil && config.Registration != nil && config.OTP != nil &&
		config.OTPCrypto != nil && config.ChatOrigin != "" && active != nil && ledger != nil && key != [32]byte{} {
		h.sessions, h.registration = config.Sessions, config.Registration
		h.otpOrigin, h.enrollmentOrigin = config.ChatOrigin, config.ChatOrigin
		h.otpCrypto, h.otpRequester = config.OTPCrypto, config.OTP
		h.readiness = active
	} else {
		h.active = nil
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != browserV3Root && !strings.HasPrefix(r.URL.Path, browserV3Prefix) {
			filtered := withoutBrowserV3Cookies(r)
			next.ServeHTTP(w, filtered)
			r.Pattern = filtered.Pattern
			return
		}
		if len(bindings) == 0 {
			w.Header().Set("Cache-Control", "no-store")
			errorJSON(w, http.StatusNotFound, "route not found")
			return
		}
		h.ServeHTTP(w, r)
	})
}

type browserV3Cookies struct {
	base             *Handler
	ledger           application.BrowserCookieLedger
	key              [32]byte
	bindings         map[string]string // exact request HTTPS authority -> exact browser origin
	active           func(context.Context) (bool, error)
	sessions         browserV3SessionUseCases
	registration     browserV3PendingRegistration
	readiness        func(context.Context) (bool, error)
	enrollmentOrigin string
	otpOrigin        string
	otpCrypto        application.LoginOTPCrypto
	otpRequester     browserV3OTPRequester
}

type browserV3Operation struct {
	required string
	optional string
	run      func(http.ResponseWriter, *http.Request, map[string]string, browserV3CookieJar)
}

func (h *browserV3Cookies) operation(path string) browserV3Operation {
	switch path {
	case browserV3CookiePrefix + "bootstrap":
		return browserV3Operation{required: "bootstrap_id", run: h.bootstrap}
	case browserV3CookiePrefix + "confirm":
		return browserV3Operation{required: "scope_id", run: h.confirm}
	case browserV3CookiePrefix + "observe":
		return browserV3Operation{required: "scope_id cookie_name", run: h.observe}
	case browserV3CookiePrefix + "reserve":
		return browserV3Operation{required: "scope_id request_id purpose browser_id generation", optional: "cookie_name", run: h.reserve}
	case browserV3CookiePrefix + "status":
		return browserV3Operation{required: "scope_id", run: h.status}
	case browserV3CookiePrefix + "retire":
		return browserV3Operation{required: "scope_id cookie_name", run: h.retire}
	case browserV3CookiePrefix + "retire/confirm":
		return browserV3Operation{required: "scope_id cookie_name", run: h.confirmRetirement}
	case browserV3CookiePrefix + "retire/recover":
		return browserV3Operation{required: "scope_id", run: h.recoverRetirement}
	case browserV3CookiePrefix + "scope/conflict":
		return browserV3Operation{required: "scope_id discard_scope_id", run: h.recoverScopeConflict}
	case browserV3CookiePrefix + "retire/expired":
		return browserV3Operation{required: "scope_id cookie_name", run: h.recoverExpiredProof}
	case browserV3CookiePrefix + "request/status":
		return browserV3Operation{required: "scope_id request_id purpose browser_id generation", run: h.browserV3RequestStatus}
	case browserV3Prefix + "readiness":
		return browserV3Operation{run: func(w http.ResponseWriter, r *http.Request, _ map[string]string, _ browserV3CookieJar) {
			ready := false
			if h.readiness != nil {
				active, err := h.readiness(r.Context())
				if err != nil {
					slog.ErrorContext(r.Context(), "browser readiness lookup failed")
				}
				ready = err == nil && active
			}
			runtime.WriteJSON(w, http.StatusOK, map[string]bool{"ready": ready})
		}}
	default:
		return h.sessionOperation(path)
	}
}

func (h *browserV3Cookies) recoverExpiredProof(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		recovery, ready := h.ledger.(interface {
			RecoverExpiredBrowserV3Proof(context.Context, application.BrowserCookieScope, string, application.BrowserCookieSnapshot) error
		})
		if !ready {
			return application.ErrBrowserV3Inactive
		}
		name := fields["cookie_name"]
		if !application.ValidBrowserV3ProofName(name) || jar.contains(name) {
			return application.ErrBrowserCookieReservation
		}
		if err := recovery.RecoverExpiredBrowserV3Proof(r.Context(), scope, name, jar.snapshot); err != nil {
			return err
		}
		w.WriteHeader(http.StatusNoContent)
		return nil
	})
}

func (h *browserV3Cookies) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	op := h.operation(r.URL.EscapedPath())
	if op.run == nil {
		errorJSON(w, http.StatusNotFound, "route not found")
		return
	}
	// operation accepts only exact, static paths.
	r.Pattern = r.URL.EscapedPath()
	w.Header().Add("Vary", "Origin")
	origin, allowed := h.bindings[r.Host]
	origins := r.Header.Values("Origin")
	if !allowed || origin == "" || len(origins) != 1 || origins[0] != origin {
		logCookieReason(w, "origin_rejected")
		errorJSON(w, http.StatusForbidden, "browser origin not allowed")
		return
	}
	if h.base != nil && !h.base.authHostAllowed(w, r) {
		return
	}
	w.Header().Set("Access-Control-Allow-Origin", origin)
	w.Header().Set("Access-Control-Allow-Credentials", "true")
	if r.Method == http.MethodOptions {
		browserV3Preflight(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST, OPTIONS")
		errorJSON(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if r.URL.RawQuery != "" || r.URL.ForceQuery {
		browserV3Error(w, application.ErrInvalidInput)
		return
	}
	body, ok := browserV3JSON(w, r, op.required, op.optional)
	if !ok {
		return
	}
	jar, err := parseBrowserV3Cookies(r)
	if err != nil {
		browserV3Error(w, err)
		return
	}
	if r.URL.Path == browserV3Prefix+"readiness" {
		op.run(w, r, body, jar)
		return
	}
	if h.active == nil || h.ledger == nil || h.key == [32]byte{} {
		errorJSON(w, http.StatusServiceUnavailable, "browser cookie ledger unavailable")
		return
	}
	active, err := h.active(r.Context())
	if err != nil || !active {
		errorJSON(w, http.StatusServiceUnavailable, "browser cookie ledger unavailable")
		return
	}
	op.run(w, r, body, jar)
}

func browserV3Preflight(w http.ResponseWriter, r *http.Request) {
	w.Header().Add("Vary", "Access-Control-Request-Method, Access-Control-Request-Headers")
	method, headers := r.Header.Values("Access-Control-Request-Method"), r.Header.Values("Access-Control-Request-Headers")
	if r.URL.RawQuery != "" || r.URL.ForceQuery || len(method) != 1 || method[0] != http.MethodPost ||
		len(headers) != 1 || !strings.EqualFold(headers[0], "Content-Type") {
		errorJSON(w, http.StatusForbidden, "preflight not allowed")
		return
	}
	w.Header().Set("Access-Control-Allow-Methods", "POST")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
	w.WriteHeader(http.StatusNoContent)
}

// All lifecycle commands are flat objects of exact, non-duplicate string
// fields. Do not silently normalize case or accept a second value.
func browserV3JSON(w http.ResponseWriter, r *http.Request, required, optional string) (map[string]string, bool) {
	contentTypes := r.Header.Values("Content-Type")
	if len(contentTypes) != 1 || len(contentTypes[0]) > 128 || len(r.Header.Values("Content-Encoding")) != 0 {
		errorJSON(w, http.StatusUnsupportedMediaType, "JSON required")
		return nil, false
	}
	media, params, err := mime.ParseMediaType(contentTypes[0])
	if err != nil || media != "application/json" || (len(params) != 0 &&
		(len(params) != 1 || !strings.EqualFold(params["charset"], "utf-8"))) {
		errorJSON(w, http.StatusUnsupportedMediaType, "JSON required")
		return nil, false
	}
	body := http.MaxBytesReader(w, r.Body, browserV3MaxJSON)
	defer body.Close()
	d := json.NewDecoder(body)
	fields, err := decodeBrowserV3Fields(d, strings.Fields(required), strings.Fields(optional))
	if err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			errorJSON(w, http.StatusRequestEntityTooLarge, "request too large")
		} else {
			browserV3Error(w, application.ErrInvalidInput)
		}
		return nil, false
	}
	return fields, true
}

func decodeBrowserV3Fields(d *json.Decoder, required, optional []string) (map[string]string, error) {
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		if err != nil {
			return nil, err
		}
		return nil, application.ErrInvalidInput
	}
	allowed := make(map[string]bool)
	for _, field := range required {
		allowed[field] = true
	}
	for _, field := range optional {
		allowed[field] = true
	}
	fields := make(map[string]string)
	for d.More() {
		tok, err := d.Token()
		if err != nil {
			return nil, err
		}
		key, ok := tok.(string)
		if !ok || !allowed[key] {
			return nil, application.ErrInvalidInput
		}
		delete(allowed, key)
		tok, err = d.Token()
		if err != nil {
			return nil, err
		}
		value, ok := tok.(string)
		if !ok || (value == "" && key != "code" && key != "device_name") || len(value) > browserV3FieldLimit(key) {
			return nil, application.ErrInvalidInput
		}
		fields[key] = value
	}
	if _, err := d.Token(); err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		if err != nil {
			return nil, err
		}
		return nil, application.ErrInvalidInput
	}
	for _, field := range required {
		if _, present := fields[field]; !present {
			return nil, application.ErrInvalidInput
		}
	}
	return fields, nil
}

func browserV3FieldLimit(key string) int {
	switch key {
	case "scope_id", "discard_scope_id", "bootstrap_id", "request_id", "browser_id", "generation", "subject":
		return 36
	case "email":
		return 180
	case "password":
		return 72
	default:
		return 128
	}
}

func (h *browserV3Cookies) recoverScopeConflict(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	recovery, ready := h.ledger.(interface {
		AbandonDormantBrowserV3Scope(context.Context, application.BrowserCookieScope, application.BrowserCookieScope) error
	})
	if !ready {
		browserV3Error(w, application.ErrBrowserV3Inactive)
		return
	}
	keep, err := jar.exactScope(r.Host, fields["scope_id"], browserV3ConfirmedPrefix)
	if err != nil {
		browserV3Error(w, err)
		return
	}
	drop, err := jar.exactScope(r.Host, fields["discard_scope_id"], browserV3ConfirmedPrefix)
	if err != nil {
		browserV3Error(w, err)
		return
	}
	if keep.ID == drop.ID {
		browserV3Error(w, application.ErrInvalidInput)
		return
	}
	if err := recovery.AbandonDormantBrowserV3Scope(r.Context(), keep, drop); err != nil {
		browserV3Error(w, err)
		return
	}
	writeBrowserV3Cookie(w, browserV3ConfirmedPrefix+drop.ID.String(), "", -1)
	writeBrowserV3Cookie(w, browserV3ProvisionalPrefix+drop.ID.String(), "", -1)
	w.WriteHeader(http.StatusNoContent)
}

func (h *browserV3Cookies) bootstrap(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	bootstrap, ok := browserV3UUID(fields["bootstrap_id"])
	if !ok || bootstrap.Version() != 4 || bootstrap.Variant() != uuid.RFC4122 {
		browserV3Error(w, application.ErrInvalidInput)
		return
	}
	selector := application.BrowserCookieBootstrapSelector(bootstrap)
	id := selector.String()
	provisional, confirmed := browserV3ProvisionalPrefix+id, browserV3ConfirmedPrefix+id
	confirmedScopes, validScopes := jar.confirmedScopeSelectors()
	if !validScopes || len(confirmedScopes) > 1 {
		browserV3ScopeConflictError(w)
		return
	}
	if len(confirmedScopes) == 1 && confirmedScopes[0] != id {
		existingID := confirmedScopes[0]
		if jar.hasProvisionalScopeOtherThan(existingID) {
			browserV3ScopeConflictError(w)
			return
		}
		if _, err := jar.exactScope(r.Host, existingID, browserV3ConfirmedPrefix); err != nil {
			browserV3ScopeConflictError(w)
			return
		}
		runtime.WriteJSON(w, http.StatusOK, map[string]any{"scope_id": existingID, "recovered": true})
		return
	}
	if jar.contains(confirmed) {
		// Do not reissue or renew a confirmed capability from bootstrap.
		if _, err := jar.scope(r.Host, id, browserV3ConfirmedPrefix); err != nil {
			browserV3ScopeConflictError(w)
			return
		}
		runtime.WriteJSON(w, http.StatusOK, map[string]string{"scope_id": id})
		return
	}
	if !jar.contains(provisional) && (jar.hasProvisionalScopeOtherThan(id) || jar.hasPriorScopeEvidence()) {
		// If the scope cookie was lost while proofs or receipts survived,
		// a fresh scope would silently forget the old jar's charged cookies.
		browserV3ScopeConflictError(w)
		return
	}
	result, err := h.ledger.BootstrapBrowserCookieScopeWithDisposition(r.Context(), h.key, bootstrap, r.Host, application.BrowserCookieScopeEpoch)
	if err != nil {
		browserV3Error(w, err)
		return
	}
	switch result.Disposition {
	case application.BrowserCookieBootstrapProvisional:
		scope := result.Scope
		if scope.ID != selector || scope.Secret == [32]byte{} || scope.Authority != r.Host || scope.Epoch != application.BrowserCookieScopeEpoch {
			browserV3Error(w, errors.New("invalid provisional scope"))
			return
		}
		expiry := result.Deadline.UTC().Truncate(time.Second)
		if !expiry.After(time.Now()) {
			writeBrowserV3Cookie(w, provisional, "", -1)
			runtime.WriteJSON(w, http.StatusConflict, map[string]string{"error": "bootstrap expired", "reason": "scope_bootstrap_expired"})
			return
		}
		if jar.contains(provisional) {
			// A repeated echo cannot replace even the provisional proof.
			if seen, err := jar.scope(r.Host, id, browserV3ProvisionalPrefix); err != nil || seen != scope {
				browserV3Error(w, application.ErrBrowserCookieScope)
				return
			}
		} else {
			writeBrowserV3CookieExpiry(w, provisional, encodeBrowserV3Scope(scope), 0, expiry)
		}
		runtime.WriteJSON(w, http.StatusOK, map[string]string{"scope_id": id})
	case application.BrowserCookieBootstrapProofRequired:
		runtime.WriteJSON(w, http.StatusConflict, map[string]string{"error": "scope proof required", "reason": "scope_proof_required"})
	case application.BrowserCookieBootstrapExpired:
		if jar.contains(provisional) {
			writeBrowserV3Cookie(w, provisional, "", -1)
		}
		runtime.WriteJSON(w, http.StatusConflict, map[string]string{"error": "bootstrap expired", "reason": "scope_bootstrap_expired"})
	default:
		browserV3Error(w, errors.New("invalid bootstrap disposition"))
	}
}

func (h *browserV3Cookies) confirm(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	id := fields["scope_id"]
	confirmed := browserV3ConfirmedPrefix + id
	hasConfirmed := jar.contains(confirmed)
	prefix := browserV3ProvisionalPrefix
	if hasConfirmed {
		prefix = browserV3ConfirmedPrefix
	} else if jar.hasProvisionalScopeOtherThan(id) || jar.hasPriorScopeEvidence() {
		browserV3ScopeConflictError(w)
		return
	}
	scope, err := jar.scope(r.Host, id, prefix)
	if err == nil {
		err = h.ledger.ConfirmBrowserCookieScope(r.Context(), scope)
	}
	if err != nil {
		browserV3Error(w, err)
		return
	}
	if !hasConfirmed {
		writeBrowserV3Cookie(w, confirmed, encodeBrowserV3Scope(scope), browserV3ScopeMaxAge)
		writeBrowserV3Cookie(w, browserV3ProvisionalPrefix+id, "", -1)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *browserV3Cookies) observe(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		proof, err := jar.proof(fields["cookie_name"])
		if err != nil {
			return err
		}
		observed, err := h.ledger.ObserveBrowserCookie(r.Context(), scope, proof)
		if err != nil {
			return err
		}
		runtime.WriteJSON(w, http.StatusOK, map[string]bool{"newly_observed": observed})
		return nil
	})
}

func (h *browserV3Cookies) reserve(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		id, validID := browserV3UUID(fields["request_id"])
		browser, validBrowser := browserV3UUID(fields["browser_id"])
		generation, validGeneration := browserV3UUID(fields["generation"])
		if !validID || !validBrowser || !validGeneration {
			return application.ErrInvalidInput
		}
		cmd := application.BrowserCookieRequest{ID: id, Browser: browser, Generation: generation, Purpose: application.BrowserCookiePurpose(fields["purpose"])}
		if cmd.Purpose == application.BrowserCookieOTP && h.otpOperation().run == nil {
			return application.ErrBrowserV3Inactive
		}
		if cmd.Purpose == application.BrowserCookieRotation {
			proof, err := jar.proof(fields["cookie_name"])
			if err != nil {
				return err
			}
			cmd.PriorProofHash = proof.Hash
		} else if fields["cookie_name"] != "" {
			return application.ErrInvalidInput
		}
		if err := cmd.Validate(); err != nil {
			return err
		}
		var proofs []application.BrowserCookieProof
		for name := range jar.values {
			if proof, err := jar.proof(name); err == nil {
				proofs = append(proofs, proof)
			}
		}
		cmd.Evidence = application.NewBrowserCookieEvidence(proofs)
		deadline, err := h.ledger.ReserveBrowserCookie(r.Context(), scope, cmd)
		if errors.Is(err, application.ErrBrowserCookieCapacity) &&
			(cmd.Purpose == application.BrowserCookiePassword || cmd.Purpose == application.BrowserCookieOTP ||
				cmd.Purpose == application.BrowserCookieRotation) {
			logCapacity(r, w.Header().Get("X-Request-ID"), cmd.Purpose, len(jar.values), err)
			runtime.WriteJSON(w, http.StatusRequestHeaderFieldsTooLarge, map[string]any{
				"error": "browser cookie capacity", "reason": "browser_cookie_capacity", "recovery_available": true,
			})
			return nil
		}
		if err != nil {
			return err
		}
		runtime.WriteJSON(w, http.StatusCreated, struct {
			Deadline time.Time `json:"deadline"`
		}{deadline.UTC()})
		return nil
	})
}

func logCapacity(r *http.Request, ref string, purpose application.BrowserCookiePurpose, cookies int, err error) {
	headerBytes := 0
	for i, line := range r.Header.Values("Cookie") {
		if i > 0 {
			headerBytes += 2
		}
		headerBytes += len(line)
	}
	logger := slog.Default()
	var counts *application.BrowserCookieCapacityReport
	if errors.As(err, &counts) {
		logger = logger.With("pending", counts.Pending, "expired_unissued", counts.ExpiredUnissued,
			"protected", counts.Protected, "rotating", counts.Rotating, "unseen", counts.Unseen,
			"observed_present", counts.Present, "observed_missing", counts.Missing, "deleting", counts.Deleting)
	}
	logger.InfoContext(r.Context(), "cookie recovery", "request_id", ref, "purpose", purpose,
		"reason", "capacity", "cookie_count_bucket", sizeBucket(cookies, 4, 16, 32),
		"header_bytes_bucket", sizeBucket(headerBytes, 2048, 4096, 8192))
}

func (h *browserV3Cookies) status(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		status, err := h.ledger.BrowserCookieScopeStatus(r.Context(), scope)
		if err != nil {
			return err
		}
		runtime.WriteJSON(w, http.StatusOK, map[string]int{
			"pending": status.Pending, "unseen": status.Unseen, "observed": status.Observed, "deleting": status.Deleting,
		})
		return nil
	})
}

func (h *browserV3Cookies) retire(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		proof, err := jar.proof(fields["cookie_name"])
		if err != nil {
			return err
		}
		receipt := browserV3ReceiptName(scope.ID.String(), proof.Name)
		if !jar.canWriteReceipt(scope.ID.String(), receipt) {
			return application.ErrBrowserCookieCapacity
		}
		deletion, err := h.ledger.PrepareBrowserCookieDeletion(r.Context(), scope, proof)
		if err != nil {
			return err
		}
		if err := writeDeletionHandoff(w, proof.Name, receipt, deletion); err != nil {
			return err
		}
		runtime.WriteJSON(w, http.StatusOK, struct {
			Deadline time.Time `json:"deadline"`
		}{deletion.Deadline.UTC()})
		return nil
	})
}

func (h *browserV3Cookies) confirmRetirement(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar) {
	withBrowserV3Scope(w, r, fields, jar, func(scope application.BrowserCookieScope) error {
		name := fields["cookie_name"]
		if !application.ValidBrowserV3ProofName(name) {
			return application.ErrInvalidInput
		}
		receipt := browserV3ReceiptName(scope.ID.String(), name)
		key, ok := parseBrowserV3Key(jar.values[receipt])
		if !ok || jar.contains(name) {
			return application.ErrBrowserCookieReservation
		}
		if err := h.ledger.ConfirmBrowserCookieDeletion(r.Context(), scope, name, key, jar.snapshot); err != nil {
			return err
		}
		writeBrowserV3Cookie(w, receipt, "", -1)
		w.WriteHeader(http.StatusNoContent)
		return nil
	})
}

func withBrowserV3Scope(w http.ResponseWriter, r *http.Request, fields map[string]string, jar browserV3CookieJar, run func(application.BrowserCookieScope) error) {
	scope, err := jar.scope(r.Host, fields["scope_id"], browserV3ConfirmedPrefix)
	if err == nil {
		err = run(scope)
	}
	if err != nil {
		browserV3Error(w, err)
	}
}

func sizeBucket(value, low, medium, high int) int {
	switch {
	case value >= high:
		return high
	case value >= medium:
		return medium
	case value >= low:
		return low
	default:
		return 0
	}
}

func logCookieReason(w http.ResponseWriter, reason string) {
	slog.Info("cookie recovery", "request_id", w.Header().Get("X-Request-ID"), "reason", reason)
}

func browserV3ScopeConflictError(w http.ResponseWriter) {
	logCookieReason(w, "scope_conflict")
	runtime.WriteJSON(w, http.StatusConflict, map[string]string{
		"error":  "browser cookie scope conflict",
		"reason": "browser_cookie_scope_conflict",
	})
}

func browserV3Error(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, application.ErrInvalidInput):
		errorJSON(w, http.StatusBadRequest, "invalid request")
	case errors.Is(err, application.ErrBrowserCookieScope):
		errorJSON(w, http.StatusUnauthorized, "browser cookie scope not confirmed")
	case errors.Is(err, application.ErrCredentials), errors.Is(err, application.ErrRefreshToken):
		errorJSON(w, http.StatusUnauthorized, "invalid credentials")
	case errors.Is(err, application.ErrAccountInactive):
		errorJSON(w, http.StatusForbidden, "account is not active")
	case errors.Is(err, application.ErrPasswordLoginLimited):
		w.Header().Set("Retry-After", "60")
		w.Header().Set("Access-Control-Expose-Headers", "Retry-After, X-Request-ID")
		errorJSON(w, http.StatusTooManyRequests, "password sign-in temporarily limited")
	case errors.Is(err, application.ErrBrowserCookieCapacity):
		logCookieReason(w, "capacity")
		runtime.WriteJSON(w, http.StatusRequestHeaderFieldsTooLarge, map[string]string{"error": "browser cookie capacity", "reason": "browser_cookie_capacity"})
	case errors.Is(err, application.ErrBrowserCookieLedgerCapacity):
		logCookieReason(w, "ledger_capacity")
		runtime.WriteJSON(w, http.StatusConflict, map[string]string{"error": "browser cookie ledger capacity", "reason": "browser_cookie_ledger_capacity"})
	case errors.Is(err, application.ErrBrowserCookieReservation), errors.Is(err, application.ErrBrowserCookieRequestUsed):
		if errors.Is(err, application.ErrBrowserCookieRequestUsed) {
			logCookieReason(w, "request_used")
		} else {
			logCookieReason(w, "reservation_unavailable")
		}
		errorJSON(w, http.StatusConflict, "browser cookie operation not available")
	default:
		errorJSON(w, http.StatusServiceUnavailable, "browser cookie ledger unavailable")
	}
}

func browserV3UUID(raw string) (uuid.UUID, bool) {
	id, err := uuid.Parse(raw)
	return id, err == nil && id != uuid.Nil && id.String() == raw
}
