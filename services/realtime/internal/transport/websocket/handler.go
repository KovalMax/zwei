package websockettransport

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"github.com/KovalMax/zwei/services/internal/runtime"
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
	// Bounded burst allowance; excess commands receive explicit rejection while
	// the reader remains available for WebSocket control frames.
	commandBufferSize     = 128
	maxQueuedCommandBytes = 128 * 1024
	// A reconciliation may contain 100 maximum-size messages, each expanded
	// sixfold by JSON escaping, plus mention and cursor metadata.
	maxQueuedSendBytes      = 4 * 1024 * 1024
	maxQueuedRejectionBytes = 256 * 1024
)

type Handler struct {
	hub                  socketHub
	sessions             *sharedauth.SessionValidator
	tickets              TicketConsumer
	origins              map[string]struct{}
	context              context.Context
	sessionCheckInterval time.Duration
	active               sync.WaitGroup
}

type socketHub interface {
	Register(context.Context, application.Client) *application.Registration
	Remove(context.Context, application.Client)
	HandleVersion(context.Context, application.Client, int, []byte) error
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
	h.active.Add(1)
	defer h.active.Done()
	identity, err := h.authenticate(r.Context(), r.URL.Query().Get("ticket"))
	if err != nil {
		if errors.Is(err, sharedauth.ErrSessionUnavailable) {
			http.Error(w, "session validation unavailable", http.StatusServiceUnavailable)
			return
		}
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	connectionID := uuid.NewString()
	lost := make(chan struct{})
	budget, hasBudget := h.tickets.(application.ConnectionBudget)
	if hasBudget {
		allowed, err := budget.AllowConnection(r.Context(), application.SocketLease{UserID: identity.UserID, DeviceID: identity.DeviceID, ConnectionID: connectionID, Lost: lost})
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
	upgrader := websocket.Upgrader{HandshakeTimeout: closeTimeout, ReadBufferSize: 1024, WriteBufferSize: 1024, CheckOrigin: func(request *http.Request) bool { _, ok := h.origins[request.Header.Get("Origin")]; return ok }}
	socket, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		if hasBudget {
			releaseCtx, cancel := context.WithTimeout(context.Background(), closeTimeout)
			defer cancel()
			if err := budget.ReleaseConnection(releaseCtx, identity.UserID, connectionID); err != nil {
				slog.Error("websocket upgrade lease release failed")
			}
		}
		return
	}
	runtime.WebSocketUpgraded(w)
	ctx, cancel := context.WithCancel(h.context)
	client := &client{socket: socket, identity: identity, hub: h.hub, send: make(chan []byte, 16), sendAvailable: make(chan struct{}, 1), commands: make(chan []byte, commandBufferSize), rejections: make(chan []byte, commandBufferSize), ready: make(chan struct{}), closeRequest: make(chan struct{}, 1), done: make(chan struct{}), cancel: cancel, budget: budget, connectionID: connectionID, protocol: application.ProtocolVersion, sessions: h.sessions, sessionCheckInterval: h.sessionCheckInterval}
	if hasBudget {
		select {
		case <-lost:
			client.Close()
			return
		default:
		}
		h.active.Add(1)
		go func() {
			defer h.active.Done()
			select {
			case <-client.done:
			case <-lost:
				// Stop admission and interrupt IO before potentially slow
				// command, presence and call cleanup in Close.
				client.RequestClose()
				cancel()
				_ = socket.Close()
			}
		}()
	}
	h.active.Add(3)
	go func() {
		defer h.active.Done()
		client.writePump(ctx)
	}()
	go func() {
		defer h.active.Done()
		registration := h.hub.Register(ctx, client)
		if registration == nil || !registration.Prepare(ctx, h.context) || client.IsClosed() {
			client.Close()
			return
		}
		close(client.ready)
		registration.Replay(ctx)
	}()
	go func() {
		defer h.active.Done()
		client.commandPump(ctx)
	}()
	client.readPump(ctx)
}

func (h *Handler) authenticate(ctx context.Context, ticket string) (sharedauth.Identity, error) {
	identity, err := h.sessions.AuthenticateWebSocketTicket(ctx, ticket)
	if err != nil {
		return sharedauth.Identity{}, err
	}
	consumed, err := h.tickets.ConsumeWebSocketTicket(ctx, ticket)
	if err != nil || !consumed {
		if err != nil {
			slog.ErrorContext(ctx, "websocket ticket consumption failed")
		}
		return sharedauth.Identity{}, errors.New("invalid websocket ticket")
	}
	return identity, nil
}

type client struct {
	socket               *websocket.Conn
	identity             sharedauth.Identity
	hub                  socketHub
	send                 chan []byte
	sendAvailable        chan struct{}
	commands             chan []byte
	rejections           chan []byte
	ready                chan struct{}
	closeRequest         chan struct{}
	done                 chan struct{}
	cancel               context.CancelFunc
	once                 sync.Once
	sendMu               sync.Mutex
	commandMu            sync.Mutex
	commandQueueMu       sync.Mutex
	queuedCommandBytes   int
	queuedSendBytes      int
	queuedRejectionBytes int
	pendingSnapshot      *presenceSnapshotJob
	closed               bool
	closeCode            int
	closeReason          string
	budget               application.ConnectionBudget
	connectionID         string
	protocol             int
	sessions             interface {
		Validate(context.Context, sharedauth.Identity, bool) error
	}
	sessionCheckInterval time.Duration
}

type presenceSnapshotJob struct {
	states map[uuid.UUID]string
	peers  []uuid.UUID
	online map[uuid.UUID]bool
	done   chan bool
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
func (c *client) RequestClose() {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	if !c.closed {
		c.requestCloseLocked()
	}
}
func (c *client) Close() {
	c.sendMu.Lock()
	c.closed = true
	c.sendMu.Unlock()
	c.once.Do(func() {
		if c.cancel != nil {
			c.cancel()
		}
		if c.done != nil {
			close(c.done)
		}
		// A writer can fail while a command is in flight. Cancel it first, then
		// wait for its reservation work before disconnect cleanup runs.
		c.commandMu.Lock()
		cleanupCtx, cancel := context.WithTimeout(context.Background(), closeTimeout)
		defer cancel()
		c.hub.Remove(cleanupCtx, c)
		c.commandMu.Unlock()
		if c.budget != nil {
			budgetCtx, cancelBudget := context.WithTimeout(context.Background(), closeTimeout)
			if err := c.budget.ReleaseConnection(budgetCtx, c.identity.UserID, c.connectionID); err != nil {
				slog.Error("websocket lease release failed")
			}
			cancelBudget()
		}
		_ = c.socket.Close()
	})
}
func (c *client) SendJSON(value any) bool {
	payload, ok := c.marshalEvent(value)
	if !ok {
		return false
	}
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	if c.closed {
		return false
	}
	if cap(payload) > maxQueuedSendBytes-c.queuedSendBytes {
		code, reason := websocket.CloseTryAgainLater, "outbound queue limit"
		if cap(payload) > maxQueuedSendBytes {
			code, reason = websocket.CloseMessageTooBig, "outbound event too large"
		}
		c.requestCloseWithStatusLocked(code, reason)
		return false
	}
	select {
	case c.send <- payload:
		c.queuedSendBytes += cap(payload)
		return true
	default:
		// Queue admission can be called while the application owns a group
		// conversation stripe. Defer lifecycle cleanup to the owned write pump.
		c.requestCloseLocked()
		return false
	}
}

// SendPresenceSnapshot streams the existing v4 frame through the ordinary FIFO
// writer. The caller retains the authorized lookup state until the write
// completes; no full-size JSON or additional visible-ID copy is created.
func (c *client) SendPresenceSnapshot(ctx context.Context, peers []uuid.UUID, online map[uuid.UUID]bool) bool {
	return c.SendAvailabilitySnapshot(ctx, peers, online, nil)
}

func (c *client) SendAvailabilitySnapshot(ctx context.Context, peers []uuid.UUID, online map[uuid.UUID]bool, states map[uuid.UUID]string) bool {
	job := &presenceSnapshotJob{peers: peers, online: online, states: states, done: make(chan bool, 1)}
	for {
		c.sendMu.Lock()
		if c.closed || ctx.Err() != nil || c.pendingSnapshot != nil {
			c.sendMu.Unlock()
			return false
		}
		select {
		case c.send <- nil:
			c.pendingSnapshot = job
			c.sendMu.Unlock()
			select {
			case ok := <-job.done:
				return ok
			case <-c.done:
				return false
			case <-ctx.Done():
				return false
			}
		default:
			c.sendMu.Unlock()
		}
		select {
		case <-c.sendAvailable:
		case <-c.done:
			return false
		case <-ctx.Done():
			return false
		}
	}
}

func (c *client) writePresenceSnapshot(peers []uuid.UUID, online map[uuid.UUID]bool) error {
	return c.writeAvailabilitySnapshot(peers, online, nil)
}

func (c *client) writeAvailabilitySnapshot(peers []uuid.UUID, online map[uuid.UUID]bool, states map[uuid.UUID]string) error {
	writer, err := c.socket.NextWriter(websocket.TextMessage)
	if err != nil {
		return err
	}
	if _, err = io.WriteString(writer, `{"version":`+strconv.Itoa(c.protocol)+`,"type":"presence.snapshot","payload":{"user_ids":[`); err == nil {
		first := true
		for _, id := range peers {
			if !online[id] {
				continue
			}
			if !first {
				_, err = io.WriteString(writer, ",")
			}
			if err == nil {
				_, err = io.WriteString(writer, `"`+id.String()+`"`)
			}
			if err != nil {
				break
			}
			first = false
		}
	}
	if err == nil && len(states) > 0 {
		if _, err = io.WriteString(writer, `],"states":`); err == nil {
			err = json.NewEncoder(writer).Encode(states)
		}
		if err == nil {
			_, err = io.WriteString(writer, `}}`)
		}
	} else if err == nil {
		_, err = io.WriteString(writer, `]}}`)
	}
	closeErr := writer.Close()
	if err != nil {
		return err
	}
	return closeErr
}

// SendReplay never holds a database lock while waiting for queue capacity.
// Every wakeup repeats authorization and reads the latest revision.
func (c *client) SendReplay(ctx context.Context, attempt application.ReplayAttempt) bool {
	timer := time.NewTimer(writeTimeout)
	defer timer.Stop()
	for {
		blocked := false
		done, err := attempt(func(value any, expires *time.Time) bool {
			var accepted bool
			accepted, blocked = c.tryReplay(ctx, value, expires)
			return accepted
		})
		if err != nil {
			return false
		}
		if done || !blocked {
			return done
		}
		select {
		case <-c.sendAvailable:
		case <-c.done:
			return false
		case <-ctx.Done():
			return false
		case <-timer.C:
			c.sendMu.Lock()
			c.requestCloseLocked()
			c.sendMu.Unlock()
			return false
		}
	}
}

func (c *client) tryReplay(ctx context.Context, value any, expires *time.Time) (accepted, blocked bool) {
	payload, ok := c.marshalEvent(value)
	if !ok {
		return false, false
	}
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	if c.closed || ctx.Err() != nil || (expires != nil && !time.Now().Before(*expires)) {
		return false, false
	}
	if cap(payload) > maxQueuedSendBytes/2 {
		c.requestCloseWithStatusLocked(websocket.CloseMessageTooBig, "replay event too large")
		return false, false
	}
	// Reserve half the shared bounded queue for live traffic. Only replay
	// waits; live fan-out retains its existing fail-fast overflow policy.
	limit := cap(c.send) / 2
	if limit == 0 {
		limit = 1
	}
	if len(c.send) < limit && cap(payload) <= maxQueuedSendBytes/2-c.queuedSendBytes {
		select {
		case c.send <- payload:
			c.queuedSendBytes += cap(payload)
			return true, false
		default:
		}
	}
	return false, true
}

func (c *client) requestCloseLocked() {
	c.requestCloseWithStatusLocked(0, "")
}

func (c *client) requestCloseWithStatusLocked(code int, reason string) {
	if c.closed {
		return
	}
	c.closed = true
	c.closeCode, c.closeReason = code, reason
	select {
	case c.closeRequest <- struct{}{}:
	default:
	}
}

func (c *client) marshalEvent(value any) ([]byte, bool) {
	payload, err := json.Marshal(value)
	if err != nil {
		slog.Error("websocket event encoding failed")
		return nil, false
	}
	if c.protocol != application.ProtocolVersion {
		var envelope map[string]json.RawMessage
		if json.Unmarshal(payload, &envelope) == nil && envelope["version"] != nil {
			version, marshalErr := json.Marshal(c.protocol)
			if marshalErr != nil {
				return nil, false
			}
			envelope["version"] = version
			payload, err = json.Marshal(envelope)
			if err != nil {
				return nil, false
			}
		}
	}
	return payload, true
}
func logCommand(name string) string {
	switch name {
	case "message.send", "message.reply.send", "message.formatted.send", "message.formatted.reply.send",
		"presence.refresh", "typing.start", "typing.stop", "conversation.read", "conversation.reconcile",
		"call.start", "call.accept", "call.decline", "call.end", "call.cancel", "call.signal", "call.recover",
		"group.call.discover", "group.call.prepare_start", "group.call.cancel_start", "group.call.start",
		"group.call.join", "group.call.credentials", "group.call.sync", "group.call.leave", "group.call.end",
		"group.call.presenter.start", "group.call.presenter.stop", "group.call.signal":
		return name
	default:
		return "unknown"
	}
}

func (c *client) readPump(ctx context.Context) {
	started := time.Now()
	defer c.Close()
	c.socket.SetReadLimit(maxFrameSize)
	_ = c.socket.SetReadDeadline(time.Now().Add(readTimeout))
	c.socket.SetPongHandler(func(string) error { return c.socket.SetReadDeadline(time.Now().Add(readTimeout)) })
	for {
		messageType, payload, err := c.socket.ReadMessage()
		if err != nil {
			if ctx.Err() == nil && !websocket.IsCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
				code := 0
				var closeErr *websocket.CloseError
				if errors.As(err, &closeErr) {
					code = closeErr.Code
				}
				slog.WarnContext(ctx, "websocket read failed", "connection_ref", c.connectionID,
					"close_code", code, "lifetime_ms", time.Since(started).Milliseconds())
			}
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
			slog.InfoContext(ctx, "websocket message received", "connection_ref", c.connectionID,
				"command", logCommand(envelope.Type), "bytes", len(payload))
		}
		if ctx.Err() != nil {
			return
		}
		if !c.enqueueCommand(payload) {
			if !c.rejectOverloadedCommand(payload) {
				return
			}
		}
	}
}

func (c *client) enqueueCommand(payload []byte) bool {
	c.commandQueueMu.Lock()
	defer c.commandQueueMu.Unlock()
	if len(payload) > maxQueuedCommandBytes-c.queuedCommandBytes {
		return false
	}
	if len(c.commands) == cap(c.commands) {
		return false
	}
	// Gorilla's ReadMessage buffer can retain excess capacity. Store a right-sized
	// copy so the byte budget bounds retained allocations, not just frame lengths.
	queued := make([]byte, len(payload))
	copy(queued, payload)
	select {
	case c.commands <- queued:
		c.queuedCommandBytes += cap(queued)
		return true
	default:
		return false
	}
}

func (c *client) rejectOverloadedCommand(command []byte) bool {
	eventType, requestID := application.RejectionCorrelation(command)
	slog.Warn("websocket command rejected", "connection_ref", c.connectionID,
		"command", logCommand(eventType), "reason", "queue_saturated")
	rejectionType := "message.rejected"
	if strings.HasPrefix(eventType, "call.") || strings.HasPrefix(eventType, "group.call.") {
		rejectionType = "call.rejected"
	}
	payload, ok := c.marshalEvent(struct {
		Version   int               `json:"version"`
		Type      string            `json:"type"`
		RequestID string            `json:"request_id,omitempty"`
		Payload   map[string]string `json:"payload"`
	}{Version: c.protocol, Type: rejectionType, RequestID: requestID, Payload: map[string]string{"error": "server busy; retry"}})
	if !ok {
		return false
	}
	c.sendMu.Lock()
	if c.closed {
		c.sendMu.Unlock()
		return false
	}
	if cap(payload) > maxQueuedRejectionBytes-c.queuedRejectionBytes {
		c.closed = true
		c.sendMu.Unlock()
		_ = c.socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "server busy"), time.Now().Add(writeTimeout))
		return false
	}
	select {
	case c.rejections <- payload:
		c.queuedRejectionBytes += cap(payload)
		c.sendMu.Unlock()
		return true
	default:
		// Even overload responses are bounded. Close explicitly rather than
		// silently discarding a rejection when the outbound queue is saturated.
		c.closed = true
		c.sendMu.Unlock()
		_ = c.socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "server busy"), time.Now().Add(writeTimeout))
		return false
	}
}

func (c *client) commandPump(ctx context.Context) {
	select {
	case <-c.ready:
	case <-ctx.Done():
		return
	}
	for {
		var payload []byte
		select {
		case payload = <-c.commands:
			c.commandQueueMu.Lock()
			c.queuedCommandBytes -= cap(payload)
			c.commandQueueMu.Unlock()
		case <-ctx.Done():
			return
		}
		c.commandMu.Lock()
		if c.IsClosed() || ctx.Err() != nil {
			c.commandMu.Unlock()
			return
		}
		started := time.Now()
		err := c.hub.HandleVersion(ctx, c, c.protocol, payload)
		c.commandMu.Unlock()
		if err != nil {
			requestID := ""
			supportRef := uuid.Nil
			var requestError *application.RequestError
			if errors.As(err, &requestError) {
				requestID = requestError.RequestID
				supportRef = requestError.SupportRef
			}
			rejectionType := "message.rejected"
			var command struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(payload, &command) == nil && (strings.HasPrefix(command.Type, "call.") || strings.HasPrefix(command.Type, "group.call.")) {
				rejectionType = "call.rejected"
			}
			slog.WarnContext(ctx, "websocket command rejected", "category", rejectionType,
				"connection_ref", c.connectionID, "command", logCommand(command.Type),
				"reason", application.RejectionReason(err), "duration_ms", time.Since(started).Milliseconds())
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
			select {
			case c.sendAvailable <- struct{}{}:
			default:
			}
			_ = c.socket.SetWriteDeadline(time.Now().Add(writeTimeout))
			if payload == nil {
				c.sendMu.Lock()
				job := c.pendingSnapshot
				c.pendingSnapshot = nil
				c.sendMu.Unlock()
				if job == nil {
					return
				}
				err := c.writeAvailabilitySnapshot(job.peers, job.online, job.states)
				job.done <- err == nil
				if err != nil {
					slog.WarnContext(ctx, "websocket snapshot write failed")
					return
				}
				continue
			}
			err := c.socket.WriteMessage(websocket.TextMessage, payload)
			c.sendMu.Lock()
			c.queuedSendBytes -= cap(payload)
			c.sendMu.Unlock()
			select {
			case c.sendAvailable <- struct{}{}:
			default:
			}
			if err != nil {
				slog.WarnContext(ctx, "websocket message write failed")
				return
			}
		case payload := <-c.rejections:
			_ = c.socket.SetWriteDeadline(time.Now().Add(writeTimeout))
			err := c.socket.WriteMessage(websocket.TextMessage, payload)
			c.sendMu.Lock()
			c.queuedRejectionBytes -= cap(payload)
			c.sendMu.Unlock()
			if err != nil {
				slog.WarnContext(ctx, "websocket rejection write failed")
				return
			}
		case <-c.closeRequest:
			c.sendMu.Lock()
			code, reason := c.closeCode, c.closeReason
			c.sendMu.Unlock()
			if code != 0 {
				_ = c.socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(writeTimeout))
			}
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
				if errors.Is(validationErr, sharedauth.ErrSessionUnavailable) {
					slog.ErrorContext(ctx, "websocket session check unavailable")
				} else {
					slog.WarnContext(ctx, "websocket session invalid")
				}
				return
			}
			if c.socket.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout)) != nil {
				slog.WarnContext(ctx, "websocket ping failed")
				return
			}
		case <-ctx.Done():
			return
		}
	}
}
