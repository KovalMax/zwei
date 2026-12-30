package websockettransport

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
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

func TestCommandLogsOnlyKnownNames(t *testing.T) {
	for _, name := range []string{"presence.refresh", "conversation.read", "message.send"} {
		if logCommand(name) != name {
			t.Errorf("missing command %s", name)
		}
	}
	if logCommand("call.private-value") != "unknown" {
		t.Fatal("untrusted command entered logs")
	}
}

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

// Other hijacked sockets may still be closing while the process logger is captured.
type socketLogs struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *socketLogs) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func captureSocketLogs(t *testing.T) func() string {
	var logs socketLogs
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return func() string {
		logs.mu.Lock()
		defer logs.mu.Unlock()
		return logs.buf.String()
	}
}

func TestReadPumpOmitsPerFrameInfoLogsForCallSignals(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")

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
			snapshot := captureSocketLogs(t)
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

			// A hijacked connection can still log during teardown.
			conn.Close()
			handler.Wait()
			logs := snapshot()
			logged := strings.Contains(logs, "websocket message received")
			if logged != test.wantLog {
				t.Fatalf("per-frame info log = %t, want %t", logged, test.wantLog)
			}
			if strings.Contains(logs, "private-signal-marker") || strings.Contains(logs, "ticket=") {
				t.Fatal("logs exposed signal data or ticket")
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

			snapshot := captureSocketLogs(t)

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
			conn.Close()
			handler.Wait()
			logs := snapshot()
			if bytes.Contains(event, []byte(sdpValue)) || bytes.Contains(event, []byte(candidateValue)) || strings.Contains(logs, sdpValue) || strings.Contains(logs, candidateValue) {
				t.Fatal("signal data was echoed or logged")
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

func (c *networkTicketConsumer) AllowConnection(context.Context, application.SocketLease) (bool, error) {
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
		// Complete only the initial streamed snapshot; leave the normal writer
		// stopped so the group delivery below deterministically hits a full queue.
		snapshotDone := make(chan struct{})
		go func() {
			<-conn.send
			conn.sendMu.Lock()
			job := conn.pendingSnapshot
			conn.pendingSnapshot = nil
			conn.sendMu.Unlock()
			job.done <- conn.writePresenceSnapshot(job.peers, job.online) == nil
			close(snapshotDone)
		}()
		hub.Add(r.Context(), conn)
		<-snapshotDone
		clientReady <- conn
	}))
	defer server.Close()

	peer, _, err := (&websocket.Dialer{}).Dial(websocketURL(server.URL, "unused"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	conn := <-clientReady
	// The initial presence snapshot has been written; fill the socket queue.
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

func (*countingConnectionBudget) AllowConnection(context.Context, application.SocketLease) (bool, error) {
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
	marked    chan struct{}
}

func (r *stubDeliveryRepository) PendingIDs(context.Context, uuid.UUID, messaging.PendingCursor, int) (messaging.PendingPage, error) {
	ids := make([]uuid.UUID, len(r.pending))
	for i, m := range r.pending {
		ids[i] = m.ID
	}
	return messaging.PendingPage{IDs: ids, Done: true}, nil
}

func (r *stubDeliveryRepository) AdmitPending(ctx context.Context, device, id uuid.UUID, try func(messaging.Message) bool) (bool, error) {
	for _, m := range r.pending {
		if m.ID == id {
			if !try(m) {
				return false, nil
			}
			return true, r.MarkDelivered(ctx, device, []uuid.UUID{id})
		}
	}
	return true, nil
}

func (*stubDeliveryRepository) MessageVisibleTo(context.Context, uuid.UUID, []uuid.UUID) ([]uuid.UUID, error) {
	return nil, nil
}

func (r *stubDeliveryRepository) MarkDelivered(_ context.Context, _ uuid.UUID, ids []uuid.UUID) error {
	if r.delivered.Add(int64(len(ids))) == int64(len(r.pending)) && r.marked != nil {
		close(r.marked)
	}
	return nil
}

func TestServeHTTPReplaysMoreThanSendBufferPendingMessagesWithoutClosing(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	const messageCount = 25
	delivery := &stubDeliveryRepository{pending: make([]messaging.Message, messageCount), marked: make(chan struct{})}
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
	// 1 presence.snapshot + 25 ordered replayed message.created events must all arrive.
	for i := 0; i < messageCount+1; i++ {
		var event struct {
			Type    string `json:"type"`
			Payload struct {
				Sequence int64 `json:"sequence"`
			} `json:"payload"`
		}
		if err := conn.ReadJSON(&event); err != nil {
			t.Fatalf("read frame %d/%d failed: %v", i+1, messageCount+1, err)
		}
		if i == 0 && event.Type != "presence.snapshot" {
			t.Fatalf("first event type = %q, want presence.snapshot", event.Type)
		}
		if i > 0 && (event.Type != "message.created" || event.Payload.Sequence != int64(i)) {
			t.Fatalf("event %d = %s sequence %d", i, event.Type, event.Payload.Sequence)
		}
	}
	select {
	case <-delivery.marked:
	case <-time.After(time.Second):
		t.Fatal("replay was not marked delivered")
	}
	if got := delivery.delivered.Load(); got != messageCount {
		t.Fatalf("marked delivered = %d, want %d", got, messageCount)
	}
}

type blockedReplayRepository struct {
	entered chan struct{}
	exited  chan struct{}
}

type gatedRegistrationHub struct {
	*application.Hub
	entered    chan struct{}
	release    chan struct{}
	registered atomic.Bool
	violation  atomic.Bool
}

func (h *gatedRegistrationHub) Register(ctx context.Context, client application.Client) *application.Registration {
	close(h.entered)
	select {
	case <-h.release:
	case <-ctx.Done():
		return nil
	}
	registration := h.Hub.Register(ctx, client)
	h.registered.Store(true)
	return registration
}
func (h *gatedRegistrationHub) HandleVersion(ctx context.Context, client application.Client, version int, payload []byte) error {
	if !h.registered.Load() {
		h.violation.Store(true)
	}
	return h.Hub.HandleVersion(ctx, client, version, payload)
}

type earlyCallPresence struct{ recipient uuid.UUID }

func (earlyCallPresence) PeerIDs(context.Context, uuid.UUID) ([]uuid.UUID, error) { return nil, nil }
func (p earlyCallPresence) RecipientID(context.Context, uuid.UUID, uuid.UUID) (uuid.UUID, error) {
	return p.recipient, nil
}

type earlyCallCoordinator struct{}

func (earlyCallCoordinator) Connect(context.Context, uuid.UUID, string) (bool, error) {
	return true, nil
}
func (earlyCallCoordinator) Disconnect(context.Context, uuid.UUID, string) (bool, error) {
	return true, nil
}
func (earlyCallCoordinator) Online(context.Context, []uuid.UUID) (map[uuid.UUID]bool, error) {
	return map[uuid.UUID]bool{}, nil
}
func (earlyCallCoordinator) Publish(context.Context, uuid.UUID, bool) error { return nil }
func (earlyCallCoordinator) AllowPresenceRefresh(context.Context, uuid.UUID) (bool, error) {
	return true, nil
}
func (earlyCallCoordinator) AllowRead(context.Context, uuid.UUID) (bool, error)   { return true, nil }
func (earlyCallCoordinator) AllowCall(context.Context, uuid.UUID) (bool, error)   { return true, nil }
func (earlyCallCoordinator) AllowSignal(context.Context, uuid.UUID) (bool, error) { return true, nil }
func (earlyCallCoordinator) AcquireCallAdmission(context.Context, []uuid.UUID) (string, error) {
	return "admission", nil
}
func (earlyCallCoordinator) ReleaseCallAdmission(context.Context, []uuid.UUID, string) {}

type blockedPresencePublication struct {
	earlyCallCoordinator
	entered chan struct{}
	release chan struct{}
}

type failedPresenceConnection struct {
	earlyCallCoordinator
	entered chan struct{}
	release chan struct{}
}

func (c *failedPresenceConnection) Connect(ctx context.Context, _ uuid.UUID, _ string) (bool, error) {
	close(c.entered)
	select {
	case <-c.release:
		return false, errors.New("presence unavailable")
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

func (c *blockedPresencePublication) Publish(_ context.Context, _ uuid.UUID, online bool) error {
	if online {
		close(c.entered)
		<-c.release
	}
	return nil
}

type trackedSocketBudget struct {
	released chan string
	admitted chan application.SocketLease
}

func TestSocketLeaseLossInterruptsLiveConnection(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	budget := &trackedSocketBudget{released: make(chan string, 2), admitted: make(chan application.SocketLease, 1)}
	handler := NewHandler(t.Context(), application.NewHub(nil, nil, nil, nil, nil, nil, nil), sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), budget, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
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
	lease := <-budget.admitted
	if lease.DeviceID != "browser-device" || lease.ConnectionID == "" {
		t.Fatal("missing socket identity")
	}
	close(lease.Lost)
	select {
	case id := <-budget.released:
		if id != lease.ConnectionID {
			t.Fatal("released wrong socket")
		}
	case <-time.After(time.Second):
		t.Fatal("socket not released")
	}
	if _, _, err := conn.ReadMessage(); err == nil {
		t.Fatal("socket still open")
	}
	handler.Wait()
	if len(budget.released) != 0 {
		t.Fatal("duplicate release")
	}
}

type observingRegistrationHub struct {
	*application.Hub
	attempts chan struct{}
}

func (h *observingRegistrationHub) Register(ctx context.Context, client application.Client) *application.Registration {
	h.attempts <- struct{}{}
	return h.Hub.Register(ctx, client)
}

func (*trackedSocketBudget) ConsumeWebSocketTicket(context.Context, string) (bool, error) {
	return true, nil
}
func (b *trackedSocketBudget) AllowConnection(_ context.Context, lease application.SocketLease) (bool, error) {
	if b.admitted != nil {
		b.admitted <- lease
	}
	return true, nil
}
func (b *trackedSocketBudget) ReleaseConnection(_ context.Context, _ uuid.UUID, id string) error {
	b.released <- id
	return nil
}

func TestSocketRegistrationWaitIsCancelledWhilePresenceStripeHeld(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		name := "peer disconnect"
		if shutdown {
			name = "server shutdown"
		}
		t.Run(name, func(t *testing.T) {
			secret := []byte("01234567890123456789012345678901")
			userID := uuid.New()
			coord := &blockedPresencePublication{entered: make(chan struct{}), release: make(chan struct{})}
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(coord.release) }) }
			defer release()
			budget := &trackedSocketBudget{released: make(chan string, 2)}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			hub := application.NewHub(nil, nil, coord, nil, nil, nil, nil)
			handler := NewHandler(ctx, hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), budget, map[string]struct{}{"https://chat.localhost": {}})
			observer := &observingRegistrationHub{Hub: hub, attempts: make(chan struct{}, 2)}
			handler.hub = observer
			server := httptest.NewServer(handler)
			defer server.Close()
			ticket := func() string {
				value, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{
					BrowserID: uuid.NewString(), BrowserGeneration: uuid.NewString(), SessionVersion: 3,
					DeviceID: uuid.NewString(), Purpose: "websocket",
					RegisteredClaims: jwt.RegisteredClaims{Subject: userID.String(), ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute))},
				}).SignedString(secret)
				if err != nil {
					t.Fatal(err)
				}
				return value
			}
			dial := func() *websocket.Conn {
				conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, ticket()), http.Header{"Origin": []string{"https://chat.localhost"}})
				if err != nil {
					if response != nil {
						response.Body.Close()
					}
					t.Fatal(err)
				}
				return conn
			}
			first := dial()
			defer first.Close()
			<-observer.attempts
			<-coord.entered
			second := dial()
			defer second.Close()
			<-observer.attempts
			if shutdown {
				cancel()
			} else {
				_ = second.Close()
			}
			select {
			case <-budget.released:
			case <-time.After(time.Second):
				t.Fatal("waiting socket did not release its lease while stripe remained held")
			}
			release()
		})
	}
}

func TestSocketRejectsQueuedCommandsWhenPresenceRegistrationFails(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	coord := &failedPresenceConnection{entered: make(chan struct{}), release: make(chan struct{})}
	calls := &earlyCallRegistry{started: make(chan application.Call, 1), ended: make(chan string, 1)}
	hub := application.NewHub(nil, earlyCallPresence{recipient: uuid.New()}, coord, nil, nil, calls, nil)
	budget := &trackedSocketBudget{released: make(chan string, 1)}
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), budget, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer conn.Close()
	<-coord.entered
	command := `{"version":4,"type":"call.start","request_id":"early","payload":{"conversation_id":"` + uuid.NewString() + `"}}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(command)); err != nil {
		close(coord.release)
		t.Fatal(err)
	}
	close(coord.release)
	select {
	case <-budget.released:
	case <-time.After(time.Second):
		t.Fatal("socket did not close after presence registration failed")
	}
	select {
	case <-calls.started:
		t.Fatal("queued call started without presence registration")
	default:
	}
}

type burstCommandHub struct {
	*application.Hub
	client    chan *client
	entered   chan struct{}
	release   chan struct{}
	processed chan string
	started   chan struct{}
	once      sync.Once
}

func (h *burstCommandHub) Register(ctx context.Context, connection application.Client) *application.Registration {
	h.client <- connection.(*client)
	return h.Hub.Register(ctx, connection)
}

func (h *burstCommandHub) HandleVersion(ctx context.Context, _ application.Client, _ int, payload []byte) error {
	var command struct {
		RequestID string `json:"request_id"`
	}
	if err := json.Unmarshal(payload, &command); err != nil {
		return err
	}
	if h.started != nil {
		select {
		case h.started <- struct{}{}:
		default:
		}
	}
	h.once.Do(func() {
		close(h.entered)
		select {
		case <-h.release:
		case <-ctx.Done():
		}
	})
	if err := ctx.Err(); err != nil {
		return err
	}
	h.processed <- command.RequestID
	return nil
}

type boundedTestBudget struct {
	mu     sync.Mutex
	active map[string]bool
}

func (*boundedTestBudget) ConsumeWebSocketTicket(context.Context, string) (bool, error) {
	return true, nil
}
func (b *boundedTestBudget) AllowConnection(_ context.Context, lease application.SocketLease) (bool, error) {
	id := lease.ConnectionID
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.active) >= 8 {
		return false, nil
	}
	b.active[id] = true
	return true, nil
}
func (b *boundedTestBudget) ReleaseConnection(_ context.Context, _ uuid.UUID, id string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.active, id)
	return nil
}

func TestMaxSizeCommandBudgetAcrossEightLiveSockets(t *testing.T) {
	const sockets = 8
	secret, userID := []byte("01234567890123456789012345678901"), uuid.New()
	hub := application.NewHub(nil, nil, nil, nil, nil, nil, nil)
	gate := &burstCommandHub{Hub: hub, client: make(chan *client, sockets), entered: make(chan struct{}), release: make(chan struct{}), started: make(chan struct{}, sockets), processed: make(chan string, sockets*6)}
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(gate.release) }) }
	budget := &boundedTestBudget{active: make(map[string]bool)}
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), budget, map[string]struct{}{"https://chat.localhost": {}})
	handler.hub = gate
	server := httptest.NewServer(handler)
	defer server.Close()
	var conns []*websocket.Conn
	defer func() {
		release()
		for _, conn := range conns {
			_ = conn.Close()
		}
		done := make(chan struct{})
		go func() { handler.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("socket pumps did not terminate")
		}
	}()
	ticket := func() string {
		value, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{
			BrowserID: uuid.NewString(), BrowserGeneration: uuid.NewString(), SessionVersion: 3,
			DeviceID: uuid.NewString(), Purpose: "websocket",
			RegisteredClaims: jwt.RegisteredClaims{Subject: userID.String(), ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute))},
		}).SignedString(secret)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	frame := func(id string) []byte {
		prefix := `{"version":4,"type":"presence.refresh","request_id":"` + id + `","payload":{"padding":"`
		suffix := `"}}`
		return []byte(prefix + strings.Repeat("x", maxFrameSize-len(prefix)-len(suffix)) + suffix)
	}
	total := 0
	for i := 0; i < sockets; i++ {
		conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, ticket()), http.Header{"Origin": []string{"https://chat.localhost"}})
		if err != nil {
			if response != nil {
				response.Body.Close()
			}
			t.Fatalf("socket %d: %v", i, err)
		}
		conns = append(conns, conn)
		c := <-gate.client
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, _, err := conn.ReadMessage(); err != nil {
			t.Fatalf("socket %d snapshot: %v", i, err)
		}
		if err := conn.WriteMessage(websocket.TextMessage, frame("first")); err != nil {
			t.Fatal(err)
		}
		select {
		case <-gate.started:
		case <-time.After(time.Second):
			t.Fatalf("socket %d command did not start", i)
		}
		for j := 0; j < maxQueuedCommandBytes/maxFrameSize; j++ {
			if err := conn.WriteMessage(websocket.TextMessage, frame(strconv.Itoa(j))); err != nil {
				t.Fatal(err)
			}
		}
		overflowID := "overflow-" + strconv.Itoa(i)
		if err := conn.WriteMessage(websocket.TextMessage, frame(overflowID)); err != nil {
			t.Fatal(err)
		}
		var rejection struct {
			Type      string `json:"type"`
			RequestID string `json:"request_id"`
			Payload   struct {
				Error string `json:"error"`
			} `json:"payload"`
		}
		if err := conn.ReadJSON(&rejection); err != nil || rejection.Type != "message.rejected" || rejection.RequestID != overflowID || rejection.Payload.Error != "server busy; retry" {
			t.Fatalf("socket %d byte limit rejection = %+v, error %v", i, rejection, err)
		}
		c.commandQueueMu.Lock()
		queued := c.queuedCommandBytes
		c.commandQueueMu.Unlock()
		if queued != maxQueuedCommandBytes {
			t.Fatalf("socket %d queued bytes = %d, want %d", i, queued, maxQueuedCommandBytes)
		}
		total += queued
	}
	if total != sockets*maxQueuedCommandBytes {
		t.Fatalf("total queued command bytes = %d", total)
	}
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, ticket()), http.Header{"Origin": []string{"https://chat.localhost"}})
	if conn != nil {
		conn.Close()
	}
	if err == nil || response == nil || response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("ninth socket response = %v, error %v", response, err)
	}
	response.Body.Close()
}

func TestSocketCommandBurstRejectsOverflowAndReadsControlFrames(t *testing.T) {
	for _, test := range []struct {
		name      string
		count     int
		closeBusy bool
	}{
		{name: "ordinary burst", count: 32},
		{name: "explicit overload rejection", count: commandBufferSize + 32},
		{name: "close while saturated", count: commandBufferSize + 1, closeBusy: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			count := test.count
			secret := []byte("01234567890123456789012345678901")
			hub := application.NewHub(nil, nil, nil, nil, nil, nil, nil)
			gate := &burstCommandHub{Hub: hub, client: make(chan *client, 1), entered: make(chan struct{}), release: make(chan struct{}), processed: make(chan string, count)}
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(gate.release) }) }
			defer release()
			budget := &trackedSocketBudget{released: make(chan string, 1)}
			handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), budget, map[string]struct{}{"https://chat.localhost": {}})
			handler.hub = gate
			server := httptest.NewServer(handler)
			defer server.Close()
			conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
			if err != nil {
				if response != nil {
					response.Body.Close()
				}
				t.Fatal(err)
			}
			defer conn.Close()
			serverClient := <-gate.client
			_ = conn.SetReadDeadline(time.Now().Add(4 * time.Second))
			if _, _, err := conn.ReadMessage(); err != nil {
				t.Fatalf("initial snapshot: %v", err)
			}
			pong := make(chan string, 1)
			conn.SetPongHandler(func(value string) error { pong <- value; return nil })
			type rejection struct {
				Type      string `json:"type"`
				RequestID string `json:"request_id"`
				Payload   struct {
					Error string `json:"error"`
				} `json:"payload"`
			}
			rejected := make(chan rejection, count)
			readDone := make(chan struct{})
			go func() {
				defer close(readDone)
				for {
					var event rejection
					if err := conn.ReadJSON(&event); err != nil {
						return
					}
					rejected <- event
				}
			}()
			for i := 0; i < count; i++ {
				frame := `{"version":4,"type":"presence.refresh","request_id":"` + strconv.Itoa(i) + `"}`
				if test.name == "explicit overload rejection" && i == commandBufferSize+1 {
					frame = `{"version":4,"type":"call.start","request_id":"` + strconv.Itoa(i) + `","payload":{}}`
				}
				if test.name == "explicit overload rejection" && i == commandBufferSize+2 {
					frame = `{"version":4,"type":"presence.refresh","request_id":"` + strconv.Itoa(i) + `","REQUEST_ID":"ambiguous"}`
				}
				if test.name == "explicit overload rejection" && i == commandBufferSize+3 {
					frame = `{"version":4,"type":"message.send","request_id":"` + strings.Repeat("<", 30000) + `","payload":{}}`
				}
				if err := conn.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
					t.Fatalf("send command %d: %v", i, err)
				}
				if i == 0 {
					<-gate.entered
				}
			}
			wantQueued := count - 1
			if wantQueued > commandBufferSize {
				wantQueued = commandBufferSize
			}
			deadline := time.Now().Add(time.Second)
			for len(serverClient.commands) != wantQueued && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if got := len(serverClient.commands); got != wantQueued || serverClient.IsClosed() {
				t.Fatalf("queued commands = %d, want %d; closed=%t", got, wantQueued, serverClient.IsClosed())
			}
			if err := conn.WriteControl(websocket.PingMessage, []byte("while-busy"), time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			select {
			case value := <-pong:
				if value != "while-busy" {
					t.Fatalf("pong = %q", value)
				}
			case <-time.After(time.Second):
				t.Fatal("ping was not answered while the command queue was full")
			}
			accepted := wantQueued + 1
			for i := accepted; i < count; i++ {
				select {
				case event := <-rejected:
					wantType, wantID := "message.rejected", strconv.Itoa(i)
					if i == commandBufferSize+1 {
						wantType = "call.rejected"
					}
					if i == commandBufferSize+2 {
						wantID = ""
					}
					if i == commandBufferSize+3 {
						wantID = strings.Repeat("<", 30000)
					}
					if event.Type != wantType || event.RequestID != wantID || event.Payload.Error != "server busy; retry" {
						t.Fatalf("rejection for %d = %+v", i, event)
					}
				case <-time.After(time.Second):
					t.Fatalf("command %d was silently dropped", i)
				}
			}
			if test.closeBusy {
				if err := conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second)); err != nil {
					t.Fatal(err)
				}
				select {
				case <-budget.released:
				case <-time.After(time.Second):
					t.Fatal("close frame was not processed while command queue was full")
				}
				select {
				case <-readDone:
				case <-time.After(time.Second):
					t.Fatal("socket reader did not terminate")
				}
				return
			}
			release()
			for i := 0; i < accepted; i++ {
				select {
				case got := <-gate.processed:
					if got != strconv.Itoa(i) {
						t.Fatalf("processed command %d = %q", i, got)
					}
				case <-time.After(time.Second):
					t.Fatalf("command %d was not processed", i)
				}
			}
			if serverClient.IsClosed() {
				t.Fatal("connection closed during burst")
			}
			_ = conn.Close()
			<-readDone
			done := make(chan struct{})
			go func() { handler.Wait(); close(done) }()
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("socket pumps did not terminate")
			}
		})
	}
}

func TestSocketOverloadClosesExplicitlyWhenRejectionQueueIsFull(t *testing.T) {
	result := make(chan bool, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		socket, err := (&websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}).Upgrade(w, r, nil)
		if err != nil {
			result <- true
			return
		}
		defer socket.Close()
		c := &client{socket: socket, protocol: application.ProtocolVersion, rejections: make(chan []byte, 1)}
		c.rejections <- []byte(`{}`)
		result <- c.rejectOverloadedCommand([]byte(`{"version":4,"type":"message.send","request_id":"overflow","payload":{}}`))
	}))
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, "unused"), nil)
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	_, _, err = conn.ReadMessage()
	var closeErr *websocket.CloseError
	if !errors.As(err, &closeErr) || closeErr.Code != websocket.CloseTryAgainLater || closeErr.Text != "server busy" {
		t.Fatalf("overload close = %v, want 1013 server busy", err)
	}
	if <-result {
		t.Fatal("full rejection queue was reported as accepted")
	}
}

func TestSocketQueueByteBudgetsAcrossConnectionLimit(t *testing.T) {
	const connectionBudget = 8
	total := 0
	for i := 0; i < connectionBudget; i++ {
		c := &client{
			protocol: application.ProtocolVersion, commands: make(chan []byte, commandBufferSize),
			rejections: make(chan []byte, commandBufferSize), send: make(chan []byte, 16),
			closeRequest: make(chan struct{}, 1),
		}
		frame := make([]byte, maxFrameSize)
		for j := 0; j < maxQueuedCommandBytes/maxFrameSize; j++ {
			if !c.enqueueCommand(frame) {
				t.Fatalf("connection %d rejected frame %d before byte budget", i, j)
			}
		}
		if c.enqueueCommand(frame) || c.queuedCommandBytes != maxQueuedCommandBytes {
			t.Fatalf("connection %d command bytes = %d", i, c.queuedCommandBytes)
		}
		command, err := json.Marshal(map[string]any{"version": 4, "type": "message.send", "request_id": strings.Repeat("<", 16000), "payload": map[string]any{}})
		if err != nil || !c.rejectOverloadedCommand(command) {
			t.Fatalf("connection %d first rejection: %v", i, err)
		}
		rejectionSize := c.queuedRejectionBytes
		for c.queuedRejectionBytes+rejectionSize <= maxQueuedRejectionBytes && len(c.rejections) < cap(c.rejections) {
			if !c.rejectOverloadedCommand(command) {
				t.Fatalf("connection %d rejection refused before byte budget", i)
			}
		}
		if c.queuedRejectionBytes > maxQueuedRejectionBytes || c.queuedRejectionBytes+rejectionSize <= maxQueuedRejectionBytes {
			t.Fatalf("connection %d rejection bytes = %d", i, c.queuedRejectionBytes)
		}
		event := strings.Repeat("x", maxQueuedSendBytes/cap(c.send)-2)
		for j := 0; j < cap(c.send); j++ {
			if !c.SendJSON(event) {
				t.Fatalf("connection %d event %d rejected before byte budget", i, j)
			}
		}
		if c.queuedSendBytes != maxQueuedSendBytes || c.SendJSON("overflow") || !c.IsClosed() {
			t.Fatalf("connection %d outbound bytes = %d, closed = %t", i, c.queuedSendBytes, c.IsClosed())
		}
		total += c.queuedCommandBytes + c.queuedRejectionBytes + c.queuedSendBytes
	}
	limit := connectionBudget * (maxQueuedCommandBytes + maxQueuedRejectionBytes + maxQueuedSendBytes)
	if total > limit {
		t.Fatalf("total queued bytes = %d, limit = %d", total, limit)
	}
}

func TestSocketLongRequestIDsRemainCorrelated(t *testing.T) {
	for _, size := range []int{128, 129, 30000} {
		t.Run(strconv.Itoa(size), func(t *testing.T) {
			secret := []byte("01234567890123456789012345678901")
			handler := newNetworkHandler(secret, &networkTicketConsumer{allow: true})
			server := httptest.NewServer(handler)
			defer server.Close()
			conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
			if err != nil {
				if response != nil {
					response.Body.Close()
				}
				t.Fatal(err)
			}
			defer conn.Close()
			_ = conn.SetReadDeadline(time.Now().Add(time.Second))
			if _, _, err := conn.ReadMessage(); err != nil {
				t.Fatal(err)
			}
			requestID := strings.Repeat("<", size)
			frame := `{"version":4,"type":"message.reply.send","request_id":"` + requestID + `","payload":{}}`
			if err := conn.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
				t.Fatal(err)
			}
			_, payload, err := conn.ReadMessage()
			var rejection struct {
				Type      string `json:"type"`
				RequestID string `json:"request_id"`
			}
			if err != nil || json.Unmarshal(payload, &rejection) != nil || rejection.Type != "message.rejected" || rejection.RequestID != requestID {
				t.Fatalf("allowed request ID rejection = %+v, error %v", rejection, err)
			}
		})
	}
}

type reconciliationTransportCoordinator struct{ earlyCallCoordinator }

func (reconciliationTransportCoordinator) AllowReconciliation(context.Context, uuid.UUID) (bool, error) {
	return true, nil
}

type fullReconciliationRepository struct {
	result application.Reconciliation
	limits chan int
}

func (r *fullReconciliationRepository) Reconcile(_ context.Context, _, _ uuid.UUID, _ int64, limit int) (application.Reconciliation, error) {
	r.limits <- limit
	return r.result, nil
}

func TestSocketReconcilesHundredMaximumMessagesWithJSONEscaping(t *testing.T) {
	const count = application.ReconciliationMessageLimit
	secret := []byte("01234567890123456789012345678901")
	conversationID := uuid.New()
	body := strings.Repeat("@x", messaging.MaxMentions) + strings.Repeat("<", 4096-2*messaging.MaxMentions)
	mentions := make([]messaging.Mention, messaging.MaxMentions)
	for i := range mentions {
		mentions[i] = messaging.Mention{UserID: uuid.New(), Start: i * 2, End: i*2 + 2}
	}
	if len(body) != 4096 || !messaging.ValidateMentions(body, mentions) || !messaging.ValidateContent("text", body, mentions) {
		t.Fatal("maximum-size message fixture is invalid")
	}
	result := application.Reconciliation{Messages: make([]messaging.Message, count), NextAfterSequence: count, HighWatermark: count + 1, HasMore: true, OwnReadSequence: 4, PeerReadSequence: 3}
	for i := range result.Messages {
		id := uuid.New()
		result.Messages[i] = messaging.Message{
			ID: uuid.New(), ConversationID: conversationID, SenderID: uuid.New(),
			ClientMessageID: strconv.Itoa(i) + strings.Repeat("<", 128-len(strconv.Itoa(i))),
			Sequence:        int64(i + 1), Body: body, BodyFormat: "basic_v1", CreatedAt: time.Unix(1, 0).UTC(),
			Kind: "user", ContentType: "text", Mentions: mentions, ReplyToMessageID: &id,
		}
	}
	for i := 0; i < 15; i++ {
		result.PeerReadCursors = append(result.PeerReadCursors, application.PeerReadCursor{UserID: uuid.New(), Sequence: int64(i + 1), VisibleFromSequence: 1})
	}
	repository := &fullReconciliationRepository{result: result, limits: make(chan int, 1)}
	hub := application.NewHubWithReconciliationAndLogger(nil, nil, reconciliationTransportCoordinator{}, nil, nil, repository, nil, nil, slog.Default())
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &trackedSocketBudget{released: make(chan string, 1)}, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	requestID := strings.Repeat("<", 30000)
	frame := `{"version":4,"type":"conversation.reconcile","request_id":"` + requestID + `","payload":{"conversation_id":"` + conversationID.String() + `","after_sequence":0}}`
	if len(frame) > maxFrameSize {
		t.Fatalf("fixture command exceeds frame limit: %d", len(frame))
	}
	if err := conn.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
		t.Fatal(err)
	}
	_, encoded, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("maximum reconciliation did not arrive: %v", err)
	}
	if len(encoded) < count*(4096-2*messaging.MaxMentions)*6 || len(encoded) > maxQueuedSendBytes {
		t.Fatalf("escaped reconciliation size = %d", len(encoded))
	}
	var event struct {
		Version   int                        `json:"version"`
		Type      string                     `json:"type"`
		RequestID string                     `json:"request_id"`
		Payload   application.Reconciliation `json:"payload"`
	}
	if err := json.Unmarshal(encoded, &event); err != nil {
		t.Fatal(err)
	}
	if event.Version != 4 || event.Type != "conversation.reconciled" || event.RequestID != requestID || event.Payload.ConversationID != conversationID || !event.Payload.HasMore || event.Payload.NextAfterSequence != count || len(event.Payload.Messages) != count || len(event.Payload.PeerReadCursors) != 15 {
		t.Fatalf("reconciliation metadata: version=%d type=%q request match=%t messages=%d cursors=%d hasMore=%t", event.Version, event.Type, event.RequestID == requestID, len(event.Payload.Messages), len(event.Payload.PeerReadCursors), event.Payload.HasMore)
	}
	for i, message := range event.Payload.Messages {
		want := result.Messages[i]
		if message.ID != want.ID || message.Sequence != want.Sequence || message.Body != body || message.ClientMessageID != want.ClientMessageID || len(message.Mentions) != messaging.MaxMentions || message.ReplyToMessageID == nil || *message.ReplyToMessageID != *want.ReplyToMessageID {
			t.Fatalf("reconciled message %d did not survive transport", i)
		}
	}
	if limit := <-repository.limits; limit != count {
		t.Fatalf("reconciliation limit = %d, want %d", limit, count)
	}
	if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"version":4,"type":"message.reply.send","request_id":"after","payload":{}}`)); err != nil {
		t.Fatal(err)
	}
	var rejection struct {
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
	}
	if err := conn.ReadJSON(&rejection); err != nil || rejection.Type != "message.rejected" || rejection.RequestID != "after" {
		t.Fatalf("socket after reconciliation = %+v, error %v", rejection, err)
	}
}

type largeSnapshotPresence struct{ peers []uuid.UUID }

func (p largeSnapshotPresence) PeerIDs(context.Context, uuid.UUID) ([]uuid.UUID, error) {
	return p.peers, nil
}
func (largeSnapshotPresence) RecipientID(context.Context, uuid.UUID, uuid.UUID) (uuid.UUID, error) {
	return uuid.Nil, nil
}

type allOnlineSnapshotCoordinator struct{ earlyCallCoordinator }

func (allOnlineSnapshotCoordinator) Online(_ context.Context, ids []uuid.UUID) (map[uuid.UUID]bool, error) {
	online := make(map[uuid.UUID]bool, len(ids))
	for _, id := range ids {
		online[id] = true
	}
	return online, nil
}

type selectiveSnapshotCoordinator struct {
	earlyCallCoordinator
	online map[uuid.UUID]bool
}

func (c selectiveSnapshotCoordinator) Online(context.Context, []uuid.UUID) (map[uuid.UUID]bool, error) {
	return c.online, nil
}

func TestSocketStreamsOnlyOnlineSnapshotPeers(t *testing.T) {
	peers := []uuid.UUID{uuid.New(), uuid.New(), uuid.New(), uuid.New()}
	secret := []byte("01234567890123456789012345678901")
	hub := application.NewHub(nil, largeSnapshotPresence{peers: peers}, selectiveSnapshotCoordinator{online: map[uuid.UUID]bool{peers[1]: true, peers[3]: true}}, nil, nil, nil, nil)
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &trackedSocketBudget{released: make(chan string, 1)}, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	var event struct {
		Type    string `json:"type"`
		Payload struct {
			UserIDs []uuid.UUID `json:"user_ids"`
		} `json:"payload"`
	}
	if err := conn.ReadJSON(&event); err != nil || event.Type != "presence.snapshot" || len(event.Payload.UserIDs) != 2 || event.Payload.UserIDs[0] != peers[1] || event.Payload.UserIDs[1] != peers[3] {
		t.Fatalf("selective snapshot = %+v, error %v", event, err)
	}
}

func TestSocketStreamsLargePresenceSnapshotAndRefresh(t *testing.T) {
	const peerCount = 110000
	peers := make([]uuid.UUID, peerCount)
	for i := range peers {
		binary.BigEndian.PutUint64(peers[i][8:], uint64(i+1))
	}
	secret := []byte("01234567890123456789012345678901")
	hub := application.NewHub(nil, largeSnapshotPresence{peers: peers}, allOnlineSnapshotCoordinator{}, nil, nil, nil, nil)
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &trackedSocketBudget{released: make(chan string, 1)}, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
	readSnapshot := func() {
		t.Helper()
		_, encoded, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("large snapshot did not arrive: %v", err)
		}
		if len(encoded) <= maxQueuedSendBytes {
			t.Fatalf("snapshot size = %d, want greater than %d", len(encoded), maxQueuedSendBytes)
		}
		var event struct {
			Version int    `json:"version"`
			Type    string `json:"type"`
			Payload struct {
				UserIDs []uuid.UUID `json:"user_ids"`
			} `json:"payload"`
		}
		if err := json.Unmarshal(encoded, &event); err != nil || event.Version != 4 || event.Type != "presence.snapshot" || len(event.Payload.UserIDs) != len(peers) {
			t.Fatalf("large snapshot metadata: version=%d type=%q count=%d error=%v", event.Version, event.Type, len(event.Payload.UserIDs), err)
		}
		for i, id := range event.Payload.UserIDs {
			if id != peers[i] {
				t.Fatalf("snapshot peer mismatch at %d", i)
			}
		}
	}
	readSnapshot()
	if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"version":4,"type":"presence.refresh","request_id":"refresh"}`)); err != nil {
		t.Fatal(err)
	}
	readSnapshot()
}

func TestSocketOutboundOversizeClosesExplicitly(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	hub := application.NewHub(nil, nil, nil, nil, nil, nil, nil)
	gate := &burstCommandHub{Hub: hub, client: make(chan *client, 1), entered: make(chan struct{}), release: make(chan struct{}), processed: make(chan string, 1)}
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &trackedSocketBudget{released: make(chan string, 1)}, map[string]struct{}{"https://chat.localhost": {}})
	handler.hub = gate
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer conn.Close()
	c := <-gate.client
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	if c.SendJSON(strings.Repeat("x", maxQueuedSendBytes)) {
		t.Fatal("oversized outbound event was accepted")
	}
	_, _, err = conn.ReadMessage()
	var closeErr *websocket.CloseError
	if !errors.As(err, &closeErr) || closeErr.Code != websocket.CloseMessageTooBig || closeErr.Text != "outbound event too large" {
		t.Fatalf("outbound oversize close = %v", err)
	}
}

type earlyCallRegistry struct {
	started      chan application.Call
	ended        chan string
	startEntered chan struct{}
	cancelled    chan struct{}
	releaseStart chan struct{}
}

func (r *earlyCallRegistry) Start(ctx context.Context, call application.Call, _ string) (application.Call, error) {
	if r.startEntered != nil {
		close(r.startEntered)
		<-ctx.Done()
		close(r.cancelled)
		<-r.releaseStart
	}
	r.started <- call
	return call, nil
}
func (*earlyCallRegistry) Accept(context.Context, uuid.UUID, uuid.UUID, string, string) (application.Call, error) {
	return application.Call{}, application.ErrCallUnavailable
}
func (*earlyCallRegistry) Decline(context.Context, uuid.UUID, uuid.UUID, string, string) (application.Call, error) {
	return application.Call{}, application.ErrCallUnavailable
}
func (*earlyCallRegistry) Cancel(context.Context, uuid.UUID, uuid.UUID, string, string) (application.Call, error) {
	return application.Call{}, application.ErrCallUnavailable
}
func (*earlyCallRegistry) End(context.Context, uuid.UUID, uuid.UUID, string, string) (application.Call, error) {
	return application.Call{}, application.ErrCallUnavailable
}
func (r *earlyCallRegistry) EndByDevice(_ context.Context, _ uuid.UUID, _ string, connectionID string) ([]application.Call, error) {
	r.ended <- connectionID
	return nil, nil
}
func (*earlyCallRegistry) Get(context.Context, uuid.UUID) (application.Call, error) {
	return application.Call{}, application.ErrCallNotFound
}
func (*earlyCallRegistry) PublishCall(context.Context, application.CallChange) error { return nil }

func TestServeHTTPRegistersBeforeEarlyCallAndCleansUpOnDisconnect(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	calls := &earlyCallRegistry{started: make(chan application.Call, 1), ended: make(chan string, 1)}
	hub := application.NewHub(nil, earlyCallPresence{recipient: uuid.New()}, earlyCallCoordinator{}, nil, nil, calls, nil)
	gate := &gatedRegistrationHub{Hub: hub, entered: make(chan struct{}), release: make(chan struct{})}
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &networkTicketConsumer{allow: true}, map[string]struct{}{"https://chat.localhost": {}})
	handler.hub = gate
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer conn.Close()
	<-gate.entered
	command := `{"version":4,"type":"call.start","request_id":"early","payload":{"conversation_id":"` + uuid.NewString() + `"}}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(command)); err != nil {
		close(gate.release)
		t.Fatal(err)
	}
	select {
	case <-calls.started:
		close(gate.release)
		t.Fatal("call started before registration")
	default:
	}
	close(gate.release)
	var started application.Call
	select {
	case started = <-calls.started:
	case <-time.After(time.Second):
		t.Fatal("early command was not processed after registration")
	}
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	for {
		var event struct {
			Type string `json:"type"`
		}
		if err := conn.ReadJSON(&event); err != nil {
			t.Fatalf("caller did not receive call.ringing: %v", err)
		}
		if event.Type == "call.ringing" {
			break
		}
	}
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case connectionID := <-calls.ended:
		if connectionID == "" || connectionID != started.CallerConnectionID {
			t.Fatalf("cleaned connection = %q, caller = %q", connectionID, started.CallerConnectionID)
		}
	case <-time.After(time.Second):
		t.Fatal("disconnect did not clean up the early call owner")
	}
	if gate.violation.Load() {
		t.Fatal("command reached the hub before registration")
	}
}

func TestServeHTTPDisconnectBeforeRegistrationCompletesCleansUp(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	calls := &earlyCallRegistry{started: make(chan application.Call, 1), ended: make(chan string, 1)}
	hub := application.NewHub(nil, earlyCallPresence{recipient: uuid.New()}, earlyCallCoordinator{}, nil, nil, calls, nil)
	gate := &gatedRegistrationHub{Hub: hub, entered: make(chan struct{}), release: make(chan struct{})}
	defer close(gate.release)
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &networkTicketConsumer{allow: true}, map[string]struct{}{"https://chat.localhost": {}})
	handler.hub = gate
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	<-gate.entered
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { handler.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("connection goroutines remained after disconnect")
	}
	select {
	case <-calls.started:
		t.Fatal("disconnect unexpectedly started a call")
	default:
	}
	select {
	case <-calls.ended:
		t.Fatal("unregistered connection unexpectedly ran call cleanup")
	default:
	}
}

func TestSocketCleanupWaitsForInFlightCallReservation(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	calls := &earlyCallRegistry{started: make(chan application.Call, 1), ended: make(chan string, 1), startEntered: make(chan struct{}), cancelled: make(chan struct{}), releaseStart: make(chan struct{})}
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(calls.releaseStart) }) }
	defer release()
	hub := application.NewHub(nil, earlyCallPresence{recipient: uuid.New()}, earlyCallCoordinator{}, nil, nil, calls, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	handler := NewHandler(ctx, hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &networkTicketConsumer{allow: true}, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
	defer server.Close()
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, signedTicket(t, secret, "websocket", time.Now().Add(time.Minute))), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer conn.Close()
	command := `{"version":4,"type":"call.start","request_id":"in-flight","payload":{"conversation_id":"` + uuid.NewString() + `"}}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(command)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-calls.startEntered:
	case <-time.After(time.Second):
		t.Fatal("call reservation did not start")
	}
	cancel()
	select {
	case <-calls.cancelled:
	case <-time.After(time.Second):
		t.Fatal("connection shutdown did not cancel the command")
	}
	select {
	case <-calls.ended:
		t.Fatal("disconnect cleanup ran before in-flight reservation finished")
	default:
	}
	release()
	var started application.Call
	select {
	case started = <-calls.started:
	case <-time.After(time.Second):
		t.Fatal("reservation did not finish")
	}
	select {
	case connectionID := <-calls.ended:
		if connectionID != started.CallerConnectionID {
			t.Fatalf("cleaned connection = %q, caller = %q", connectionID, started.CallerConnectionID)
		}
	case <-time.After(time.Second):
		t.Fatal("disconnect cleanup did not follow reservation")
	}
	done := make(chan struct{})
	go func() { handler.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("connection did not terminate")
	}
}

func (*blockedReplayRepository) AdmitPending(context.Context, uuid.UUID, uuid.UUID, func(messaging.Message) bool) (bool, error) {
	panic("no pending rows")
}

func (r *blockedReplayRepository) PendingIDs(ctx context.Context, _ uuid.UUID, _ messaging.PendingCursor, _ int) (messaging.PendingPage, error) {
	close(r.entered)
	<-ctx.Done()
	close(r.exited)
	return messaging.PendingPage{}, ctx.Err()
}

func (*blockedReplayRepository) MarkDelivered(context.Context, uuid.UUID, []uuid.UUID) error {
	return nil
}

func (*blockedReplayRepository) MessageVisibleTo(context.Context, uuid.UUID, []uuid.UUID) ([]uuid.UUID, error) {
	return nil, nil
}

func TestServeHTTPReadsCommandsAndCancelsReplayOnDisconnect(t *testing.T) {
	secret := []byte("01234567890123456789012345678901")
	delivery := &blockedReplayRepository{entered: make(chan struct{}), exited: make(chan struct{})}
	hub := application.NewHub(nil, nil, nil, delivery, nil, nil, nil)
	handler := NewHandler(context.Background(), hub, sharedauth.NewSessionValidator(sessionVersionReader{version: 3}, secret), &networkTicketConsumer{allow: true}, map[string]struct{}{"https://chat.localhost": {}})
	server := httptest.NewServer(handler)
	defer server.Close()
	ticket, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sharedauth.Claims{
		BrowserID: uuid.NewString(), BrowserGeneration: uuid.NewString(), SessionVersion: 3,
		DeviceID: uuid.NewString(), Purpose: "websocket",
		RegisteredClaims: jwt.RegisteredClaims{Subject: uuid.NewString(), ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute))},
	}).SignedString(secret)
	if err != nil {
		t.Fatal(err)
	}
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: time.Second}).Dial(websocketURL(server.URL, ticket), http.Header{"Origin": []string{"https://chat.localhost"}})
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	var snapshot struct {
		Type string `json:"type"`
	}
	if err := conn.ReadJSON(&snapshot); err != nil || snapshot.Type != "presence.snapshot" {
		t.Fatalf("initial event = %+v, error %v", snapshot, err)
	}
	select {
	case <-delivery.entered:
	case <-time.After(time.Second):
		t.Fatal("replay did not start")
	}
	pong := make(chan string, 1)
	conn.SetPongHandler(func(data string) error { pong <- data; return nil })
	if err := conn.WriteControl(websocket.PingMessage, []byte("during-replay"), time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	command := `{"version":4,"type":"group.call.start","request_id":"during-replay","payload":{"conversation_id":"` + uuid.NewString() + `"}}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(command)); err != nil {
		t.Fatal(err)
	}
	var rejection struct {
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
	}
	if err := conn.ReadJSON(&rejection); err != nil || rejection.Type != "call.rejected" || rejection.RequestID != "during-replay" {
		t.Fatalf("command response = %+v, error %v", rejection, err)
	}
	select {
	case data := <-pong:
		if data != "during-replay" {
			t.Fatalf("pong payload = %q", data)
		}
	case <-time.After(time.Second):
		t.Fatal("ping was not answered during replay")
	}
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-delivery.exited:
	case <-time.After(time.Second):
		t.Fatal("disconnect did not cancel blocked replay")
	}
	done := make(chan struct{})
	go func() { handler.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("connection goroutines did not exit after disconnect")
	}
}

func (c *client) SendReplayJSON(ctx context.Context, value any) bool {
	return c.SendReplay(ctx, func(try func(any, *time.Time) bool) (bool, error) { return try(value, nil), nil })
}

func TestReplayQueueDrainsBacklogLargerThanCapacity(t *testing.T) {
	const capacity, count = 16, 25
	const replayLimit = capacity / 2
	c := &client{send: make(chan []byte, capacity), sendAvailable: make(chan struct{}, 1), closeRequest: make(chan struct{}, 1), done: make(chan struct{}), protocol: application.ProtocolVersion}
	for i := 0; i < replayLimit; i++ {
		if !c.SendReplayJSON(context.Background(), i) {
			t.Fatalf("initial replay %d rejected", i)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan bool, 1)
	go func() {
		for i := replayLimit; i < count; i++ {
			if !c.SendReplayJSON(ctx, i) {
				result <- false
				return
			}
		}
		result <- true
	}()
	for i := 0; i < count; i++ {
		select {
		case payload := <-c.send:
			var got int
			if err := json.Unmarshal(payload, &got); err != nil || got != i {
				t.Fatalf("replay %d = %s, error %v", i, payload, err)
			}
			select {
			case c.sendAvailable <- struct{}{}:
			default:
			}
		case <-time.After(time.Second):
			t.Fatalf("replay stalled at %d", i)
		}
	}
	select {
	case ok := <-result:
		if !ok || len(c.closeRequest) != 0 {
			t.Fatal("backlog caused rejection or closure")
		}
	case <-time.After(time.Second):
		t.Fatal("replay did not finish")
	}
}

func TestReplayReservesCapacityForLiveEvents(t *testing.T) {
	const capacity = 16
	c := &client{send: make(chan []byte, capacity), sendAvailable: make(chan struct{}, 1), closeRequest: make(chan struct{}, 1), done: make(chan struct{}), protocol: application.ProtocolVersion}
	for i := 0; i < capacity/2; i++ {
		if !c.SendReplayJSON(context.Background(), i) {
			t.Fatalf("replay %d rejected", i)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan bool, 1)
	go func() { result <- c.SendReplayJSON(ctx, "waiting") }()
	if !c.SendJSON("live") {
		t.Fatal("live event rejected while replay occupied its reserved capacity")
	}
	if c.IsClosed() || len(c.closeRequest) != 0 || len(c.send) != capacity/2+1 {
		t.Fatal("live admission closed or corrupted the queue")
	}
	for i := 0; i < capacity/2; i++ {
		var got int
		if err := json.Unmarshal(<-c.send, &got); err != nil || got != i {
			t.Fatalf("queued replay %d = %d, error %v", i, got, err)
		}
	}
	if got := string(<-c.send); got != `"live"` {
		t.Fatalf("live event = %s", got)
	}
	c.sendAvailable <- struct{}{}
	select {
	case ok := <-result:
		if !ok || string(<-c.send) != `"waiting"` {
			t.Fatal("waiting replay was not admitted after queue drained")
		}
	case <-time.After(time.Second):
		t.Fatal("replay did not resume")
	}
}

func TestReplayQueueWaitsForCapacityAndHonorsCancellation(t *testing.T) {
	c := &client{send: make(chan []byte, 1), sendAvailable: make(chan struct{}, 1), closeRequest: make(chan struct{}, 1), done: make(chan struct{}), protocol: application.ProtocolVersion}
	if !c.SendReplayJSON(context.Background(), "first") {
		t.Fatal("initial replay was rejected")
	}
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan bool, 1)
	go func() { result <- c.SendReplayJSON(ctx, "second") }()
	// The full queue cannot admit the second event until the writer drains it.
	select {
	case <-result:
		t.Fatal("replay completed while queue was full")
	default:
	}
	if got := string(<-c.send); got != `"first"` {
		t.Fatalf("first payload = %s", got)
	}
	c.sendAvailable <- struct{}{}
	select {
	case accepted := <-result:
		if !accepted {
			t.Fatal("replay rejected after queue drained")
		}
	case <-time.After(time.Second):
		t.Fatal("replay did not resume after queue drained")
	}
	if got := string(<-c.send); got != `"second"` {
		t.Fatalf("second payload = %s", got)
	}
	if !c.SendReplayJSON(context.Background(), "full") {
		t.Fatal("could not refill queue")
	}
	started := make(chan struct{})
	go func() {
		close(started)
		result <- c.SendReplayJSON(ctx, "cancelled")
	}()
	<-started
	cancel()
	select {
	case accepted := <-result:
		if accepted {
			t.Fatal("cancelled replay was admitted")
		}
	case <-time.After(time.Second):
		t.Fatal("cancelled replay remained blocked")
	}
	if got := string(<-c.send); got != `"full"` || len(c.send) != 0 {
		t.Fatalf("queue changed on cancellation: %s", got)
	}
}

func TestReplayQueueUnblocksOnClose(t *testing.T) {
	c := &client{send: make(chan []byte, 1), sendAvailable: make(chan struct{}, 1), closeRequest: make(chan struct{}, 1), done: make(chan struct{}), protocol: application.ProtocolVersion}
	c.send <- []byte(`{}`)
	result := make(chan bool, 1)
	go func() { result <- c.SendReplayJSON(context.Background(), "pending") }()
	c.sendMu.Lock()
	c.closed = true
	c.sendMu.Unlock()
	close(c.done)
	select {
	case accepted := <-result:
		if accepted {
			t.Fatal("closed queue accepted replay")
		}
	case <-time.After(time.Second):
		t.Fatal("replay remained blocked after close")
	}
}

func TestReplayQueueRejectsAfterLiveOverflowRequestsClose(t *testing.T) {
	c := &client{send: make(chan []byte, 1), sendAvailable: make(chan struct{}, 1), closeRequest: make(chan struct{}, 1), done: make(chan struct{}), protocol: application.ProtocolVersion}
	if !c.SendJSON("first") || c.SendJSON("overflow") {
		t.Fatal("live queue did not reject overflow")
	}
	<-c.send
	if c.SendReplayJSON(context.Background(), "pending") {
		t.Fatal("replay admitted after overflow requested closure")
	}
	if len(c.closeRequest) != 1 || len(c.send) != 0 {
		t.Fatal("overflow did not retain the closure request and empty queue")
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
