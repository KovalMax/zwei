package httptransport

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"sync"
	"time"

	"github.com/google/uuid"
)

type clientDiagnosticsBudget struct {
	mu     sync.Mutex
	start  time.Time
	events int
}

func (b *clientDiagnosticsBudget) allow(now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if now.Sub(b.start) >= time.Minute {
		b.start = now
		b.events = 0
	}
	if b.events >= 120 {
		return false
	}
	b.events++
	return true
}

type clientDiagnostic struct {
	Version     int             `json:"version"`
	Attempt     string          `json:"attempt"`
	Flow        string          `json:"flow"`
	Outcome     string          `json:"outcome"`
	Mode        string          `json:"mode"`
	Browser     string          `json:"browser"`
	Build       string          `json:"build"`
	ElapsedMS   int             `json:"elapsed_ms"`
	HTTPStatus  int             `json:"http_status"`
	RequestID   string          `json:"request_id"`
	SupportRef  string          `json:"support_ref"`
	Offline     bool            `json:"offline"`
	Network     *networkContext `json:"network"`
	Page        string          `json:"page_ref"`
	Operation   string          `json:"operation_ref"`
	Method      string          `json:"method"`
	Fingerprint string          `json:"fingerprint"`
	Suppressed  uint16          `json:"suppressed"`
	Trail       []string        `json:"trail"`
}

type networkContext struct {
	Burst            string `json:"burst"`
	WorkerControlled *bool  `json:"worker_controlled,omitempty"`
	Hidden           bool   `json:"hidden"`
	ResumeAge        *int   `json:"resume_age_ms,omitempty"`
	OnlineAge        *int   `json:"online_age_ms,omitempty"`
	SuccessAge       *int   `json:"api_success_age_ms,omitempty"`
}

var clientBuildPattern = regexp.MustCompile(`^[A-Z0-9]{8}$`)
var fingerprintPattern = regexp.MustCompile(`^(type|range|reference|syntax|other)(:(main|chunk|polyfills)-[A-Za-z0-9_-]{8}:[0-9]{1,7}:[0-9]{1,7})?$`)
var crumbPattern = regexp.MustCompile(`^(foreground|background|online|offline|chat_open|history_loaded|send|socket_ready|socket_lost|call_start|call_active|cookie_recovery|api_failed):[0-5]?[0-9]{1,2}$`)

func diagnosticUUID(value string) bool {
	id, err := uuid.Parse(value)
	return err == nil && id.Version() == 4 && id.Variant() == uuid.RFC4122 && id.String() == value
}

func (d clientDiagnostic) valid() bool {
	if d.Page != "" && !diagnosticUUID(d.Page) || d.Operation != "" && !diagnosticUUID(d.Operation) ||
		len(d.Trail) > 12 || d.Fingerprint != "" && (d.Flow != "runtime" || !fingerprintPattern.MatchString(d.Fingerprint)) {
		return false
	}
	for _, crumb := range d.Trail {
		if !crumbPattern.MatchString(crumb) {
			return false
		}
	}
	switch d.Method {
	case "", "GET", "POST", "PUT", "DELETE", "PATCH", "OTHER":
	default:
		return false
	}
	if n := d.Network; n != nil {
		if d.Outcome != "request_failed" || (d.HTTPStatus != 0 && d.HTTPStatus != 504) || !diagnosticUUID(n.Burst) {
			return false
		}
		for _, age := range []*int{n.ResumeAge, n.OnlineAge, n.SuccessAge} {
			if age != nil && (*age < 0 || *age > 600_000) {
				return false
			}
		}
	}
	if d.Version != 1 || !diagnosticUUID(d.Attempt) || d.RequestID != "" && !diagnosticUUID(d.RequestID) ||
		d.SupportRef != "" && !diagnosticUUID(d.SupportRef) ||
		d.ElapsedMS < 0 || d.ElapsedMS > 600_000 || d.Build != "" && !clientBuildPattern.MatchString(d.Build) {
		return false
	}
	switch d.Flow {
	case "unknown", "activation", "password_setup", "password_reset", "password_sign_in", "email_code_request", "email_code_verify", "session_restore", "worker_update":
	case "registration", "account_session", "profile", "admin", "push", "chat_list", "chat_history",
		"group_settings", "people_search", "pictures", "call_history", "message_sync", "chat_preferences",
		"realtime", "message_send", "direct_call", "group_call", "runtime", "media_search":
	default:
		return false
	}
	switch d.Browser {
	case "chromium", "firefox", "webkit", "other":
	default:
		return false
	}
	if d.Mode != "tab" && d.Mode != "standalone" {
		return false
	}
	switch d.Outcome {
	case "composer_stalled", "resume_stalled", "session_mismatch", "dialog_unusable",
		"recovered", "next_success", "recovery_failed", "history_stalled", "scroll_mismatch",
		"duplicate_message", "pending_after_ack", "picture_render_failed", "media_stalled",
		"link_missing", "link_invalid", "form_ready", "submit_started", "submit_succeeded",
		"update_check_failed", "update_install_failed", "update_activation_failed", "worker_unrecoverable",
		"reconnect_stalled", "delivery_delayed", "delivery_rejected", "call_failed", "camera_failed",
		"playback_blocked", "screen_share_failed", "unexpected_error", "bootstrap_failed", "push_enrollment_failed":
		return d.HTTPStatus == 0
	case "cookie_capacity":
		return d.Flow == "account_session" && d.HTTPStatus == http.StatusRequestHeaderFieldsTooLarge
	case "submit_failed", "restore_failed", "request_failed":
		return d.HTTPStatus == 0 || d.HTTPStatus >= 400 && d.HTTPStatus <= 599
	default:
		return false
	}
}

func (h *Handler) clientDiagnostics(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	origin := r.Header.Get("Origin")
	_, allowed := h.allowedOrigins[origin]
	if origin != "https://"+r.Host || !allowed {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if !h.diagnosticsBudget.allow(time.Now()) {
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	decoder.DisallowUnknownFields()
	var event clientDiagnostic
	if err := decoder.Decode(&event); err != nil || !event.valid() || !errors.Is(decoder.Decode(new(json.RawMessage)), io.EOF) {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	slog.InfoContext(r.Context(), "client diagnostic", "schema_version", event.Version, "attempt_id", event.Attempt,
		"page_ref", event.Page, "operation_ref", event.Operation, "method", event.Method, "fingerprint", event.Fingerprint,
		"suppressed", event.Suppressed, "trail", event.Trail,
		"flow", event.Flow, "outcome", event.Outcome, "mode", event.Mode, "browser_family", event.Browser, "build", event.Build,
		"elapsed_ms", event.ElapsedMS, "http_status", event.HTTPStatus, "related_request_id", event.RequestID,
		"support_ref", event.SupportRef, "offline", event.Offline, "network", event.Network)
	w.WriteHeader(http.StatusNoContent)
}
