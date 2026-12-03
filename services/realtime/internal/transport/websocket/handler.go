package websockettransport

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

const (
	// WebRTC SDP can exceed the message-chat frame budget. Signals remain bounded
	// by Hub validation and are never logged.
	maxFrameSize = 32 * 1024
	writeTimeout = 10 * time.Second
	readTimeout  = 60 * time.Second
	pingInterval = 30 * time.Second
	closeTimeout = 5 * time.Second
)

type Handler struct {
	hub                  *application.Hub
	sessions             *sharedauth.SessionValidator
	tickets              TicketConsumer
	origins              map[string]struct{}
	context              context.Context
	sessionCheckInterval time.Duration
	active               sync.WaitGroup
}

type TicketConsumer interface {
	ConsumeWebSocketTicket(context.Context, string) (bool, error)
}

func NewHandler(ctx context.Context, hub *application.Hub, sessions *sharedauth.SessionValidator, tickets TicketConsumer, origins map[string]struct{}) *Handler {
	return &Handler{context: ctx, hub: hub, sessions: sessions, tickets: tickets, origins: origins, sessionCheckInterval: pingInterval}
}

// Wait blocks until all active WebSocket read/write pumps have finished cleanup.
func (h *Handler) Wait() {
	h.active.Wait()
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	identity, err := h.authenticate(r.Context(), r.URL.Query().Get("ticket"))
	if err != nil {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	connectionID := uuid.NewString()
	budget, hasBudget := h.tickets.(application.ConnectionBudget)
	if hasBudget {
		allowed, err := budget.AllowConnection(r.Context(), identity.UserID, connectionID)
		if err != nil {
			http.Error(w, "connection budget unavailable", http.StatusServiceUnavailable)
			return
		}
		if !allowed {
			w.Header().Set("Retry-After", "60")
			http.Error(w, "connection limit exceeded", http.StatusTooManyRequests)
			return
		}
	}
	upgrader := websocket.Upgrader{ReadBufferSize: 1024, WriteBufferSize: 1024, CheckOrigin: func(request *http.Request) bool { _, ok := h.origins[request.Header.Get("Origin")]; return ok }}
	socket, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		if hasBudget {
			_ = budget.ReleaseConnection(context.Background(), identity.UserID, connectionID)
		}
		return
	}
	client := &client{socket: socket, identity: identity, hub: h.hub, send: make(chan []byte, 16), closeRequest: make(chan struct{}, 1), done: make(chan struct{}), budget: budget, connectionID: connectionID, protocol: application.ProtocolVersion, sessions: h.sessions, sessionCheckInterval: h.sessionCheckInterval}
	h.active.Add(2)
	defer h.active.Done()
	go func() {
		defer h.active.Done()
		client.writePump(h.context)
	}()
	h.hub.Add(h.context, client)
	client.readPump(h.context)
}

func (h *Handler) authenticate(ctx context.Context, ticket string) (sharedauth.Identity, error) {
	identity, err := h.sessions.AuthenticateWebSocketTicket(ctx, ticket)
	if err != nil {
		return sharedauth.Identity{}, err
	}
	consumed, err := h.tickets.ConsumeWebSocketTicket(ctx, ticket)
	if err != nil || !consumed {
		return sharedauth.Identity{}, errors.New("invalid websocket ticket")
	}
	return identity, nil
}

type client struct {
	socket       *websocket.Conn
	identity     sharedauth.Identity
	hub          *application.Hub
	send         chan []byte
	closeRequest chan struct{}
	done         chan struct{}
	once         sync.Once
	sendMu       sync.Mutex
	closed       bool
	budget       application.ConnectionBudget
	connectionID string
	protocol     int
	sessions     interface {
		Validate(context.Context, sharedauth.Identity, bool) error
	}
	sessionCheckInterval time.Duration
}

func (c *client) Identity() sharedauth.Identity { return c.identity }
func (c *client) ConnectionID() string          { return c.connectionID }
func (c *client) ProtocolVersion() int          { return c.protocol }
func (c *client) IsClosed() bool {
	c.sendMu.Lock()
	closed := c.closed
	c.sendMu.Unlock()
	return closed
}
func (c *client) Close() {
	c.sendMu.Lock()
	c.closed = true
	c.sendMu.Unlock()
	c.once.Do(func() {
		if c.done != nil {
			close(c.done)
		}
		cleanupCtx, cancel := context.WithTimeout(context.Background(), closeTimeout)
		defer cancel()
		c.hub.Remove(cleanupCtx, c)
		if c.budget != nil {
			_ = c.budget.ReleaseConnection(cleanupCtx, c.identity.UserID, c.connectionID)
		}
		_ = c.socket.Close()
	})
}
func (c *client) SendJSON(value any) bool {
	payload, err := json.Marshal(value)
	if err != nil {
		return false
	}
	if c.protocol != application.ProtocolVersion {
		var envelope map[string]json.RawMessage
		if json.Unmarshal(payload, &envelope) == nil && envelope["version"] != nil {
			version, marshalErr := json.Marshal(c.protocol)
			if marshalErr != nil {
				return false
			}
			envelope["version"] = version
			payload, err = json.Marshal(envelope)
			if err != nil {
				return false
			}
		}
	}
	c.sendMu.Lock()
	if c.closed {
		c.sendMu.Unlock()
		return false
	}
	select {
	case c.send <- payload:
		c.sendMu.Unlock()
		return true
	default:
		// Queue admission can be called while the application owns a group
		// conversation stripe. Defer lifecycle cleanup to the owned write pump
		// rather than calling Hub.Remove on this stack.
		select {
		case c.closeRequest <- struct{}{}:
		default:
		}
		c.sendMu.Unlock()
		return false
	}
}
func (c *client) readPump(ctx context.Context) {
	defer c.Close()
	c.socket.SetReadLimit(maxFrameSize)
	_ = c.socket.SetReadDeadline(time.Now().Add(readTimeout))
	c.socket.SetPongHandler(func(string) error { return c.socket.SetReadDeadline(time.Now().Add(readTimeout)) })
	for {
		messageType, payload, err := c.socket.ReadMessage()
		if err != nil {
			return
		}
		if messageType != websocket.TextMessage {
			_ = c.socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseUnsupportedData, "text frames only"), time.Now().Add(writeTimeout))
			return
		}
		if !json.Valid(payload) {
			_ = c.socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseUnsupportedData, "invalid JSON"), time.Now().Add(writeTimeout))
			return
		}
		var envelope struct {
			Version int    `json:"version"`
			Type    string `json:"type"`
		}
		if json.Unmarshal(payload, &envelope) != nil || envelope.Version != c.protocol {
			_ = c.socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseUnsupportedData, "unsupported protocol version"), time.Now().Add(writeTimeout))
			return
		}
		if envelope.Type != "call.signal" && envelope.Type != "group.call.signal" {
			slog.Info("websocket message received", "user_id", c.identity.UserID, "bytes", len(payload))
		}
		if err := c.hub.HandleVersion(ctx, c, c.protocol, payload); err != nil {
			requestID := ""
			supportRef := uuid.Nil
			var requestError *application.RequestError
			if errors.As(err, &requestError) {
				requestID = requestError.RequestID
				supportRef = requestError.SupportRef
			}
			rejectionType := "message.rejected"
			if len(payload) > 0 {
				var command struct {
					Type string `json:"type"`
				}
				if json.Unmarshal(payload, &command) == nil && (strings.HasPrefix(command.Type, "call.") || strings.HasPrefix(command.Type, "group.call.")) {
					rejectionType = "call.rejected"
				}
			}
			errorMessage := err.Error()
			if rejectionType == "call.rejected" {
				errorMessage = publicRejectionMessage(err)
			}
			responsePayload := map[string]string{"error": errorMessage}
			if supportRef != uuid.Nil {
				responsePayload["support_ref"] = supportRef.String()
			}
			c.SendJSON(struct {
				Version   int               `json:"version"`
				Type      string            `json:"type"`
				RequestID string            `json:"request_id,omitempty"`
				Payload   map[string]string `json:"payload"`
			}{Version: c.protocol, Type: rejectionType, RequestID: requestID, Payload: responsePayload})
		}
	}
}

func publicRejectionMessage(err error) string {
	var requestError *application.RequestError
	if errors.As(err, &requestError) {
		switch {
		case errors.Is(requestError, application.ErrCallBusy):
			return "user is already in a call"
		case errors.Is(requestError, application.ErrCallNotFound):
			return "call not found"
		case errors.Is(requestError, application.ErrCallNotAllowed):
			return "call not allowed"
		case errors.Is(requestError, application.ErrCallTaken):
			return "call already accepted"
		case errors.Is(requestError, application.ErrGroupRoomFull):
			return "group call is full (maximum 4 participants)"
		case errors.Is(requestError, application.ErrCallUnavailable):
			return "call unavailable"
		default:
			return "call unavailable"
		}
	}
	return "request rejected"
}
func (c *client) writePump(ctx context.Context) {
	interval := c.sessionCheckInterval
	if interval <= 0 {
		interval = pingInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	defer c.Close()
	for {
		select {
		case payload := <-c.send:
			_ = c.socket.SetWriteDeadline(time.Now().Add(writeTimeout))
			if c.socket.WriteMessage(websocket.TextMessage, payload) != nil {
				return
			}
		case <-c.closeRequest:
			return
		case <-c.done:
			return
		case <-ticker.C:
			// Tickets are single-use and validate the session only during upgrade.
			// Recheck the shared persisted session version at a bounded cadence and
			// fail closed on database errors so blocked/revoked sessions cannot keep
			// an already-open socket indefinitely.
			validationContext, cancel := context.WithTimeout(ctx, writeTimeout)
			validationErr := error(nil)
			if c.sessions == nil {
				validationErr = sharedauth.ErrSessionInvalid
			} else {
				validationErr = c.sessions.Validate(validationContext, c.identity, true)
			}
			cancel()
			if validationErr != nil {
				return
			}
			if c.socket.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout)) != nil {
				return
			}
		case <-ctx.Done():
			return
		}
	}
}
