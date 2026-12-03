package websockettransport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

func TestAuthenticateConsumesWebSocketTicketOnce(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	userID := uuid.New()
	ticket, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{BrowserID: uuid.NewString(), BrowserGeneration: uuid.NewString(),
		SessionVersion: 3,
		DeviceID:       "browser-device",
		Purpose:        "websocket",
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   userID.String(),
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute)),
		},
	}).SignedString(secret)
	if err != nil {
		t.Fatal(err)
	}
	handler := NewHandler(context.Background(), nil, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &ticketConsumer{}, nil)
	identity, err := handler.authenticate(context.Background(), ticket)
	if err != nil {
		t.Fatalf("authenticate() error = %v", err)
	}
	if identity.UserID != userID {
		t.Fatalf("user ID = %s, want %s", identity.UserID, userID)
	}
	if _, err := handler.authenticate(context.Background(), ticket); err == nil {
		t.Fatal("reused ticket was accepted")
	}
}

func TestServeHTTPRejectsInvalidExpiredAndWrongPurposeTickets(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	tests := []struct {
		name   string
		ticket string
	}{
		{name: "invalid", ticket: "not-a-ticket"},
		{name: "expired", ticket: signedTicket(t, secret, "websocket", time.Now().Add(-time.Minute))},
		{name: "wrong purpose", ticket: signedTicket(t, secret, "access", time.Now().Add(time.Minute))},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			consumer := &networkTicketConsumer{allow: true}
			handler := newNetworkHandler(secret, consumer)
			server := httptest.NewServer(handler)
			defer server.Close()

			response, err := http.Get(server.URL + "?ticket=" + url.QueryEscape(test.ticket))
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			if response.StatusCode != http.StatusUnauthorized {
				t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusUnauthorized)
			}
			if consumer.consumeCalls != 0 {
				t.Fatalf("ticket consumer calls = %d, want 0", consumer.consumeCalls)
			}
		})
	}
}

func TestServeHTTPRejectsUntrustedOriginAndReleasesConnectionBudget(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	consumer := &networkTicketConsumer{allow: true}
	handler := newNetworkHandler(secret, consumer)
	server := httptest.NewServer(handler)
	defer server.Close()

	dialer := websocket.Dialer{HandshakeTimeout: time.Second}
	conn, response, err := dialer.Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://untrusted.example"}})
	if conn != nil {
		conn.Close()
	}
	if err == nil {
		t.Fatal("untrusted origin unexpectedly upgraded")
	}
	if response == nil || response.StatusCode != http.StatusForbidden {
		if response == nil {
			t.Fatalf("handshake response is nil: %v", err)
		}
		t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusForbidden)
	}
	response.Body.Close()
	if consumer.releaseCalls != 1 {
		t.Fatalf("released connections = %d, want 1", consumer.releaseCalls)
	}
}

func TestServeHTTPRejectsConnectionBudgetOverflow(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	consumer := &networkTicketConsumer{allow: false}
	handler := newNetworkHandler(secret, consumer)
	server := httptest.NewServer(handler)
	defer server.Close()

	dialer := websocket.Dialer{HandshakeTimeout: time.Second}
	conn, response, err := dialer.Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if conn != nil {
		conn.Close()
	}
	if err == nil {
		t.Fatal("connection budget overflow unexpectedly upgraded")
	}
	if response == nil || response.StatusCode != http.StatusTooManyRequests {
		if response == nil {
			t.Fatalf("handshake response is nil: %v", err)
		}
		t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusTooManyRequests)
	}
	response.Body.Close()
	if response.Header.Get("Retry-After") != "60" {
		t.Fatalf("Retry-After = %q, want 60", response.Header.Get("Retry-After"))
	}
	if consumer.releaseCalls != 0 {
		t.Fatalf("released connections = %d, want 0", consumer.releaseCalls)
	}
}

func TestServeHTTPClosesConnectionForInvalidBinaryAndOversizedFrames(t *testing.T) {
	tests := []struct {
		name        string
		messageType int
		payload     []byte
		closeCode   int
	}{
		{name: "binary", messageType: websocket.BinaryMessage, payload: []byte(`{"version":4}`), closeCode: websocket.CloseUnsupportedData},
		{name: "invalid json", messageType: websocket.TextMessage, payload: []byte("{"), closeCode: websocket.CloseUnsupportedData},
		{name: "v1 protocol", messageType: websocket.TextMessage, payload: []byte(`{"version":2,"type":"presence.refresh"}`), closeCode: websocket.CloseUnsupportedData},
		{name: "oversized", messageType: websocket.TextMessage, payload: bytes.Repeat([]byte("x"), maxFrameSize+1), closeCode: websocket.CloseMessageTooBig},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			secret := []byte("01234567890123456789012345678901")
			consumer := &networkTicketConsumer{allow: true}
			handler := newNetworkHandler(secret, consumer)
			server := httptest.NewServer(handler)
			defer server.Close()

			dialer := websocket.Dialer{HandshakeTimeout: time.Second}
			conn, response, err := dialer.Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
			if err != nil {
				if response != nil {
					response.Body.Close()
				}
				t.Fatal(err)
			}
			defer conn.Close()
			conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			if _, _, err := conn.ReadMessage(); err != nil {
				t.Fatalf("read presence snapshot: %v", err)
			}

			if err := conn.WriteMessage(test.messageType, test.payload); err != nil {
				t.Fatal(err)
			}
			_, _, err = conn.ReadMessage()
			var closeError *websocket.CloseError
			if !errors.As(err, &closeError) {
				t.Fatalf("read close error = %v", err)
			}
			if closeError.Code != test.closeCode {
				t.Fatalf("close code = %d, want %d", closeError.Code, test.closeCode)
			}
		})
	}
}

func TestWSV4RouteRejectsVersionThreeFrames(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	mux := http.NewServeMux()
	mux.Handle("GET /ws/v4", newNetworkHandler(secret, &networkTicketConsumer{allow: true}))
	server := httptest.NewServer(mux)
	defer server.Close()

	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(
		websocketURL(server.URL+"/ws/v4", signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))),
		http.Header{"Origin": []string{"https://chat.localhost"}},
	)
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatalf("websocket upgrade on /ws/v4: %v", err)
	}
	defer conn.Close()
	if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	_, initial, err := conn.ReadMessage() // initial presence snapshot
	if err != nil {
		t.Fatalf("read initial event: %v", err)
	}
	var snapshot struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal(initial, &snapshot); err != nil || snapshot.Version != 4 {
		t.Fatalf("initial event version = %d, decode error = %v; want 4", snapshot.Version, err)
	}
	if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"version":3,"type":"presence.refresh"}`)); err != nil {
		t.Fatalf("write v3 frame: %v", err)
	}
	_, _, err = conn.ReadMessage()
	var closeError *websocket.CloseError
	if !errors.As(err, &closeError) || closeError.Code != websocket.CloseUnsupportedData {
		t.Fatalf("read rejection = %v, want unsupported-data close", err)
	}
}

func TestWSV4RouteRejectsVersionTwoFrames(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	mux := http.NewServeMux()
	mux.Handle("GET /ws/v4", newNetworkHandler(secret, &networkTicketConsumer{allow: true}))
	server := httptest.NewServer(mux)
	defer server.Close()

	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(
		websocketURL(server.URL+"/ws/v4", signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))),
		http.Header{"Origin": []string{"https://chat.localhost"}},
	)
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatalf("websocket upgrade on /ws/v4: %v", err)
	}
	defer conn.Close()
	if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	_, initial, err := conn.ReadMessage() // initial presence snapshot
	if err != nil {
		t.Fatalf("read initial event: %v", err)
	}
	var snapshot struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal(initial, &snapshot); err != nil || snapshot.Version != 4 {
		t.Fatalf("initial event version = %d, decode error = %v; want 4", snapshot.Version, err)
	}
	if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"version":2,"type":"presence.refresh"}`)); err != nil {
		t.Fatalf("write v2 frame: %v", err)
	}
	_, _, err = conn.ReadMessage()
	var closeError *websocket.CloseError
	if !errors.As(err, &closeError) || closeError.Code != websocket.CloseUnsupportedData {
		t.Fatalf("read rejection = %v, want unsupported-data close", err)
	}
}

func TestServeHTTPReturnsV4RejectionForRejectedGroupCall(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	consumer := &networkTicketConsumer{allow: true}
	handler := NewHandler(
		context.Background(),
		application.NewHub(nil, nil, nil, nil, nil, nil, nil),
		sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret),
		consumer,
		map[string]struct{}{"https://chat.localhost": {}},
	)
	server := httptest.NewServer(handler)
	defer server.Close()

	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(
		websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))),
		http.Header{"Origin": []string{"https://chat.localhost"}},
	)
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatalf("websocket upgrade: %v", err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err := conn.ReadMessage(); err != nil { // initial presence snapshot
		t.Fatalf("read initial event: %v", err)
	}
	command := []byte(`{"version":4,"type":"group.call.start","request_id":"group-start-v4","payload":{"conversation_id":"` + uuid.NewString() + `"}}`)
	if err := conn.WriteMessage(websocket.TextMessage, command); err != nil {
		t.Fatal(err)
	}
	_, payload, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read rejected command event: %v", err)
	}
	var rejection struct {
		Version   int    `json:"version"`
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
	}
	if err := json.Unmarshal(payload, &rejection); err != nil {
		t.Fatalf("decode rejection: %v", err)
	}
	if rejection.Version != 4 || rejection.Type != "call.rejected" || rejection.RequestID != "group-start-v4" {
		t.Fatalf("rejection = %+v, want v4 call.rejected for request group-start-v4", rejection)
	}
}

func TestReadPumpOmitsPerFrameInfoLogsForCallSignals(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	var logs bytes.Buffer
	previousLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previousLogger) })

	tests := []struct {
		name    string
		command string
		wantLog bool
	}{
		{
			name:    "direct call signal",
			command: `{"version":4,"type":"call.signal","request_id":"signal-direct","payload":{"signal":"private-signal-marker"}}`,
		},
		{
			name:    "group call signal",
			command: `{"version":4,"type":"group.call.signal","request_id":"signal-group","payload":{"signal":"private-signal-marker"}}`,
		},
		{
			name:    "call lifecycle command",
			command: `{"version":4,"type":"call.start","request_id":"call-lifecycle","payload":{"conversation_id":"` + uuid.NewString() + `"}}`,
			wantLog: true,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			logs.Reset()
			handler := newNetworkHandler(secret, &networkTicketConsumer{allow: true})
			server := httptest.NewServer(handler)
			defer server.Close()

			conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(
				websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))),
				http.Header{"Origin": []string{"https://chat.localhost"}},
			)
			if err != nil {
				if response != nil {
					response.Body.Close()
				}
				t.Fatalf("websocket upgrade: %v", err)
			}
			defer conn.Close()
			if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			if _, _, err := conn.ReadMessage(); err != nil { // initial presence snapshot
				t.Fatalf("read initial event: %v", err)
			}
			if err := conn.WriteMessage(websocket.TextMessage, []byte(test.command)); err != nil {
				t.Fatal(err)
			}
			if _, _, err := conn.ReadMessage(); err != nil { // command rejection confirms the frame was handled
				t.Fatalf("read command response: %v", err)
			}

			logged := bytes.Contains(logs.Bytes(), []byte("websocket message received"))
			if logged != test.wantLog {
				t.Fatalf("per-frame info log = %t, want %t; logs: %s", logged, test.wantLog, logs.String())
			}
			if bytes.Contains(logs.Bytes(), []byte("private-signal-marker")) || bytes.Contains(logs.Bytes(), []byte("ticket=")) {
				t.Fatalf("logs exposed signal data or ticket: %s", logs.String())
			}
		})
	}
}

func TestServeHTTPRejectsScreenShareSignalsWithExtraWebRTCFields(t *testing.T) {
	const sdpValue = "must-not-echo-sdp-secret"
	const candidateValue = "must-not-echo-candidate-secret"
	tests := []struct {
		name             string
		protocol         int
		command          string
		request          string
		requestIDOmitted bool
		wantSupportRef   bool
	}{
		{
			name:     "direct call",
			protocol: 4,
			request:  "direct-screen-share-v4",
			command:  `{"version":4,"type":"call.signal","request_id":"direct-screen-share-v4","payload":{"call_id":"` + uuid.NewString() + `","signal":{"type":"screen-share-started","sdp":"` + sdpValue + `","candidate":{"candidate":"` + candidateValue + `"}}}}`,
		},
		{
			name:     "v4 group call",
			protocol: 4,
			request:  "group-screen-share-v4",
			command:  `{"version":4,"type":"group.call.signal","request_id":"group-screen-share-v4","payload":{"conversation_id":"` + uuid.NewString() + `","room_id":"` + uuid.NewString() + `","generation":1,"target_user_id":"` + uuid.NewString() + `","target_device_id":"peer-device","signal":{"type":"screen-share-stopped","sdp":"` + sdpValue + `","candidate":{"candidate":"` + candidateValue + `"}}}}`,
		},
		{
			name:           "v4 rejected group start includes support reference",
			protocol:       4,
			request:        "group-start-support-ref",
			command:        `{"version":4,"type":"group.call.start","request_id":"group-start-support-ref","payload":{"conversation_id":"` + uuid.NewString() + `"}}`,
			wantSupportRef: true,
		},
		{
			name:             "invalid direct start UUID omits support reference",
			protocol:         4,
			request:          "invalid-direct-start-uuid",
			requestIDOmitted: true,
			command:          `{"version":4,"type":"call.start","request_id":"invalid-direct-start-uuid","payload":{"conversation_id":"not-a-uuid"}}`,
		},
		{
			name:     "missing direct start conversation omits support reference",
			protocol: 4,
			request:  "missing-direct-start-conversation",
			command:  `{"version":4,"type":"call.start","request_id":"missing-direct-start-conversation","payload":{}}`,
		},
		{
			name:           "valid direct start rejected by business logic includes support reference",
			protocol:       4,
			request:        "valid-direct-start-rejected",
			command:        `{"version":4,"type":"call.start","request_id":"valid-direct-start-rejected","payload":{"conversation_id":"` + uuid.NewString() + `"}}`,
			wantSupportRef: true,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			secret := []byte("01234567890123456789012345678901")
			consumer := &networkTicketConsumer{allow: true}
			hub := application.NewHub(nil, nil, nil, nil, nil, nil, nil)
			handler := NewHandler(
				context.Background(), hub,
				sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret),
				consumer,
				map[string]struct{}{"https://chat.localhost": {}},
			)
			server := httptest.NewServer(handler)
			defer server.Close()

			var logs bytes.Buffer
			previousLogger := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
			t.Cleanup(func() { slog.SetDefault(previousLogger) })

			conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(
				websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))),
				http.Header{"Origin": []string{"https://chat.localhost"}},
			)
			if err != nil {
				if response != nil {
					response.Body.Close()
				}
				t.Fatalf("websocket upgrade: %v", err)
			}
			defer conn.Close()
			if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			if _, _, err := conn.ReadMessage(); err != nil { // initial presence snapshot
				t.Fatalf("read initial event: %v", err)
			}
			if err := conn.WriteMessage(websocket.TextMessage, []byte(test.command)); err != nil {
				t.Fatal(err)
			}
			_, event, err := conn.ReadMessage()
			if err != nil {
				t.Fatalf("read rejection: %v", err)
			}

			var rejection struct {
				Version   int             `json:"version"`
				Type      string          `json:"type"`
				RequestID string          `json:"request_id"`
				Payload   json.RawMessage `json:"payload"`
			}
			if err := json.Unmarshal(event, &rejection); err != nil {
				t.Fatalf("decode rejection: %v", err)
			}
			expectedRequestID := test.request
			if test.requestIDOmitted {
				expectedRequestID = ""
			}
			if rejection.Version != test.protocol || rejection.Type != "call.rejected" || rejection.RequestID != expectedRequestID {
				t.Fatalf("rejection = %+v, want correlated call.rejected at protocol %d", rejection, test.protocol)
			}
			if bytes.Contains(event, []byte(sdpValue)) || bytes.Contains(event, []byte(candidateValue)) || bytes.Contains(logs.Bytes(), []byte(sdpValue)) || bytes.Contains(logs.Bytes(), []byte(candidateValue)) {
				t.Fatalf("signal data was echoed or logged; event=%s logs=%s", event, logs.String())
			}
			var publicPayload map[string]any
			if err := json.Unmarshal(rejection.Payload, &publicPayload); err != nil {
				t.Fatalf("decode public rejection payload: %v", err)
			}
			if _, hasSignal := publicPayload["signal"]; hasSignal {
				t.Fatalf("rejection exposed signal payload: %s", event)
			}
			value, hasSupportRef := publicPayload["support_ref"]
			if test.wantSupportRef {
				reference, ok := value.(string)
				if !ok || uuid.Validate(reference) != nil {
					t.Fatalf("rejected start support_ref = %#v, want UUID", value)
				}
			} else if hasSupportRef {
				t.Fatalf("malformed start exposed support_ref: %#v", value)
			}

			// The only post-snapshot event is the correlated rejection. Invalid
			// signal shapes are rejected before a limiter or either call router runs.
			_ = conn.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
			if _, extra, err := conn.ReadMessage(); err == nil {
				t.Fatalf("unexpected additional event/send side effect: %s", extra)
			}
		})
	}
}

func newNetworkHandler(secret []byte, consumer *networkTicketConsumer) *Handler {
	return NewHandler(
		context.Background(),
		application.NewHub(nil, nil, nil, nil, nil, nil, nil),
		sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret),
		consumer,
		map[string]struct{}{"https://chat.localhost": {}},
	)
}

func signedTicket(t *testing.T, secret []byte, purpose string, expiresAt time.Time) string {
	t.Helper()
	ticket, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{BrowserID: uuid.NewString(), BrowserGeneration: uuid.NewString(),
		SessionVersion: 3,
		DeviceID:       "browser-device",
		Purpose:        purpose,
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   uuid.NewString(),
			ExpiresAt: jwt.NewNumericDate(expiresAt),
		},
	}).SignedString(secret)
	if err != nil {
		t.Fatal(err)
	}
	return ticket
}

func websocketURL(rawServerURL, ticket string) string {
	return "ws" + rawServerURL[len("http"):] + "?ticket=" + url.QueryEscape(ticket)
}

type networkTicketConsumer struct {
	consumeCalls int
	allow        bool
	releaseCalls int
}

func (c *networkTicketConsumer) ConsumeWebSocketTicket(context.Context, string) (bool, error) {
	c.consumeCalls++
	return true, nil
}

func (c *networkTicketConsumer) AllowConnection(context.Context, uuid.UUID, string) (bool, error) {
	return c.allow, nil
}

func (c *networkTicketConsumer) ReleaseConnection(context.Context, uuid.UUID, string) error {
	c.releaseCalls++
	return nil
}

type ticketConsumer struct{ used bool }

func (c *ticketConsumer) ConsumeWebSocketTicket(context.Context, string) (bool, error) {
	if c.used {
		return false, nil
	}
	c.used = true
	return true, nil
}

func TestOpenWebSocketClosesAfterSessionVersionRevocation(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	version := &atomic.Int64{}
	version.Store(3)
	consumer := &networkTicketConsumer{allow: true}
	handler := NewHandler(context.Background(), application.NewHub(nil, nil, nil, nil, nil, nil, nil), sharedauth.NewSessionValidator(atomicSessionVersionReader{version: version}, secret), consumer, map[string]struct{}{"https://chat.localhost": {}})
	handler.sessionCheckInterval = 10 * time.Millisecond
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			t.Fatalf("websocket upgrade: %v (%s)", err, response.Status)
		}
		t.Fatalf("websocket upgrade: %v", err)
	}
	defer conn.Close()
	version.Store(4)
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	for {
		if _, _, err := conn.ReadMessage(); err != nil {
			var networkError net.Error
			if errors.As(err, &networkError) && networkError.Timeout() {
				t.Fatal("socket remained authorized until the test deadline")
			}
			return
		}
	}
}

func TestPublicRejectionMessageHidesInternalErrors(t *testing.T) {
	tests := []struct {
		name string
		err  error
		want string
	}{
		{name: "internal", err: &application.RequestError{RequestID: "req", Err: errors.New("redis password=secret connection refused")}, want: "call unavailable"},
		{name: "not found", err: &application.RequestError{RequestID: "req", Err: application.ErrCallNotFound}, want: "call not found"},
		{name: "not allowed", err: &application.RequestError{RequestID: "req", Err: application.ErrCallNotAllowed}, want: "call not allowed"},
		{name: "busy", err: &application.RequestError{RequestID: "req", Err: application.ErrCallBusy}, want: "user is already in a call"},
		{name: "group room full", err: &application.RequestError{RequestID: "req", Err: application.ErrGroupRoomFull}, want: "group call is full (maximum 4 participants)"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := publicRejectionMessage(test.err); got != test.want {
				t.Fatalf("publicRejectionMessage() = %q, want %q", got, test.want)
			}
		})
	}
}

func TestSendJSONQueueOverflowDefersCleanupUntilGroupStripeIsReleased(t *testing.T) {
	identity := sharedauth.Identity{UserID: uuid.New(), DeviceID: "device"}
	budget := &countingConnectionBudget{}
	hub := application.NewHubWithGroupCallAuthorizer(nil, nil, testGroupAuthorizer{}, nil, nil, nil, nil, nil, nil, nil)
	clientReady := make(chan *client, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		socket, err := (&websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		conn := &client{
			socket: socket, identity: identity, hub: hub, send: make(chan []byte, 16),
			closeRequest: make(chan struct{}, 1), budget: budget, connectionID: "connection",
			protocol: 4,
		}
		hub.Add(r.Context(), conn)
		clientReady <- conn
	}))
	defer server.Close()

	peer, _, err := (&websocket.Dialer{}).Dial(websocketURL(server.URL, "unused"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	conn := <-clientReady
	// Hub.Add enqueues the initial presence snapshot; fill the remaining slots.
	for len(conn.send) < cap(conn.send) {
		if !conn.SendJSON(struct{}{}) {
			t.Fatal("could not fill socket queue")
		}
	}
	for i := 0; i < cap(conn.send); i++ {
		<-conn.send
	}
	for i := 0; i < cap(conn.send); i++ {
		conn.send <- []byte(`{}`)
	}

	delivered := make(chan struct{})
	go func() {
		hub.DeliverGroupRoom(context.Background(), application.GroupRoomChange{
			Type: "ended",
			Room: application.GroupRoom{
				ID: uuid.New(), ConversationID: uuid.New(), MembershipRevision: 1, Status: application.GroupRoomEnded,
				Participants: []application.GroupParticipant{{UserID: identity.UserID, DeviceID: identity.DeviceID, ConnectionID: conn.connectionID}},
			},
			RecipientUserIDs:             []uuid.UUID{identity.UserID},
			MembershipProjectionRevision: 2,
			MembershipProjectionDeleted:  true,
		})
		close(delivered)
	}()
	select {
	case <-delivered:
		// DeliverGroupRoom returning proves SendJSON did not synchronously call
		// Hub.Remove (which can re-enter this same conversation stripe).
	case <-time.After(time.Second):
		t.Fatal("queue-overflow send blocked while group conversation stripe was held")
	}

	go conn.writePump(context.Background())
	deadline := time.Now().Add(time.Second)
	for budget.calls.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if got := budget.calls.Load(); got != 1 {
		t.Fatalf("connection budget releases = %d, want exactly 1", got)
	}
	_ = peer.SetReadDeadline(time.Now().Add(time.Second))
	for {
		if _, _, err := peer.ReadMessage(); err != nil {
			var networkError net.Error
			if errors.As(err, &networkError) && networkError.Timeout() {
				t.Fatal("overflowed socket remained open after deferred cleanup")
			}
			break
		}
	}
	conn.Close()
	conn.Close()
	if got := budget.calls.Load(); got != 1 {
		t.Fatalf("connection budget releases after repeated close = %d, want 1", got)
	}
}

type countingConnectionBudget struct {
	calls atomic.Int64
}

type testGroupAuthorizer struct{}

func (testGroupAuthorizer) BeginGroupCall(context.Context, uuid.UUID, uuid.UUID) (application.GroupCallLease, error) {
	return nil, errors.New("unexpected group call authorization")
}

func (*countingConnectionBudget) AllowConnection(context.Context, uuid.UUID, string) (bool, error) {
	return true, nil
}

func (b *countingConnectionBudget) ReleaseConnection(context.Context, uuid.UUID, string) error {
	b.calls.Add(1)
	return nil
}

type sessionVersionReader struct{ version int64 }

type atomicSessionVersionReader struct{ version *atomic.Int64 }

func (r atomicSessionVersionReader) QueryRow(context.Context, string, ...any) pgx.Row {
	return sessionVersionRow{version: r.version.Load()}
}

func (r sessionVersionReader) QueryRow(context.Context, string, ...any) pgx.Row {
	return sessionVersionRow{version: r.version}
}

type sessionVersionRow struct{ version int64 }

func (r sessionVersionRow) Scan(dest ...any) error {
	if len(dest) != 1 {
		return errors.New("unexpected scan destination")
	}
	*dest[0].(*bool) = r.version == 3
	return nil
}

func TestMalformedReplyPayloadCorrelatesRejection(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	server := httptest.NewServer(newNetworkHandler(secret, &networkTicketConsumer{allow: true}))
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	for _, payload := range []string{`[]`, `"bad"`} {
		frame := `{"version":4,"type":"message.reply.send","request_id":"correlated","payload":` + payload + `}`
		if err := conn.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
			t.Fatal(err)
		}
		var event struct {
			Type      string `json:"type"`
			RequestID string `json:"request_id"`
		}
		if err := conn.ReadJSON(&event); err != nil {
			t.Fatal(err)
		}
		if event.Type != "message.rejected" || event.RequestID != "correlated" {
			t.Fatalf("rejection = %+v", event)
		}
	}
	frame := `{"version":4,"type":"message.reply.send","request_id":"duplicate","payload":{},"payload":{}}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
		t.Fatal(err)
	}
	var duplicate struct {
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
	}
	if err := conn.ReadJSON(&duplicate); err != nil || duplicate.Type != "message.rejected" || duplicate.RequestID != "" {
		t.Fatalf("duplicate payload rejection = %+v, err = %v", duplicate, err)
	}
	for _, fields := range []string{
		`"request_id":"first","request_id":"second"`,
		`"request_id":"first","REQUEST_ID":"second"`,
		`"request_id":"first","type":"message.reply.send"`,
		`"request_id":"first","TYPE":"message.reply.send"`,
		`"request_id":"first","TYPE":"call.signal"`,
		`"request_id":"first","version":4`,
		`"request_id":"first","VERSION":4`,
	} {
		frame := `{"version":4,"type":"message.reply.send",` + fields + `,"payload":{}}`
		if err := conn.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
			t.Fatal(err)
		}
		var got struct {
			Type      string `json:"type"`
			RequestID string `json:"request_id"`
		}
		if err := conn.ReadJSON(&got); err != nil || (got.Type != "message.rejected" && got.Type != "call.rejected") || got.RequestID != "" {
			t.Fatalf("ambiguous envelope rejection = %+v, err = %v", got, err)
		}
	}
	for _, payload := range []string{`[]`, `"bad"`} {
		frame := `{"version":4,"type":"message.reply.send","request_id":"first","REQUEST_ID":"second","payload":` + payload + `}`
		if err := conn.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
			t.Fatal(err)
		}
		var got struct {
			RequestID string `json:"request_id"`
		}
		if err := conn.ReadJSON(&got); err != nil || got.RequestID != "" {
			t.Fatalf("ambiguous malformed rejection = %+v, err = %v", got, err)
		}
	}
}

type stubDeliveryRepository struct {
	pending   []messaging.Message
	delivered atomic.Int64
}

func (r *stubDeliveryRepository) Pending(context.Context, uuid.UUID, int) ([]messaging.Message, error) {
	batch := r.pending
	r.pending = nil
	return batch, nil
}

func (r *stubDeliveryRepository) MarkDelivered(_ context.Context, _ uuid.UUID, ids []uuid.UUID) error {
	r.delivered.Add(int64(len(ids)))
	return nil
}

func TestServeHTTPReplaysMoreThanSendBufferPendingMessagesWithoutClosing(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	const messageCount = 25
	delivery := &stubDeliveryRepository{pending: make([]messaging.Message, messageCount)}
	for i := range delivery.pending {
		delivery.pending[i] = messaging.Message{
			ID:             uuid.New(),
			ConversationID: uuid.New(),
			SenderID:       uuid.New(),
			Sequence:       int64(i + 1),
			Body:           "pending",
			ContentType:    "text",
		}
	}
	hub := application.NewHub(nil, nil, nil, delivery, nil, nil, nil)
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &networkTicketConsumer{allow: true}, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
	defer server.Close()

	ticket, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{
		BrowserID:         uuid.NewString(),
		BrowserGeneration: uuid.NewString(),
		SessionVersion:    3,
		DeviceID:          uuid.NewString(),
		Purpose:           "websocket",
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   uuid.NewString(),
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute)),
		},
	}).SignedString(secret)
	if err != nil {
		t.Fatal(err)
	}
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, ticket), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatalf("websocket upgrade: %v", err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	// 1 presence.snapshot + 25 replayed message.created events must all arrive.
	for i := 0; i < messageCount+1; i++ {
		if _, _, err := conn.ReadMessage(); err != nil {
			t.Fatalf("read frame %d/%d failed: %v", i+1, messageCount+1, err)
		}
	}
	if got := delivery.delivered.Load(); got != messageCount {
		t.Fatalf("marked delivered = %d, want %d", got, messageCount)
	}
}

func TestClientCloseTerminatesWritePumpImmediately(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	consumer := &networkTicketConsumer{allow: true}
	handler := NewHandler(context.Background(), application.NewHub(nil, nil, nil, nil, nil, nil, nil), sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), consumer, map[string]struct{}{"https://chat.localhost": {}})
	handler.sessionCheckInterval = time.Hour
	server := httptest.NewServer(handler)
	defer server.Close()

	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatalf("websocket upgrade: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatalf("read initial snapshot: %v", err)
	}
	_ = conn.Close()

	done := make(chan struct{})
	go func() {
		handler.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("writePump did not terminate promptly after client disconnect")
	}
}
