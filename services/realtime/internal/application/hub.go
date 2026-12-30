package application

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/realtime/internal/application/callpush"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/messaging"
)

type Client interface {
	Identity() sharedauth.Identity
	// SendJSON reports whether the event was accepted by the socket's send queue.
	// Delivery state must not advance when the queue rejects an event.
	SendJSON(any) bool
	Close()
}

// ReplayAttempt obtains a fresh authorized projection for one nonblocking try.
// Returning false without an error lets the socket wait outside database locks.
type ReplayAttempt func(try func(any, *time.Time) bool) (bool, error)

type replayClient interface {
	SendReplay(context.Context, ReplayAttempt) bool
}

type connectionIdentified interface {
	ConnectionID() string
}

type protocolIdentified interface {
	ProtocolVersion() int
}

type closeChecker interface {
	IsClosed() bool
}

type closeRequester interface {
	RequestClose()
}

type presenceSnapshotSender interface {
	SendPresenceSnapshot(context.Context, []uuid.UUID, map[uuid.UUID]bool) bool
}

type CallLogger interface {
	InfoContext(context.Context, string, ...any)
	WarnContext(context.Context, string, ...any)
}

const (
	ProtocolVersion            = 4
	ReconciliationMessageLimit = 100
	groupCallOperationTimeout  = 5 * time.Second
	groupCallStartTimeout      = 3 * time.Second
	presenceSnapshotTimeout    = 15 * time.Second
	presenceDeliveryTimeout    = 20 * time.Second
	messageVisibilityTimeout   = 2 * time.Second
)

type PresenceRepository interface {
	PeerIDs(context.Context, uuid.UUID) ([]uuid.UUID, error)
	RecipientID(context.Context, uuid.UUID, uuid.UUID) (uuid.UUID, error)
}

// TypingRecipientResolver authorizes a conversation participant and returns
// only the other active members eligible for ephemeral typing events.
type TypingRecipientResolver interface {
	ResolveTypingRecipients(context.Context, uuid.UUID, uuid.UUID) ([]uuid.UUID, error)
}

type PresenceCoordinator interface {
	Connect(context.Context, uuid.UUID, string) (bool, error)
	Disconnect(context.Context, uuid.UUID, string) (bool, error)
	Online(context.Context, []uuid.UUID) (map[uuid.UUID]bool, error)
	Publish(context.Context, uuid.UUID, bool) error
}

// ConditionalPresencePublisher publishes only if the shared presence state
// still matches the transition, atomically with the coordinator's check.
type ConditionalPresencePublisher interface {
	PublishPresenceIfCurrent(context.Context, uuid.UUID, bool) (bool, error)
}

type ConversationCoordinator interface {
	PublishConversation(context.Context, uuid.UUID, []uuid.UUID) error
}

// GroupProjectionCoordinator publishes an authorized projection invalidation.
// The client must refetch the projection; group details never travel in pub/sub.
type GroupProjectionCoordinator interface {
	PublishGroupProjection(context.Context, uuid.UUID, int64, bool, []uuid.UUID) error
}

type TypingCoordinator interface {
	PublishTyping(context.Context, uuid.UUID, uuid.UUID, bool) error
}

type MessageSender interface {
	Send(context.Context, messaging.SendRequest) (messaging.Message, bool, error)
}

type MessageCoordinator interface {
	PublishMessage(context.Context, messaging.Message) error
}

type ReadCoordinator interface {
	PublishRead(context.Context, uuid.UUID, []uuid.UUID, uuid.UUID, int64, int64) error
}

type MessageRateCoordinator interface {
	AllowMessage(context.Context, uuid.UUID) (bool, error)
}

type TypingRateCoordinator interface {
	AllowTypingStart(context.Context, uuid.UUID, uuid.UUID) (bool, error)
}

type RealtimeRateCoordinator interface {
	AllowPresenceRefresh(context.Context, uuid.UUID) (bool, error)
	AllowRead(context.Context, uuid.UUID) (bool, error)
	AllowCall(context.Context, uuid.UUID) (bool, error)
	AllowSignal(context.Context, uuid.UUID) (bool, error)
}

// ReconciliationRateCoordinator admits bounded recovery reads across replicas.
type ReconciliationRateCoordinator interface {
	AllowReconciliation(context.Context, uuid.UUID) (bool, error)
}

type SocketLease struct {
	UserID                 uuid.UUID
	DeviceID, ConnectionID string
	// Only the coordinator closes Lost, once, on failed renewal.
	Lost chan struct{}
}

func (s SocketLease) PresenceID() string { return s.DeviceID + ":" + s.ConnectionID }

type ConnectionBudget interface {
	AllowConnection(context.Context, SocketLease) (bool, error)
	ReleaseConnection(context.Context, uuid.UUID, string) error
}

type DeliveryRepository interface {
	MessageVisibleTo(context.Context, uuid.UUID, []uuid.UUID) ([]uuid.UUID, error)
	PendingIDs(context.Context, uuid.UUID, messaging.PendingCursor, int) (messaging.PendingPage, error)
	AdmitPending(context.Context, uuid.UUID, uuid.UUID, func(messaging.Message) bool) (bool, error)
}

type ReadCursorRepository interface {
	Advance(context.Context, uuid.UUID, uuid.UUID, int64) (ReadAdvance, error)
}

// ReadCursor is the persisted, membership-scoped cursor returned after an authorized update.
type ReadCursor struct {
	Sequence            int64
	VisibleFromSequence int64
}

// ReadAdvance couples the cursor mutation to the peer set authorized at its
// database linearization point.
type ReadAdvance struct {
	Cursor       ReadCursor
	RecipientIDs []uuid.UUID
}

// ReconciliationRepository reads the bounded durable state a reconnecting client needs.
type ReconciliationRepository interface {
	Reconcile(context.Context, uuid.UUID, uuid.UUID, int64, int) (Reconciliation, error)
}

type Reconciliation struct {
	ConversationID    uuid.UUID           `json:"conversation_id"`
	Messages          []messaging.Message `json:"messages"`
	NextAfterSequence int64               `json:"next_after_sequence"`
	HighWatermark     int64               `json:"high_watermark"`
	HasMore           bool                `json:"has_more"`
	OwnReadSequence   int64               `json:"own_read_sequence"`
	PeerReadSequence  int64               `json:"peer_read_sequence"`
	PeerReadCursors   []PeerReadCursor    `json:"peer_read_cursors,omitempty"`
}

// PeerReadCursor is an active other member's account-level conversation cursor.
type PeerReadCursor struct {
	UserID              uuid.UUID `json:"user_id"`
	Sequence            int64     `json:"sequence"`
	VisibleFromSequence int64     `json:"visible_from_sequence"`
}

type Hub struct {
	sender           MessageSender
	rates            commandRates
	publishers       eventPublishers
	callPorts        callPorts
	availability     availabilityReader
	activity         activityTracker
	presence         PresenceRepository
	typingRecipients TypingRecipientResolver
	groupCallAuth    GroupCallAuthorizer
	coord            PresenceCoordinator
	delivery         DeliveryRepository
	deliveryMarks    *deliveryMarkQueue
	cursors          ReadCursorRepository
	reconcile        ReconciliationRepository
	calls            CallCoordinator
	turn             TURNCredentialIssuer
	logger           CallLogger
	now              func() time.Time
	callPush         callpush.Enqueuer
	mu               sync.RWMutex
	clients          map[string]Client
	userClients      map[uuid.UUID]map[string]Client
	groupOrder       [64]chan struct{}
	presenceOrder    [64]chan struct{}
	presenceDelivery [64]chan struct{}
	presenceSnapshot [64]chan struct{}
}

func (h *Hub) SetCallPushQueue(queue callpush.Enqueuer) {
	h.mu.Lock()
	h.callPush = queue
	h.mu.Unlock()
}

func (h *Hub) callPushQueue() callpush.Enqueuer {
	h.mu.RLock()
	queue := h.callPush
	h.mu.RUnlock()
	return queue
}

// RequestError preserves client correlation data when a command is rejected.
type rateRejection struct {
	operation   string
	unavailable bool
}

func (e rateRejection) Error() string { return e.operation + " rate limit exceeded" }

var errPresenceUnavailable = errors.New("presence unavailable")

// RejectionReason is bounded and independent of the public v4 error text.
func RejectionReason(err error) string {
	var rate rateRejection
	switch {
	case errors.As(err, &rate):
		if rate.unavailable {
			return "limiter_unavailable"
		}
		return "rate_limited"
	case errors.Is(err, errPresenceUnavailable):
		return "presence_unavailable"
	case errors.Is(err, messaging.ErrInvalidMessage):
		return "invalid_message"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "cancelled"
	default:
		return callErrorReason(err)
	}
}

type RequestError struct {
	RequestID  string
	SupportRef uuid.UUID
	Err        error
}

func (e *RequestError) Error() string { return e.Err.Error() }
func (e *RequestError) Unwrap() error { return e.Err }

func NewHub(sender MessageSender, presence PresenceRepository, coord PresenceCoordinator, delivery DeliveryRepository, cursors ReadCursorRepository, calls CallCoordinator, turn TURNCredentialIssuer) *Hub {
	return NewHubWithLogger(sender, presence, coord, delivery, cursors, calls, turn, slog.Default())
}

func NewHubWithLogger(sender MessageSender, presence PresenceRepository, coord PresenceCoordinator, delivery DeliveryRepository, cursors ReadCursorRepository, calls CallCoordinator, turn TURNCredentialIssuer, logger CallLogger) *Hub {
	return NewHubWithReconciliationAndLogger(sender, presence, coord, delivery, cursors, nil, calls, turn, logger)
}

func NewHubWithReconciliationAndLogger(sender MessageSender, presence PresenceRepository, coord PresenceCoordinator, delivery DeliveryRepository, cursors ReadCursorRepository, reconcile ReconciliationRepository, calls CallCoordinator, turn TURNCredentialIssuer, logger CallLogger) *Hub {
	var authorizer GroupCallAuthorizer
	if candidate, ok := presence.(GroupCallAuthorizer); ok {
		authorizer = candidate
	}
	return NewHubWithGroupCallAuthorizer(sender, presence, authorizer, coord, delivery, cursors, reconcile, calls, turn, logger)
}

func newHub(sender MessageSender, presence PresenceRepository, authorizer GroupCallAuthorizer, coord PresenceCoordinator, delivery DeliveryRepository, cursors ReadCursorRepository, reconcile ReconciliationRepository, calls CallCoordinator, turn TURNCredentialIssuer, logger CallLogger) *Hub {
	if logger == nil {
		logger = slog.Default()
	}
	hub := &Hub{sender: sender, presence: presence, groupCallAuth: authorizer, coord: coord, delivery: delivery, cursors: cursors, reconcile: reconcile, calls: calls, turn: turn, logger: logger, now: time.Now, clients: make(map[string]Client)}
	hub.deliveryMarks = newDeliveryMarkQueue(deliveryMarkQueueCapacity)
	hub.userClients = make(map[uuid.UUID]map[string]Client)
	for index := range hub.groupOrder {
		hub.groupOrder[index] = make(chan struct{}, 1)
		hub.presenceOrder[index] = make(chan struct{}, 1)
		hub.presenceDelivery[index] = make(chan struct{}, 1)
		hub.presenceSnapshot[index] = make(chan struct{}, 1)
	}
	return hub
}

func (h *Hub) Add(ctx context.Context, client Client) {
	if registration := h.Register(ctx, client); registration != nil && registration.Prepare(ctx, context.WithoutCancel(ctx)) {
		registration.Replay(ctx)
	}
}

// Registration makes a connection discoverable for command routing and cleanup
// before any socket reader can process commands. Initialize may run separately.
type Registration struct {
	hub       *Hub
	client    Client
	wasOnline bool
}

func (h *Hub) Register(ctx context.Context, client Client) *Registration {
	clientKey := clientConnectionID(client)
	userID := client.Identity().UserID
	order := h.presenceLock(userID)
	if !lockPresence(ctx, order) {
		return nil
	}
	defer unlockPresence(order)
	h.mu.Lock()
	if checker, ok := client.(closeChecker); ok && checker.IsClosed() {
		h.mu.Unlock()
		return nil
	}
	wasOnline := h.userOnlineLocked(userID)
	if previous := h.clients[clientKey]; previous != nil {
		if previousUser := previous.Identity().UserID; previousUser != userID {
			h.removeUserClientLocked(previousUser, clientKey)
		}
	}
	h.clients[clientKey] = client
	if h.userClients[userID] == nil {
		h.userClients[userID] = make(map[string]Client)
	}
	h.userClients[userID][clientKey] = client
	h.mu.Unlock()
	return &Registration{hub: h, client: client, wasOnline: wasOnline}
}

// Prepare completes coordinator registration before commands are admitted.
func (r *Registration) Prepare(ctx, lifetimeCtx context.Context) bool {
	h, client, wasOnline := r.hub, r.client, r.wasOnline
	clientKey := clientConnectionID(client)
	userID := client.Identity().UserID
	order := h.presenceLock(userID)
	if ctx.Err() != nil {
		return false
	}
	connected := true
	if h.coord != nil {
		becameOnline, err := h.coord.Connect(ctx, userID, presenceConnectionID(client))
		h.warnPresenceFailure(ctx, "connect", err)
		if tracker := h.activity; tracker != nil && err == nil && becameOnline {
			h.warnPresenceFailure(ctx, "activity", tracker.Activity(ctx, userID))
		}
		if err == nil {
			wasOnline = !becameOnline
		} else {
			connected = false
		}
	}
	// Serialize transition publication with local registration/removal. Connect
	// stays outside this lock so a disconnect can compensate a stalled Connect.
	transitionCtx, cancelTransition := context.WithTimeout(lifetimeCtx, 5*time.Second)
	defer cancelTransition()
	if !lockPresence(transitionCtx, order) {
		if h.coord != nil {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(lifetimeCtx), 2*time.Second)
			_, err := h.coord.Disconnect(cleanupCtx, userID, presenceConnectionID(client))
			h.warnPresenceFailure(cleanupCtx, "disconnect", err)
			cancel()
			reconcileCtx, cancelReconcile := context.WithTimeout(context.WithoutCancel(lifetimeCtx), 2*time.Second)
			h.reconcilePresence(reconcileCtx, userID)
			cancelReconcile()
		}
		return false
	}
	h.mu.RLock()
	stillPresent := h.clients[clientKey] == client
	stillOnline := h.userOnlineLocked(userID)
	h.mu.RUnlock()
	if (!stillPresent || !connected) && h.coord != nil {
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		_, err := h.coord.Disconnect(cleanupCtx, userID, presenceConnectionID(client))
		h.warnPresenceFailure(cleanupCtx, "disconnect", err)
		cancel()
	}
	if !wasOnline || !connected {
		// A removed connection may have been the global online transition even
		// though a sibling now owns presence. Verify that surviving presence is
		// registered before publishing on behalf of the departed connection.
		if (!stillPresent || !connected) && h.coord != nil {
			checkCtx, cancel := context.WithTimeout(lifetimeCtx, 2*time.Second)
			online, err := h.coord.Online(checkCtx, []uuid.UUID{userID})
			cancel()
			stillOnline = err == nil && online[userID]
		}
		if stillOnline {
			h.publishPresenceTransition(lifetimeCtx, userID, true)
		}
	}
	unlockPresence(order)
	if !stillPresent || !connected || ctx.Err() != nil {
		return false
	}
	return h.sendPresenceSnapshot(ctx, client)
}

func (r *Registration) Replay(ctx context.Context) {
	r.hub.replayPending(ctx, r.client)
}

func (h *Hub) presenceLock(userID uuid.UUID) chan struct{} {
	return h.presenceOrder[userID[0]%byte(len(h.presenceOrder))]
}

func lockPresence(ctx context.Context, order chan struct{}) bool {
	if ctx.Err() != nil {
		return false
	}
	select {
	case <-ctx.Done():
		return false
	case order <- struct{}{}:
		if ctx.Err() != nil {
			unlockPresence(order)
			return false
		}
		return true
	}
}

func unlockPresence(order chan struct{}) {
	<-order
}

func (h *Hub) sendPresenceSnapshot(ctx context.Context, client Client) bool {
	snapshotCtx, cancel := context.WithTimeout(ctx, presenceSnapshotTimeout)
	defer cancel()
	order := h.presenceSnapshot[client.Identity().UserID[0]%byte(len(h.presenceSnapshot))]
	if !lockPresence(snapshotCtx, order) {
		requestPresenceReconnect(client)
		return false
	}
	defer unlockPresence(order)
	var peers []uuid.UUID
	if h.presence != nil {
		var err error
		peers, err = h.presence.PeerIDs(snapshotCtx, client.Identity().UserID)
		if err != nil {
			h.warnPresenceFailure(snapshotCtx, "snapshot_peers", err)
			requestPresenceReconnect(client)
			return false
		}
	}
	if h.coord != nil {
		online, err := h.coord.Online(snapshotCtx, peers)
		h.warnPresenceFailure(snapshotCtx, "snapshot_online", err)
		if err != nil || snapshotCtx.Err() != nil {
			requestPresenceReconnect(client)
			return false
		}
		return h.sendPresenceSnapshotForPeers(snapshotCtx, client, peers, online)
	}
	h.mu.RLock()
	online := h.onlineUsersLocked()
	h.mu.RUnlock()
	if snapshotCtx.Err() != nil {
		requestPresenceReconnect(client)
		return false
	}
	return h.sendPresenceSnapshotForPeers(snapshotCtx, client, peers, online)
}

func requestPresenceReconnect(client Client) {
	if requester, ok := client.(closeRequester); ok {
		requester.RequestClose()
	}
}

func (h *Hub) reconnectPresenceRecipients(peers []uuid.UUID) {
	for _, recipient := range h.presenceRecipients(peers) {
		requestPresenceReconnect(recipient)
	}
}

func (h *Hub) sendPresenceSnapshotForPeers(ctx context.Context, client Client, peers []uuid.UUID, online map[uuid.UUID]bool) bool {
	states, err := h.projectPresence(ctx, online)
	if err != nil {
		h.warnPresenceFailure(ctx, "snapshot_projection", err)
		requestPresenceReconnect(client)
		return false
	}
	if sender, ok := client.(interface {
		SendAvailabilitySnapshot(context.Context, []uuid.UUID, map[uuid.UUID]bool, map[uuid.UUID]string) bool
	}); ok {
		if !sender.SendAvailabilitySnapshot(ctx, peers, online, states) {
			requestPresenceReconnect(client)
			return false
		}
		return true
	}
	if sender, ok := client.(presenceSnapshotSender); ok {
		if !sender.SendPresenceSnapshot(ctx, peers, online) {
			requestPresenceReconnect(client)
			return false
		}
		return true
	}
	visible := make([]uuid.UUID, 0, len(peers))
	for _, peerID := range peers {
		if online[peerID] {
			visible = append(visible, peerID)
		}
	}
	return client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "presence.snapshot", Payload: struct {
		UserIDs []uuid.UUID          `json:"user_ids"`
		States  map[uuid.UUID]string `json:"states,omitempty"`
	}{UserIDs: visible, States: states}})
}
func (h *Hub) Remove(ctx context.Context, client Client) {
	clientKey := clientConnectionID(client)
	userID := client.Identity().UserID
	h.mu.RLock()
	present := h.clients[clientKey] == client
	h.mu.RUnlock()
	if !present {
		return
	}
	order := h.presenceLock(userID)
	lockCtx, cancelLock := context.WithTimeout(ctx, 5*time.Second)
	defer cancelLock()
	locked := lockPresence(lockCtx, order)
	h.mu.Lock()
	if h.clients[clientKey] != client {
		h.mu.Unlock()
		if locked {
			unlockPresence(order)
		}
		return
	}
	delete(h.clients, clientKey)
	h.removeUserClientLocked(userID, clientKey)
	isOnline := h.userOnlineLocked(userID)
	h.mu.Unlock()
	becameOffline := !isOnline
	if h.coord != nil {
		disconnectCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		if transition, err := h.coord.Disconnect(disconnectCtx, client.Identity().UserID, presenceConnectionID(client)); err == nil {
			becameOffline = transition
		} else {
			h.warnPresenceFailure(disconnectCtx, "disconnect", err)
		}
		cancel()
	}
	if locked {
		if becameOffline {
			publishCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			h.publishPresenceTransition(publishCtx, userID, false)
			cancel()
		}
		unlockPresence(order)
	} else {
		// Cleanup must not be abandoned when another transition owns the stripe.
		// Reconcile against shared state so a remote sibling is not lost.
		reconcileCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		if h.coord != nil {
			h.reconcilePresence(reconcileCtx, userID)
		} else {
			h.publishPresenceTransition(reconcileCtx, userID, isOnline)
		}
		cancel()
	}
	if h.calls != nil {
		callCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		calls, err := h.calls.EndByDevice(callCtx, client.Identity().UserID, client.Identity().DeviceID, clientConnectionID(client))
		if err == nil {
			for _, call := range calls {
				h.logCallLifecycle(ctx, "call ended after websocket disconnect", call, "event", "call.ended", "source", "disconnect", "outcome", "ended", "connection_id", clientConnectionID(client), "user_id", client.Identity().UserID, "device_id", client.Identity().DeviceID)
				h.publishCall(callCtx, CallChange{Type: "ended", Call: call})
			}
		} else {
			h.logCallWarning(ctx, "could not end calls after websocket disconnect", err, "user_id", client.Identity().UserID, "device_id", client.Identity().DeviceID)
		}
		cancel()
	}
	if rooms := h.callPorts.rooms; rooms != nil {
		roomCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		changed, err := rooms.RemoveGroupConnection(roomCtx, client.Identity().UserID, client.Identity().DeviceID, clientConnectionID(client))
		cancel()
		if err == nil {
			for _, room := range changed {
				call := Call{ID: room.ID, SupportRef: room.SupportRef, ConversationID: room.ConversationID, Status: room.Status}
				eventType := "participant.left"
				outcome := "participant_removed"
				if room.Status == GroupRoomEnded {
					eventType = "ended"
					outcome = "room_ended"
				}
				h.logCallLifecycle(ctx, "group call room cleanup after websocket disconnect", call, "room_status", room.Status, "source", "disconnect", "outcome", outcome, "connection_id", clientConnectionID(client), "actor_user_id", client.Identity().UserID, "actor_device_id", client.Identity().DeviceID)
				notifyCtx, cancelNotify := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
				h.notifyGroupRoom(notifyCtx, GroupRoomChange{Type: eventType, Room: room, FromUserID: client.Identity().UserID, FromDeviceID: client.Identity().DeviceID})
				cancelNotify()
			}
		} else {
			h.logCallWarning(ctx, "could not remove group room participant after websocket disconnect", err, "actor_user_id", client.Identity().UserID, "actor_device_id", client.Identity().DeviceID)
		}
	}
}

func (h *Hub) reconcilePresence(ctx context.Context, userID uuid.UUID) {
	online, err := h.coord.Online(ctx, []uuid.UUID{userID})
	h.warnPresenceFailure(ctx, "reconcile", err)
	if err == nil {
		h.publishPresenceTransition(ctx, userID, online[userID])
	}
}

func (h *Hub) peerIDs(ctx context.Context, userID uuid.UUID) ([]uuid.UUID, error) {
	if h.presence == nil {
		return nil, nil
	}
	return h.presence.PeerIDs(ctx, userID)
}

func (h *Hub) presenceRecipients(peers []uuid.UUID) []Client {
	if len(peers) == 0 {
		return nil
	}
	local := make(map[uuid.UUID][]Client)
	h.mu.RLock()
	for _, recipient := range h.clients {
		id := recipient.Identity().UserID
		local[id] = append(local[id], recipient)
	}
	h.mu.RUnlock()
	var recipients []Client
	for _, peerID := range peers {
		if clients, ok := local[peerID]; ok {
			recipients = append(recipients, clients...)
			delete(local, peerID)
		}
	}
	return recipients
}

func (h *Hub) publishPresence(ctx context.Context, peers []uuid.UUID, userID uuid.UUID, online bool) {
	recipients := h.presenceRecipients(peers)
	if len(recipients) == 0 {
		return
	}
	var needed [64]bool
	for _, recipient := range recipients {
		id := recipient.Identity().UserID
		needed[id[0]%byte(len(needed))] = true
	}
	var acquired []chan struct{}
	defer func() {
		for i := len(acquired) - 1; i >= 0; i-- {
			unlockPresence(acquired[i])
		}
	}()
	for index, required := range needed {
		if !required {
			continue
		}
		order := h.presenceSnapshot[index]
		if !lockPresence(ctx, order) {
			for _, recipient := range recipients {
				requestPresenceReconnect(recipient)
			}
			return
		}
		acquired = append(acquired, order)
	}
	if h.publishers.presence != nil {
		current, err := h.coord.Online(ctx, []uuid.UUID{userID})
		if err != nil {
			h.warnPresenceFailure(ctx, "online", err)
			for _, recipient := range recipients {
				requestPresenceReconnect(recipient)
			}
			return
		}
		if current[userID] != online {
			return
		}
	}
	if ctx.Err() != nil {
		for _, recipient := range recipients {
			requestPresenceReconnect(recipient)
		}
		return
	}
	projection := map[uuid.UUID]bool{userID: online}
	states, err := h.projectPresence(ctx, projection)
	h.warnPresenceFailure(ctx, "projection", err)
	if err != nil || (online && !projection[userID]) || (!online && !h.visibleDisconnect(ctx, userID)) {
		return
	}
	for _, recipient := range recipients {
		recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "presence.changed", Payload: struct {
			UserID uuid.UUID `json:"user_id"`
			Online bool      `json:"online"`
			State  string    `json:"state,omitempty"`
		}{UserID: userID, Online: online, State: states[userID]}})
	}
}

func (h *Hub) publishPresenceChange(ctx context.Context, userID uuid.UUID, online bool) {
	if publisher := h.publishers.presence; publisher != nil {
		published, err := publisher.PublishPresenceIfCurrent(ctx, userID, online)
		h.warnPresenceFailure(ctx, "publish", err)
		if err != nil || !published {
			return
		}
		fanoutCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), presenceDeliveryTimeout)
		defer cancel()
		h.deliverPresenceIfCurrent(fanoutCtx, userID, online)
		return
	}
	h.deliverPresenceIfCurrent(ctx, userID, online)
	if h.coord != nil {
		h.warnPresenceFailure(ctx, "publish", h.coord.Publish(ctx, userID, online))
	}
}

func (h *Hub) publishPresenceTransition(ctx context.Context, userID uuid.UUID, online bool) {
	transitionCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	h.publishPresenceChange(transitionCtx, userID, online)
}

func (h *Hub) NotifyPresenceChanged(ctx context.Context, userID uuid.UUID, online bool) {
	h.deliverPresenceIfCurrent(ctx, userID, online)
}

// Serialize local socket enqueue separately from registration/removal. A slow
// lookup cannot enqueue an old transition after a newer local or remote event.
func (h *Hub) deliverPresenceIfCurrent(ctx context.Context, userID uuid.UUID, online bool) {
	deliveryCtx, cancel := context.WithTimeout(ctx, presenceDeliveryTimeout)
	defer cancel()
	peers, err := h.peerIDs(deliveryCtx, userID)
	if err != nil {
		// No authorized recipient can be selected safely. Presence is ephemeral:
		// this transition may remain stale until a later snapshot or refresh.
		slog.WarnContext(deliveryCtx, "presence notification skipped", "reason", "peer_lookup_unavailable")
		return
	}
	order := h.presenceDelivery[userID[0]%byte(len(h.presenceDelivery))]
	if !lockPresence(deliveryCtx, order) {
		h.reconnectPresenceRecipients(peers)
		return
	}
	defer unlockPresence(order)
	h.publishPresence(deliveryCtx, peers, userID, online)
}

func (h *Hub) NotifyConversationCreated(ctx context.Context, conversationID uuid.UUID, userIDs []uuid.UUID) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	// Deliver locally before publishing so a connected peer on this replica does
	// not depend on the Redis subscription loop being scheduled in time.
	if err := h.DeliverConversationCreated(ctx, conversationID, userIDs); err != nil {
		return err
	}
	if coordinator := h.publishers.conversation; coordinator != nil {
		return coordinator.PublishConversation(ctx, conversationID, userIDs)
	}
	return nil
}

func (h *Hub) DeliverMessageChanged(conversationID uuid.UUID, users []uuid.UUID) {
	event := serverEvent{Version: ProtocolVersion, Type: "message.changed", Payload: struct {
		ConversationID uuid.UUID `json:"conversation_id"`
	}{conversationID}}
	for _, user := range users {
		for _, recipient := range h.recipients(user) {
			recipient.SendJSON(event)
		}
	}
}

func (h *Hub) DeliverConversationCreated(ctx context.Context, conversationID uuid.UUID, userIDs []uuid.UUID) error {
	for _, userID := range userIDs {
		if err := ctx.Err(); err != nil {
			return err
		}
		for _, recipient := range h.recipients(userID) {
			if err := ctx.Err(); err != nil {
				return err
			}
			recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "conversation.created", Payload: struct {
				ConversationID uuid.UUID `json:"conversation_id"`
			}{ConversationID: conversationID}})
		}
	}
	return nil
}

func (h *Hub) NotifyGroupProjection(parentCtx context.Context, conversationID uuid.UUID, revision int64, deleted bool, userIDs []uuid.UUID) error {
	ctx, cancel := context.WithTimeout(parentCtx, groupCallOperationTimeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	unlock, err := h.lockGroupConversation(ctx, conversationID)
	if err != nil {
		return err
	}
	defer unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	return h.notifyGroupProjectionLocked(ctx, conversationID, revision, deleted, userIDs)
}

func (h *Hub) notifyGroupProjectionLocked(ctx context.Context, conversationID uuid.UUID, revision int64, deleted bool, recipientUserIDs []uuid.UUID) error {
	if rooms := h.callPorts.rooms; rooms != nil {
		publishRetirement := func(room GroupRoom) error {
			change := GroupRoomChange{
				Type:                         "ended",
				Room:                         room,
				MembershipProjectionRevision: revision,
				MembershipProjectionDeleted:  deleted,
			}
			change.ParticipantConnectionIDs = groupParticipantConnectionIDs(room)
			h.deliverGroupRoomLockedContext(ctx, change)
			return h.publishGroupRoom(ctx, change)
		}
		reader := h.callPorts.retirements
		recoverRetirement := func() (bool, error) {
			if reader == nil {
				return false, nil
			}
			retired, err := reader.GetGroupMembershipRetirement(ctx, conversationID, revision)
			if errors.Is(err, ErrCallNotFound) {
				// Evidence is bounded and may have expired. This permits the
				// membership projection to proceed; it does not prove that a
				// terminal event was published or delivered.
				return false, nil
			}
			if err != nil {
				return false, err
			}
			if retired.ConversationID != conversationID || retired.Status != GroupRoomEnded || retired.MembershipRevision >= revision {
				return false, ErrCallUnavailable
			}
			return true, publishRetirement(retired)
		}
		published, err := recoverRetirement()
		if err != nil {
			return err
		}
		// Preserve the pre-terminal socket targets. Ending clears reservations, so
		// reading afterward would omit precisely the removed member that needs to
		// stop its peer connection.
		room, err := rooms.GetGroupRoomForConversation(ctx, conversationID)
		if err != nil && !errors.Is(err, ErrCallNotFound) {
			return err
		}
		if err == nil && room.Status != GroupRoomEnded && room.MembershipRevision < revision {
			terminalRoom, endErr := rooms.EndGroupRoomForMembershipChange(ctx, conversationID, room.ID, room.Generation, room.StateRevision, revision)
			err = endErr
			if err != nil && !errors.Is(err, ErrCallNotFound) {
				return err
			}
			if err == nil {
				// Keep the pre-terminal roster solely for routing to the exact sockets
				// that joined. The terminal revision comes from the atomic mutation.
				room.StateRevision = terminalRoom.StateRevision
				room.Status = GroupRoomEnded
				room.Presenter = nil
				if err := publishRetirement(room); err != nil {
					return err
				}
				published = true
			}
		}
		// Another replica can retire between the first lookup and the room read
		// or CAS. Check once more before acknowledging the projection.
		if !published {
			if _, err := recoverRetirement(); err != nil {
				return err
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	h.deliverGroupProjectionLocked(ctx, conversationID, revision, deleted, recipientUserIDs)
	if coordinator := h.publishers.projection; coordinator != nil {
		return coordinator.PublishGroupProjection(ctx, conversationID, revision, deleted, recipientUserIDs)
	}
	return ctx.Err()
}

// NotifyExpiredGroupRooms emits terminal events for rooms claimed by the
// coordinator's expiry sweep. The caller owns the sweep goroutine and passes
// its shutdown context, so no application goroutine is hidden in the hub.
func (h *Hub) NotifyExpiredGroupRooms(ctx context.Context, rooms []GroupRoom) {
	for _, room := range rooms {
		_ = h.NotifyExpiredGroupRoom(ctx, room)
	}
}

// NotifyExpiredGroupRoom reports publication failure so the expiry owner can
// retry while the bounded snapshot exists. Fan-out is best effort; clients
// must reconcile when an event is lost.
func (h *Hub) NotifyExpiredGroupRoom(ctx context.Context, room GroupRoom) error {
	room.Status = GroupRoomEnded
	room.Presenter = nil
	h.logCallLifecycle(ctx, "group call expiry room claimed", Call{ID: room.ID, SupportRef: room.SupportRef, ConversationID: room.ConversationID, Status: room.Status}, "event", "group.call.ended", "source", "expiry_sweep", "outcome", "claimed")
	return h.notifyGroupRoom(ctx, GroupRoomChange{Type: "ended", Source: "expiry_sweep", Room: room})
}

// NotifyExpiredCalls emits terminal projections for call reservations claimed
// by the expiry sweep while preserving their support reference through fan-out.
func (h *Hub) NotifyExpiredCalls(ctx context.Context, calls []Call) {
	for _, call := range calls {
		call.Status = CallEnded
		h.logCallLifecycle(ctx, "call expiry reservation claimed", call, "event", "call.ended", "source", "expiry_sweep", "outcome", "claimed")
		change := CallChange{Type: "ended", Source: "expiry_sweep", Call: call}
		h.DeliverCall(change)
		if h.calls != nil {
			if err := h.calls.PublishCall(ctx, change); err != nil {
				h.logCallWarning(ctx, "call expiry event fanout failed", err, "event", "call.ended", "source", "expiry_sweep", "support_ref", call.SupportRef, "call_id", call.ID, "conversation_id", call.ConversationID, "outcome", "failed")
			}
		}
	}
}

func (h *Hub) DeliverGroupProjection(ctx context.Context, conversationID uuid.UUID, revision int64, deleted bool, userIDs []uuid.UUID) {
	unlock, err := h.lockGroupConversation(ctx, conversationID)
	if err != nil {
		return
	}
	defer unlock()
	if ctx.Err() != nil {
		return
	}
	h.deliverGroupProjectionLocked(ctx, conversationID, revision, deleted, userIDs)
}

func (h *Hub) deliverGroupProjectionLocked(ctx context.Context, conversationID uuid.UUID, revision int64, deleted bool, userIDs []uuid.UUID) {
	for _, userID := range userIDs {
		if ctx.Err() != nil {
			return
		}
		for _, recipient := range h.recipients(userID) {
			if ctx.Err() != nil {
				return
			}
			if identified, ok := recipient.(protocolIdentified); ok && identified.ProtocolVersion() < ProtocolVersion {
				continue
			}
			recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.membership.changed", Payload: struct {
				ConversationID     uuid.UUID `json:"conversation_id"`
				MembershipRevision int64     `json:"membership_revision"`
				Deleted            bool      `json:"deleted"`
			}{ConversationID: conversationID, MembershipRevision: revision, Deleted: deleted}})
		}
	}
}

func (h *Hub) Handle(ctx context.Context, client Client, payload []byte) error {
	return h.HandleVersion(ctx, client, ProtocolVersion, payload)
}

func (h *Hub) HandleVersion(ctx context.Context, client Client, protocolVersion int, payload []byte) (result error) {
	if !unambiguousEnvelope(payload, false) {
		return &RequestError{Err: messaging.ErrInvalidMessage}
	}
	var request struct {
		Version   int    `json:"version"`
		Type      string `json:"type"`
		RequestID string `json:"request_id,omitempty"`
		Payload   struct {
			ConversationID   uuid.UUID           `json:"conversation_id"`
			ClientMessageID  string              `json:"client_message_id"`
			Body             string              `json:"body"`
			BodyFormat       string              `json:"body_format"`
			ContentType      string              `json:"content_type"`
			Mentions         []messaging.Mention `json:"mentions,omitempty"`
			ReplyToMessageID json.RawMessage     `json:"reply_to_message_id"`
			Sequence         int64               `json:"sequence"`
			AfterSequence    int64               `json:"after_sequence"`
			CallID           uuid.UUID           `json:"call_id"`
			Video            json.RawMessage     `json:"video"`
			SupportsVideo    bool                `json:"supports_video"`
			Activity         bool                `json:"activity"`
			RoomID           uuid.UUID           `json:"room_id"`
			AttemptID        uuid.UUID           `json:"attempt_id"`
			Generation       int64               `json:"generation"`
			OwnershipStatus  bool                `json:"ownership_status"`
			TargetUserID     uuid.UUID           `json:"target_user_id"`
			TargetDeviceID   string              `json:"target_device_id"`
			Signal           json.RawMessage     `json:"signal"`
		} `json:"payload"`
	}
	if err := json.Unmarshal(payload, &request); err != nil {
		var envelope struct {
			Version   int    `json:"version"`
			Type      string `json:"type"`
			RequestID string `json:"request_id"`
		}
		if json.Unmarshal(payload, &envelope) == nil && (envelope.Type == "message.reply.send" || envelope.Type == "message.formatted.reply.send" || envelope.Type == "message.formatted.send") && unambiguousEnvelope(payload, true) {
			if protocolVersion != ProtocolVersion || envelope.Version != ProtocolVersion {
				return &RequestError{RequestID: envelope.RequestID, Err: errors.New("unsupported protocol version")}
			}
			return &RequestError{RequestID: envelope.RequestID, Err: messaging.ErrInvalidMessage}
		}
		return &RequestError{Err: errors.New("unsupported event")}
	}
	if protocolVersion != ProtocolVersion || request.Version != ProtocolVersion {
		return &RequestError{RequestID: request.RequestID, Err: errors.New("unsupported protocol version")}
	}
	var supportRef uuid.UUID
	if (request.Type == "call.start" || request.Type == "group.call.start") && request.RequestID != "" && request.Payload.ConversationID != uuid.Nil {
		supportRef = uuid.New()
		defer func() {
			if result == nil {
				return
			}
			var requestError *RequestError
			if errors.As(result, &requestError) {
				requestError.SupportRef = supportRef
				h.logCallWarning(ctx, "call start rejected", requestError, "command", request.Type, "request_id", request.RequestID, "support_ref", supportRef, "connection_id", clientConnectionID(client), "outcome", "rejected", "source", "command", "conversation_id", request.Payload.ConversationID, "actor_user_id", client.Identity().UserID, "actor_device_id", client.Identity().DeviceID)
			}
		}()
	}
	if protocolVersion == ProtocolVersion && request.Type == "conversation.reconcile" {
		return h.handleReconcile(ctx, client, request.RequestID, request.Payload.ConversationID, request.Payload.AfterSequence)
	}
	if protocolVersion == ProtocolVersion && strings.HasPrefix(request.Type, "group.call.") {
		if request.RequestID == "" {
			return &RequestError{Err: errors.New("group call request ID is required")}
		}
		if request.Type != "group.call.start" && request.Type != "group.call.prepare_start" && request.Type != "group.call.cancel_start" && request.Type != "group.call.discover" && request.Payload.Generation <= 0 {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("positive group room generation is required")}
		}
		if request.Type == "group.call.sync" && !request.Payload.OwnershipStatus {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("group call sync requires ownership status")}
		}
		if len(request.Payload.Signal) > 16*1024 || (len(request.Payload.Signal) > 0 && (!json.Valid(request.Payload.Signal) || !validGroupCallSignal(request.Payload.Signal))) {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("invalid group call signal")}
		}
		timeout := groupCallOperationTimeout
		if request.Type == "group.call.start" {
			timeout = groupCallStartTimeout
		}
		operationCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		limiter := h.rates.realtime
		if limiter == nil {
			return &RequestError{RequestID: request.RequestID, Err: rateRejection{"call", true}}
		}
		allowed, err := allowRealtimeCallCommand(operationCtx, limiter, client.Identity().UserID, request.Type)
		if err != nil || !allowed {
			if ctxErr := operationCtx.Err(); ctxErr != nil {
				return &RequestError{RequestID: request.RequestID, Err: ctxErr}
			}
			return &RequestError{RequestID: request.RequestID, Err: rateRejection{"call", err != nil}}
		}
		if request.Type == "group.call.sync" {
			return h.handleGroupRoomSync(operationCtx, client, request.RequestID, request.Payload.ConversationID, request.Payload.RoomID, request.Payload.Generation)
		}
		if request.Type == "group.call.credentials" {
			return h.handleGroupCredentials(operationCtx, client, request.RequestID, request.Payload.ConversationID, request.Payload.RoomID, request.Payload.Generation)
		}
		if request.Type == "group.call.discover" {
			return h.handleGroupRoomDiscovery(operationCtx, client, request.RequestID, request.Payload.ConversationID)
		}
		if request.Type == "group.call.prepare_start" || request.Type == "group.call.cancel_start" {
			return h.handleGroupStartAttempt(operationCtx, client, request.RequestID, request.Type, request.Payload.ConversationID, request.Payload.AttemptID)
		}
		if request.Type == "group.call.start" && request.Payload.AttemptID == uuid.Nil {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("group call attempt is required")}
		}
		return h.handleGroupRoom(operationCtx, client, request.RequestID, request.Type, request.Payload.ConversationID, request.Payload.RoomID, request.Payload.Generation, request.Payload.TargetUserID, request.Payload.TargetDeviceID, request.Payload.Signal, supportRef, request.Payload.AttemptID)
	}
	if request.Type == "presence.refresh" {
		limiter := h.rates.realtime
		if limiter == nil {
			return &RequestError{RequestID: request.RequestID, Err: rateRejection{"presence refresh", true}}
		}
		allowed, err := limiter.AllowPresenceRefresh(ctx, client.Identity().UserID)
		if err != nil || !allowed {
			return &RequestError{RequestID: request.RequestID, Err: rateRejection{"presence refresh", err != nil}}
		}
		if tracker := h.activity; tracker != nil && request.Payload.Activity {
			h.warnPresenceFailure(ctx, "activity", tracker.Activity(ctx, client.Identity().UserID))
		}
		if !h.sendPresenceSnapshot(ctx, client) {
			return &RequestError{RequestID: request.RequestID, Err: errPresenceUnavailable}
		}
		return nil
	}
	if len(request.Payload.Signal) > 16*1024 {
		return &RequestError{RequestID: request.RequestID, Err: errors.New("call signal is too large")}
	}
	if len(request.Payload.Signal) > 0 && !json.Valid(request.Payload.Signal) {
		return &RequestError{RequestID: request.RequestID, Err: errors.New("invalid call signal")}
	}
	if request.Type == "call.signal" && !validCallSignal(request.Payload.Signal) {
		return &RequestError{RequestID: request.RequestID, Err: errors.New("unsupported call signal")}
	}
	if request.Type == "call.start" || request.Type == "call.accept" || request.Type == "call.decline" || request.Type == "call.cancel" || request.Type == "call.end" || request.Type == "call.signal" || request.Type == "call.recover" {
		if request.RequestID == "" {
			return &RequestError{Err: errors.New("call request ID is required")}
		}
		if request.Type != "call.start" && request.Payload.CallID == uuid.Nil {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("call is required")}
		}
		if request.Type == "call.signal" && (len(bytes.TrimSpace(request.Payload.Signal)) == 0 || bytes.TrimSpace(request.Payload.Signal)[0] != '{') {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("signal must be an object")}
		}
		limiter := h.rates.realtime
		if limiter == nil {
			return &RequestError{RequestID: request.RequestID, Err: rateRejection{"call", true}}
		}
		allowed, err := allowRealtimeCallCommand(ctx, limiter, client.Identity().UserID, request.Type)
		if err != nil || !allowed {
			return &RequestError{RequestID: request.RequestID, Err: rateRejection{"call", err != nil}}
		}
		video := request.Type == "call.start" && string(request.Payload.Video) == "true"
		includeVideo := request.Type == "call.recover" && request.Payload.SupportsVideo
		return h.handleCall(ctx, client, request.RequestID, request.Type, request.Payload.ConversationID, request.Payload.CallID, request.Payload.Signal, supportRef, video || includeVideo)
	}
	if request.Type == "conversation.read" {
		limiter := h.rates.realtime
		if limiter == nil {
			return &RequestError{RequestID: request.RequestID, Err: rateRejection{"read", true}}
		}
		allowed, err := limiter.AllowRead(ctx, client.Identity().UserID)
		if err != nil || !allowed {
			return &RequestError{RequestID: request.RequestID, Err: rateRejection{"read", err != nil}}
		}
		if h.cursors == nil || request.Payload.Sequence < 1 {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("read cursor unavailable")}
		}
		advance, err := h.cursors.Advance(ctx, client.Identity().UserID, request.Payload.ConversationID, request.Payload.Sequence)
		if err != nil {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("could not update read cursor")}
		}
		if coordinator := h.publishers.read; coordinator != nil && coordinator.PublishRead(ctx, client.Identity().UserID, advance.RecipientIDs, request.Payload.ConversationID, advance.Cursor.Sequence, advance.Cursor.VisibleFromSequence) == nil {
			return nil
		}
		h.DeliverReadCursor(client.Identity().UserID, advance.RecipientIDs, request.Payload.ConversationID, advance.Cursor.Sequence, advance.Cursor.VisibleFromSequence)
		return nil
	}
	if request.Type == "typing.start" || request.Type == "typing.stop" {
		if h.typingRecipients == nil {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("typing unavailable")}
		}
		if request.Type == "typing.start" {
			limiter := h.rates.typing
			if limiter == nil {
				// Typing is intentionally best-effort: without its limiter this branch
				// exits before authorization, fan-out, or publication, so no event leaks.
				return nil
			}
			allowed, err := limiter.AllowTypingStart(ctx, client.Identity().UserID, request.Payload.ConversationID)
			if err != nil || !allowed {
				return nil
			}
		}
		eventType := "typing.started"
		if request.Type == "typing.stop" {
			eventType = "typing.stopped"
		}
		if err := h.DeliverTypingToConversation(ctx, eventType, request.Payload.ConversationID, client.Identity().UserID); err != nil {
			return &RequestError{RequestID: request.RequestID, Err: errors.New("conversation not found")}
		}
		if coordinator := h.publishers.typing; coordinator != nil {
			h.warnPresenceFailure(ctx, "typing", coordinator.PublishTyping(ctx, request.Payload.ConversationID, client.Identity().UserID, request.Type == "typing.start"))
		}
		return nil
	}
	formatted := request.Type == "message.formatted.send" || request.Type == "message.formatted.reply.send"
	reply := request.Type == "message.reply.send" || request.Type == "message.formatted.reply.send"
	if request.Type != "message.send" && request.Type != "message.reply.send" && !formatted {
		return &RequestError{RequestID: request.RequestID, Err: errors.New("unsupported event")}
	}
	if !unambiguousEnvelope(payload, true) {
		return &RequestError{Err: messaging.ErrInvalidMessage}
	}
	var replyTo *uuid.UUID
	if !reply && request.Payload.ReplyToMessageID != nil {
		return &RequestError{RequestID: request.RequestID, Err: messaging.ErrInvalidMessage}
	}
	if reply {
		var id uuid.UUID
		if len(request.Payload.ReplyToMessageID) == 0 || json.Unmarshal(request.Payload.ReplyToMessageID, &id) != nil || id == uuid.Nil {
			return &RequestError{RequestID: request.RequestID, Err: messaging.ErrInvalidMessage}
		}
		replyTo = &id
	}
	if request.Payload.ContentType != "text" || (formatted && request.Payload.BodyFormat != "basic_v1") || (!formatted && request.Payload.BodyFormat != "") {
		return &RequestError{RequestID: request.RequestID, Err: messaging.ErrInvalidMessage}
	}
	limiter := h.rates.message
	if limiter == nil {
		return &RequestError{RequestID: request.RequestID, Err: rateRejection{"message", true}}
	}
	allowed, err := limiter.AllowMessage(ctx, client.Identity().UserID)
	if err != nil || !allowed {
		return &RequestError{RequestID: request.RequestID, Err: rateRejection{"message", err != nil}}
	}
	message, created, err := h.sender.Send(ctx, messaging.SendRequest{SenderID: client.Identity().UserID, ConversationID: request.Payload.ConversationID, ClientMessageID: request.Payload.ClientMessageID, Body: request.Payload.Body, BodyFormat: request.Payload.BodyFormat, ContentType: request.Payload.ContentType, Mentions: request.Payload.Mentions, ReplyToMessageID: replyTo})
	if err != nil {
		return &RequestError{RequestID: request.RequestID, Err: err}
	}
	client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "message.accepted", RequestID: request.RequestID, Payload: message})
	if created {
		if coordinator := h.publishers.message; coordinator != nil && coordinator.PublishMessage(ctx, message) == nil {
			return nil
		}
		h.DeliverMessageCreated(message)
	}
	return nil
}

// Inspect only the envelope and its immediate payload, leaving opaque signal
// objects and other commands untouched. encoding/json otherwise merges objects
// and matches struct fields case-insensitively.
func unambiguousEnvelope(data []byte, inspectPayload bool) bool {
	var check func([]byte, bool) bool
	check = func(data []byte, envelope bool) bool {
		decoder := json.NewDecoder(bytes.NewReader(data))
		token, err := decoder.Token()
		if err != nil || token != json.Delim('{') {
			return false
		}
		seen := make(map[string]bool)
		for decoder.More() {
			token, err = decoder.Token()
			if err != nil {
				return false
			}
			key, ok := token.(string)
			if !ok {
				return false
			}
			key = strings.ToLower(key)
			if seen[key] {
				return false
			}
			seen[key] = true
			var value json.RawMessage
			if decoder.Decode(&value) != nil || (inspectPayload && envelope && key == "payload" && len(bytes.TrimSpace(value)) > 0 && bytes.TrimSpace(value)[0] == '{' && !check(value, false)) {
				return false
			}
		}
		_, err = decoder.Token()
		return err == nil
	}
	return check(data, true)
}

// RejectionCorrelation extracts only an unambiguous command identity for an
// admission rejection before the command reaches the application handler.
func RejectionCorrelation(data []byte) (string, string) {
	if !unambiguousEnvelope(data, true) {
		return "", ""
	}
	var envelope struct {
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
	}
	if json.Unmarshal(data, &envelope) != nil {
		return "", ""
	}
	return envelope.Type, envelope.RequestID
}

func allowRealtimeCallCommand(ctx context.Context, limiter RealtimeRateCoordinator, userID uuid.UUID, eventType string) (bool, error) {
	if strings.HasSuffix(eventType, ".signal") {
		return limiter.AllowSignal(ctx, userID)
	}
	return limiter.AllowCall(ctx, userID)
}

// handleGroupRoomDiscovery returns only a room that is still joinable under the
// current membership revision. The conversation stripe serializes this read
// with local group-call commands and the database lease serializes it with
// membership changes across replicas.
// retireStaleGroupRoomLocked publishes the atomically assigned terminal revision
// with the observed socket owners. The caller releases its membership lease
// before local delivery, which itself obtains fresh recipient leases.
func (h *Hub) retireStaleGroupRoomLocked(ctx context.Context, rooms GroupRoomCoordinator, room GroupRoom, revision int64) (*GroupRoomChange, error) {
	terminal, err := rooms.EndGroupRoomForMembershipChange(ctx, room.ConversationID, room.ID, room.Generation, room.StateRevision, revision)
	if err != nil {
		return nil, err
	}
	room.StateRevision = terminal.StateRevision
	room.Status = GroupRoomEnded
	room.Presenter = nil
	change := GroupRoomChange{Type: "ended", Room: room, MembershipProjectionRevision: revision}
	change.ParticipantConnectionIDs = groupParticipantConnectionIDs(room)
	_, publishErr := h.publishGroupRoomAfterMutation(ctx, change)
	// Retirement has committed even if the request was canceled during fanout.
	// Retain the snapshot for local delivery; Pub/Sub remains best effort.
	return &change, publishErr
}

func (h *Hub) handleGroupRoomDiscovery(ctx context.Context, client Client, requestID string, conversationID uuid.UUID) error {
	if requestID == "" || conversationID == uuid.Nil {
		return &RequestError{RequestID: requestID, Err: errors.New("invalid group call discovery request")}
	}
	unlock, err := h.lockGroupConversation(ctx, conversationID)
	if err != nil {
		return &RequestError{RequestID: requestID, Err: err}
	}
	defer unlock()
	rooms := h.callPorts.rooms
	if rooms == nil || h.groupCallAuth == nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	identity := client.Identity()
	lease, err := h.groupCallAuth.BeginGroupCall(ctx, conversationID, identity.UserID)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return &RequestError{RequestID: requestID, Err: ctxErr}
		}
		if errors.Is(err, ErrCallNotAllowed) {
			return &RequestError{RequestID: requestID, Err: ErrCallNotAllowed}
		}
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	var terminalChange *GroupRoomChange
	defer func() {
		rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer cancel()
		if rollbackErr := lease.Rollback(rollbackCtx); rollbackErr != nil {
			h.logCallWarning(ctx, "group call discovery lease rollback failed", rollbackErr, "request_id", requestID, "conversation_id", conversationID)
		}
		if terminalChange != nil {
			deliveryCtx, cancelDelivery := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
			defer cancelDelivery()
			h.deliverGroupRoomLockedContext(deliveryCtx, *terminalChange)
		}
	}()
	room, err := rooms.GetGroupRoomForConversation(ctx, conversationID)
	if ctxErr := ctx.Err(); ctxErr != nil {
		return &RequestError{RequestID: requestID, Err: ctxErr}
	}
	if errors.Is(err, ErrCallNotFound) {
		client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.discovered", RequestID: requestID, Payload: struct {
			ConversationID uuid.UUID  `json:"conversation_id"`
			Room           *GroupRoom `json:"room"`
		}{ConversationID: conversationID}})
		return nil
	}
	if err != nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	var discoveredRoom *GroupRoom
	if room.ConversationID == conversationID && room.Status != GroupRoomEnded && room.MembershipRevision == lease.MembershipRevision() && (room.Status == GroupRoomRinging || room.Status == GroupRoomActive) {
		discoveredRoom = &room
	} else if room.ConversationID == conversationID && room.Status != GroupRoomEnded && room.MembershipRevision < lease.MembershipRevision() {
		// Retire only this observed generation/revision; a concurrent replacement
		// is protected by the Redis adapter's conditional cleanup contract.
		var cleanupErr error
		terminalChange, cleanupErr = h.retireStaleGroupRoomLocked(ctx, rooms, room, lease.MembershipRevision())
		if cleanupErr != nil && !errors.Is(cleanupErr, ErrCallNotFound) && !errors.Is(cleanupErr, ErrCallNotAllowed) {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return &RequestError{RequestID: requestID, Err: ctxErr}
			}
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
	}
	client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.discovered", RequestID: requestID, Payload: struct {
		ConversationID uuid.UUID  `json:"conversation_id"`
		Room           *GroupRoom `json:"room"`
	}{ConversationID: conversationID, Room: discoveredRoom}})
	h.logCallLifecycle(ctx, "group call discovered", Call{ID: room.ID, SupportRef: room.SupportRef, ConversationID: conversationID, Status: room.Status}, "command", "group.call.discover", "request_id", requestID, "support_ref", room.SupportRef, "connection_id", clientConnectionID(client), "outcome", "accepted", "source", "command", "actor_user_id", identity.UserID, "actor_device_id", identity.DeviceID)
	return nil
}

func (h *Hub) handleGroupCredentials(ctx context.Context, client Client, requestID string, conversationID, roomID uuid.UUID, generation int64) error {
	if conversationID == uuid.Nil || roomID == uuid.Nil || generation <= 0 || clientConnectionID(client) == "" {
		return &RequestError{RequestID: requestID, Err: ErrCallNotAllowed}
	}
	unlock, err := h.lockGroupConversation(ctx, conversationID)
	if err != nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	defer unlock()
	reader := h.callPorts.ownership
	if reader == nil || h.groupCallAuth == nil || h.turn == nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	identity := client.Identity()
	lease, err := h.groupCallAuth.BeginGroupCall(ctx, conversationID, identity.UserID)
	if err != nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer cancel()
		_ = lease.Rollback(cleanup)
	}()
	participant := GroupParticipant{UserID: identity.UserID, DeviceID: identity.DeviceID, ConnectionID: clientConnectionID(client)}
	room, ownership, err := reader.SyncGroupRoomOwnership(ctx, conversationID, roomID, generation, lease.MembershipRevision(), participant)
	if err != nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	if ownership != "active" || room.ID != roomID || room.ConversationID != conversationID || room.Generation != generation || room.MembershipRevision != lease.MembershipRevision() || (room.Status != GroupRoomActive && room.Status != GroupRoomRinging) || !room.ExpiresAt.After(time.Now()) || !groupParticipantOwns(room, participant) {
		return &RequestError{RequestID: requestID, Err: ErrCallNotAllowed}
	}
	server, err := h.turn.Issue(Call{ID: room.ID, ConversationID: room.ConversationID, Status: room.Status, ExpiresAt: room.ExpiresAt}, identity.UserID)
	if err != nil || server.ExpiresAt.IsZero() || ctx.Err() != nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	if !client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.credentials", RequestID: requestID, Payload: struct {
		ConversationID uuid.UUID   `json:"conversation_id"`
		RoomID         uuid.UUID   `json:"room_id"`
		Generation     int64       `json:"generation"`
		ICEServers     []ICEServer `json:"ice_servers"`
		ICEExpiresAt   time.Time   `json:"ice_expires_at"`
	}{conversationID, roomID, generation, []ICEServer{server}, server.ExpiresAt}}) {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	return nil
}

func (h *Hub) handleGroupRoomSync(ctx context.Context, client Client, requestID string, conversationID, roomID uuid.UUID, generation int64) error {
	if requestID == "" || conversationID == uuid.Nil || roomID == uuid.Nil || generation <= 0 {
		return &RequestError{RequestID: requestID, Err: errors.New("invalid group call sync request")}
	}
	unlock, err := h.lockGroupConversation(ctx, conversationID)
	if err != nil {
		return &RequestError{RequestID: requestID, Err: err}
	}
	defer unlock()
	rooms := h.callPorts.rooms
	if rooms == nil || h.groupCallAuth == nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	identity := client.Identity()
	participant := GroupParticipant{UserID: identity.UserID, DeviceID: identity.DeviceID, ConnectionID: clientConnectionID(client)}
	lease, err := h.groupCallAuth.BeginGroupCall(ctx, conversationID, identity.UserID)
	if errors.Is(err, ErrCallNotAllowed) {
		reader := h.callPorts.ownership
		if reader == nil {
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		absent, readErr := reader.GroupReservationAbsent(ctx, identity.UserID)
		if readErr != nil {
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		status := "room_unavailable"
		if absent {
			status = "participant_absent"
		}
		client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.synced", RequestID: requestID, Payload: struct {
			RoomID          uuid.UUID `json:"room_id"`
			Generation      int64     `json:"generation"`
			Status          string    `json:"status"`
			OwnershipStatus string    `json:"ownership_status"`
		}{roomID, generation, GroupRoomEnded, status}})
		return nil
	}
	if err != nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	var terminalChange *GroupRoomChange
	defer func() {
		rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer cancel()
		_ = lease.Rollback(rollbackCtx)
		if terminalChange != nil {
			deliveryCtx, cancelDelivery := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
			defer cancelDelivery()
			h.deliverGroupRoomLockedContext(deliveryCtx, *terminalChange)
		}
	}()
	reader := h.callPorts.ownership
	if reader == nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	// Authorization and the membership lease precede any room lookup. Cleanup is
	// conditional on the exact observed generation and state revision.
	observed, lookupErr := rooms.GetGroupRoom(ctx, roomID)
	if lookupErr != nil && !errors.Is(lookupErr, ErrCallNotFound) {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	if lookupErr == nil && observed.ID == roomID && observed.ConversationID == conversationID && observed.Generation == generation && observed.MembershipRevision < lease.MembershipRevision() && (observed.Status == GroupRoomActive || observed.Status == GroupRoomRinging) {
		var endErr error
		terminalChange, endErr = h.retireStaleGroupRoomLocked(ctx, rooms, observed, lease.MembershipRevision())
		if endErr != nil && !errors.Is(endErr, ErrCallNotFound) && !errors.Is(endErr, ErrCallNotAllowed) {
			h.logCallWarning(ctx, "stale group room cleanup failed", endErr, "request_id", requestID, "room_id", roomID)
		}
	}
	room, ownership, err := reader.SyncGroupRoomOwnership(ctx, conversationID, roomID, generation, lease.MembershipRevision(), participant)
	if err != nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	if ownership == "active" {
		client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.synced", RequestID: requestID, Payload: struct {
			GroupRoom
			OwnershipStatus string `json:"ownership_status"`
		}{room, ownership}})
		return nil
	}
	if ownership != "participant_absent" && ownership != "owned_elsewhere" && ownership != "room_unavailable" {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.synced", RequestID: requestID, Payload: struct {
		RoomID          uuid.UUID `json:"room_id"`
		Generation      int64     `json:"generation"`
		Status          string    `json:"status"`
		OwnershipStatus string    `json:"ownership_status"`
	}{roomID, generation, GroupRoomEnded, ownership}})
	return nil
}

func (h *Hub) handleReconcile(ctx context.Context, client Client, requestID string, conversationID uuid.UUID, afterSequence int64) error {
	if requestID == "" || conversationID == uuid.Nil || afterSequence < 0 || h.reconcile == nil {
		return &RequestError{RequestID: requestID, Err: errors.New("reconciliation unavailable")}
	}
	limiter := h.rates.reconciliation
	if limiter == nil {
		return &RequestError{RequestID: requestID, Err: rateRejection{"reconciliation", true}}
	}
	allowed, err := limiter.AllowReconciliation(ctx, client.Identity().UserID)
	if err != nil || !allowed {
		return &RequestError{RequestID: requestID, Err: rateRejection{"reconciliation", err != nil}}
	}
	reconciliation, err := h.reconcile.Reconcile(ctx, client.Identity().UserID, conversationID, afterSequence, ReconciliationMessageLimit)
	if err != nil {
		return &RequestError{RequestID: requestID, Err: errors.New("conversation not found")}
	}
	reconciliation.ConversationID = conversationID
	if reconciliation.Messages == nil {
		reconciliation.Messages = []messaging.Message{}
	}
	client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "conversation.reconciled", RequestID: requestID, Payload: reconciliation})
	return nil
}

func (h *Hub) DeliverMessageCreated(message messaging.Message) {
	// The message has committed, so local fallback can outlive the sender.
	h.DeliverMessageFanout(context.Background(), message)
}

func (h *Hub) DeliverMessageFanout(ctx context.Context, message messaging.Message) {
	if h.delivery == nil || ctx.Err() != nil {
		return
	}
	// Live publications carry the original message. Older publishers omit its revision.
	if message.Revision != 0 && message.Revision != 1 {
		return
	}
	message.Revision = 1
	userIDs := message.RecipientIDs
	if len(userIDs) == 0 && message.RecipientID != uuid.Nil {
		userIDs = []uuid.UUID{message.RecipientID}
	}
	candidates := make(map[uuid.UUID][]Client, len(userIDs))
	var localUserIDs []uuid.UUID
	for _, userID := range userIDs {
		if _, seen := candidates[userID]; seen {
			continue
		}
		recipients := h.recipients(userID)
		candidates[userID] = recipients
		if len(recipients) > 0 {
			localUserIDs = append(localUserIDs, userID)
		}
	}
	if len(localUserIDs) == 0 {
		return
	}

	// Membership may have changed since the recipient list was constructed.
	lookupCtx, cancelLookup := context.WithTimeout(ctx, messageVisibilityTimeout)
	visible, err := h.delivery.MessageVisibleTo(lookupCtx, message.ID, localUserIDs)
	if err == nil {
		err = lookupCtx.Err()
	}
	cancelLookup()
	if err != nil {
		if ctx.Err() == nil {
			h.logger.WarnContext(ctx, "live message visibility lookup failed")
		}
		return
	}

	event := serverEvent{Version: ProtocolVersion, Type: "message.created", Payload: message}
	var marks []messaging.DeliveryMark
	for _, userID := range visible {
		for _, recipient := range candidates[userID] {
			if !recipient.SendJSON(event) {
				continue
			}
			if deviceID, err := uuid.Parse(recipient.Identity().DeviceID); err == nil {
				marks = append(marks, messaging.DeliveryMark{DeviceID: deviceID, MessageID: message.ID})
			}
		}
	}
	h.deliveryMarks.enqueue(marks)
}

func (h *Hub) DeliverReadCursor(readerID uuid.UUID, recipientIDs []uuid.UUID, conversationID uuid.UUID, sequence, visibleFromSequence int64) {
	userIDs := append([]uuid.UUID{readerID}, recipientIDs...)
	seen := make(map[uuid.UUID]struct{}, len(userIDs))
	for _, userID := range userIDs {
		if _, exists := seen[userID]; exists {
			continue
		}
		seen[userID] = struct{}{}
		for _, recipient := range h.recipients(userID) {
			recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "conversation.read", Payload: struct {
				ConversationID      uuid.UUID `json:"conversation_id"`
				UserID              uuid.UUID `json:"user_id"`
				Sequence            int64     `json:"sequence"`
				VisibleFromSequence int64     `json:"visible_from_sequence"`
			}{ConversationID: conversationID, UserID: readerID, Sequence: sequence, VisibleFromSequence: visibleFromSequence}})
		}
	}
}

func (h *Hub) handleGroupRoom(ctx context.Context, client Client, requestID, eventType string, conversationID, roomID uuid.UUID, generation int64, targetUserID uuid.UUID, targetDeviceID string, signal json.RawMessage, supportRef, attemptID uuid.UUID) error {
	unlock, err := h.lockGroupConversation(ctx, conversationID)
	if err != nil {
		return &RequestError{RequestID: requestID, Err: err}
	}
	defer unlock()
	rooms := h.callPorts.rooms
	if rooms == nil || h.groupCallAuth == nil || h.coord == nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	identity := client.Identity()
	var revision int64
	if err := ctx.Err(); err != nil {
		return &RequestError{RequestID: requestID, Err: err}
	}
	participant := GroupParticipant{UserID: identity.UserID, DeviceID: identity.DeviceID, ConnectionID: clientConnectionID(client)}
	var commandLease GroupCallLease
	commandLeaseDone := false
	var activeMemberIDs []uuid.UUID
	var localDelivery *GroupRoomChange
	var callPushJob *callpush.Job
	if eventType != "group.call.start" {
		commandLease, err = h.groupCallAuth.BeginGroupCall(ctx, conversationID, identity.UserID)
		if err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return &RequestError{RequestID: requestID, Err: ctxErr}
			}
			if errors.Is(err, ErrCallNotAllowed) {
				return &RequestError{RequestID: requestID, Err: ErrCallNotAllowed}
			}
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		defer func() {
			if !commandLeaseDone {
				rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
				defer cancel()
				if rollbackErr := commandLease.Rollback(rollbackCtx); rollbackErr != nil {
					h.logCallWarning(ctx, "group call authorization lease rollback failed", rollbackErr, "request_id", requestID, "conversation_id", conversationID)
				}
			}
		}()
		revision = commandLease.MembershipRevision()
		activeMemberIDs = commandLease.ActiveMemberIDs()
	}
	var room GroupRoom
	switch eventType {
	case "group.call.start":
		if conversationID == uuid.Nil {
			return &RequestError{RequestID: requestID, Err: errors.New("conversation is required")}
		}
		if h.groupCallAuth == nil {
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		attempts := h.callPorts.attempts
		if attempts == nil {
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		admission := h.callPorts.admission
		if admission == nil {
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		token, admissionErr := admission.AcquireCallAdmission(ctx, []uuid.UUID{identity.UserID})
		if token != "" {
			defer func() {
				releaseCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
				defer cancel()
				admission.ReleaseCallAdmission(releaseCtx, []uuid.UUID{identity.UserID}, token)
			}()
		}
		if admissionErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return &RequestError{RequestID: requestID, Err: ctxErr}
			}
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		if token == "" {
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		lease, leaseErr := h.groupCallAuth.BeginGroupCall(ctx, conversationID, identity.UserID)
		if leaseErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return &RequestError{RequestID: requestID, Err: ctxErr}
			}
			if errors.Is(leaseErr, ErrCallNotAllowed) {
				return &RequestError{RequestID: requestID, Err: ErrCallNotAllowed}
			}
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		leaseDone := false
		defer func() {
			if !leaseDone {
				rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
				defer cancel()
				if rollbackErr := lease.Rollback(rollbackCtx); rollbackErr != nil {
					h.logCallWarning(ctx, "group call start lease rollback failed", rollbackErr, "request_id", requestID, "conversation_id", conversationID)
				}
			}
		}()
		revision = lease.MembershipRevision()
		memberIDs := lease.ActiveMemberIDs()
		attemptedRoom := GroupRoom{ID: uuid.New(), SupportRef: supportRef, ConversationID: conversationID, MembershipRevision: revision, Generation: 1, Participants: []GroupParticipant{participant}}
		cleanupAttempt := func(operation string) {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
			cleanupErr := rooms.AbortGroupRoomStart(cleanupCtx, attemptedRoom.ID, attemptedRoom.Generation, participant)
			cancel()
			if cleanupErr != nil && !errors.Is(cleanupErr, ErrCallNotFound) && !errors.Is(cleanupErr, ErrCallNotAllowed) {
				err = errors.Join(err, fmt.Errorf("group room cleanup after %s: %w", operation, cleanupErr))
			}
		}
		if err = ctx.Err(); err == nil {
			if source, ok := lease.(invitationSource); ok {
				audience, loadErr := source.InvitationAudience(ctx, conversationID, identity.UserID)
				attemptedRoom.Audience, err = &audience, loadErr
			}
			if err == nil {
				room, err = attempts.StartPreparedGroupRoom(ctx, attemptedRoom, token, attemptID)
			}
		}
		if err != nil {
			cleanupAttempt("start failure")
		} else {
			room.SupportRef = supportRef
			err = ctx.Err()
			if err == nil && ctx.Err() == nil {
				change := GroupRoomChange{Type: "started", Room: room, FromUserID: identity.UserID, FromDeviceID: identity.DeviceID, RecipientUserIDs: memberIDs}
				change.ParticipantConnectionIDs = groupParticipantConnectionIDs(change.Room)
				err = h.publishGroupRoom(ctx, change)
				if err == nil {
					localDelivery = &change
				}
			} else if err == nil {
				err = ctx.Err()
			}
			if err == nil {
				err = lease.Commit(ctx)
			}
			leaseDone = err == nil
			if err != nil {
				cleanupAttempt("lease commit or fanout failure")
			} else {
				recipients := make([]uuid.UUID, 0, len(memberIDs))
				for _, memberID := range memberIDs {
					if memberID != identity.UserID {
						recipients = append(recipients, memberID)
					}
				}
				callPushJob = &callpush.Job{CallID: room.ID, ConversationID: room.ConversationID, StarterID: identity.UserID, Group: true, Recipients: recipients, ExpiresAt: room.RingExpiresAt}
			}
		}
	case "group.call.join":
		admission := h.callPorts.admission
		if admission == nil {
			err = ErrCallUnavailable
			break
		}
		room, err = rooms.GetGroupRoom(ctx, roomID)
		if err == nil && (room.ConversationID != conversationID || room.Generation != generation || room.MembershipRevision != revision) {
			err = ErrCallNotAllowed
		}
		if err == nil {
			if err = ctx.Err(); err != nil {
				break
			}
			var token string
			token, err = admission.AcquireCallAdmission(ctx, []uuid.UUID{identity.UserID})
			if err == nil {
				defer func() {
					releaseCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
					defer cancel()
					admission.ReleaseCallAdmission(releaseCtx, []uuid.UUID{identity.UserID}, token)
				}()
				if err = ctx.Err(); err == nil {
					room, err = rooms.JoinGroupRoom(ctx, roomID, participant, revision, token)
				}
			}
		}
		if err == nil {
			if err = ctx.Err(); err == nil {
				change := GroupRoomChange{Type: "participant.joined", Room: room, FromUserID: identity.UserID, FromDeviceID: identity.DeviceID}
				change.ParticipantConnectionIDs = groupParticipantConnectionIDs(change.Room)
				localDelivery, err = h.publishGroupRoomAfterMutation(ctx, change)
			}
		}
	case "group.call.leave":
		room, err = rooms.GetGroupRoom(ctx, roomID)
		if err == nil && (room.ConversationID != conversationID || room.Generation != generation || room.MembershipRevision != revision || !groupParticipantOwns(room, participant)) {
			err = ErrCallNotAllowed
		}
		if err == nil {
			if err = ctx.Err(); err != nil {
				break
			}
			room, err = rooms.LeaveGroupRoom(ctx, roomID, participant)
		}
		if err == nil {
			if err = ctx.Err(); err == nil {
				change := GroupRoomChange{Type: "participant.left", Room: room, FromUserID: identity.UserID, FromDeviceID: identity.DeviceID}
				change.ParticipantConnectionIDs = groupParticipantConnectionIDs(change.Room)
				localDelivery, err = h.publishGroupRoomAfterMutation(ctx, change)
			}
		}
	case "group.call.end":
		// Redis clears participant reservations atomically when ending a room. Keep
		// the pre-end socket ownership only in this internal fan-out envelope so
		// every participant receives the terminal snapshot.
		terminalRoom, getErr := rooms.GetGroupRoom(ctx, roomID)
		if getErr != nil {
			err = getErr
			break
		}
		if terminalRoom.ConversationID != conversationID || terminalRoom.Generation != generation || terminalRoom.MembershipRevision != revision || !groupParticipantOwns(terminalRoom, participant) {
			err = ErrCallNotAllowed
			break
		}
		if err = ctx.Err(); err != nil {
			break
		}
		room, err = rooms.EndGroupRoom(ctx, roomID, participant)
		if err == nil {
			if err = ctx.Err(); err == nil {
				// Keep the pre-end participant roster for routing, but use the
				// revision from the atomic post-end mutation result.
				terminalRoom.StateRevision = room.StateRevision
				terminalRoom.Status = GroupRoomEnded
				terminalRoom.Presenter = nil
				change := GroupRoomChange{Type: "ended", Room: terminalRoom, FromUserID: identity.UserID, FromDeviceID: identity.DeviceID}
				change.ParticipantConnectionIDs = groupParticipantConnectionIDs(change.Room)
				localDelivery, err = h.publishGroupRoomAfterMutation(ctx, change)
			}
		}
	case "group.call.presenter.start", "group.call.presenter.stop":
		room, err = rooms.GetGroupRoom(ctx, roomID)
		if err == nil && (room.ConversationID != conversationID || room.Generation != generation || room.MembershipRevision != revision || !groupParticipantOwns(room, participant)) {
			err = ErrCallNotAllowed
		}
		if err == nil {
			if err = ctx.Err(); err != nil {
				break
			}
			room, err = rooms.SetGroupPresenter(ctx, roomID, participant, eventType == "group.call.presenter.start")
		}
		if err == nil {
			if err = ctx.Err(); err == nil {
				change := GroupRoomChange{Type: strings.TrimPrefix(eventType, "group.call."), Room: room, FromUserID: identity.UserID, FromDeviceID: identity.DeviceID}
				change.ParticipantConnectionIDs = groupParticipantConnectionIDs(change.Room)
				localDelivery, err = h.publishGroupRoomAfterMutation(ctx, change)
			}
		}
	case "group.call.signal":
		if roomID == uuid.Nil || targetUserID == uuid.Nil || targetDeviceID == "" || len(signal) == 0 {
			return &RequestError{RequestID: requestID, Err: errors.New("room, target, and signal are required")}
		}
		room, err = rooms.GetGroupRoom(ctx, roomID)
		if err == nil && (room.ConversationID != conversationID || room.Generation != generation || room.MembershipRevision != revision || room.Status != GroupRoomActive) {
			err = ErrCallNotAllowed
		}
		if err == nil && !groupParticipantOwns(room, participant) {
			err = ErrCallNotAllowed
		}
		if err == nil {
			if err = ctx.Err(); err != nil {
				break
			}
			if !containsUUID(activeMemberIDs, targetUserID) || !groupParticipantExists(room, targetUserID, targetDeviceID) {
				err = ErrCallNotAllowed
			}
		}
		if err == nil {
			if err = ctx.Err(); err == nil {
				change := GroupRoomChange{Type: "signal", Room: room, FromUserID: identity.UserID, FromDeviceID: identity.DeviceID, ToUserID: targetUserID, ToDeviceID: targetDeviceID, ConnectionID: participant.ConnectionID, Signal: signal}
				change.ParticipantConnectionIDs = groupParticipantConnectionIDs(change.Room)
				err = h.publishGroupRoom(ctx, change)
				if err == nil {
					localDelivery = &change
				}
			}
		}
	default:
		return &RequestError{RequestID: requestID, Err: errors.New("unsupported group call event")}
	}
	if err == nil {
		err = ctx.Err()
	}
	if err == nil && commandLease != nil {
		err = commandLease.Commit(ctx)
		commandLeaseDone = err == nil
	}
	ackFailed := false
	if err == nil && eventType == "group.call.start" {
		ackFailed = !client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.start_accepted", RequestID: requestID, Payload: struct {
			ConversationID uuid.UUID `json:"conversation_id"`
			RoomID         uuid.UUID `json:"room_id"`
			Generation     int64     `json:"generation"`
		}{room.ConversationID, room.ID, room.Generation}})
	}
	if err == nil && localDelivery != nil {
		h.deliverGroupRoomLockedContext(ctx, *localDelivery)
	}
	if err == nil && callPushJob != nil {
		if queue := h.callPushQueue(); queue != nil {
			if !queue.Enqueue(*callPushJob) {
				slog.WarnContext(ctx, "group call push enqueue rejected")
			}
		}
	}
	if err == nil && ackFailed {
		err = ErrCallUnavailable
	}
	operationSupportRef := supportRef
	if operationSupportRef == uuid.Nil {
		operationSupportRef = room.SupportRef
	}
	if err != nil {
		h.logCallWarning(ctx, "group call command rejected", err, "command", eventType, "request_id", requestID, "support_ref", operationSupportRef, "connection_id", clientConnectionID(client), "room_id", roomID, "outcome", "rejected", "source", "command", "actor_user_id", identity.UserID, "actor_device_id", identity.DeviceID)
		return &RequestError{RequestID: requestID, SupportRef: supportRef, Err: err}
	}
	if room.SupportRef == uuid.Nil {
		room.SupportRef = supportRef
	}
	if eventType != "group.call.signal" {
		h.logCallLifecycle(ctx, "group call command accepted", Call{ID: room.ID, SupportRef: room.SupportRef, ConversationID: room.ConversationID, Status: room.Status}, "command", eventType, "request_id", requestID, "support_ref", room.SupportRef, "connection_id", clientConnectionID(client), "outcome", "accepted", "source", "command", "actor_user_id", identity.UserID, "actor_device_id", identity.DeviceID)
	}
	return nil
}

func groupParticipantOwns(room GroupRoom, participant GroupParticipant) bool {
	for _, current := range room.Participants {
		if current.UserID == participant.UserID && current.DeviceID == participant.DeviceID && current.ConnectionID == participant.ConnectionID {
			return true
		}
	}
	return false
}

func groupParticipantExists(room GroupRoom, userID uuid.UUID, deviceID string) bool {
	for _, current := range room.Participants {
		if current.UserID == userID && current.DeviceID == deviceID {
			return true
		}
	}
	return false
}

func containsUUID(values []uuid.UUID, target uuid.UUID) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}

func (h *Hub) publishGroupRoom(ctx context.Context, change GroupRoomChange) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	change.ParticipantConnectionIDs = groupParticipantConnectionIDs(change.Room)
	if rooms := h.callPorts.rooms; rooms != nil && ctx.Err() == nil {
		if err := rooms.PublishGroupRoom(ctx, change); err != nil {
			h.logCallWarning(ctx, "group call event fanout failed", err, "event", change.Type, "source", change.Source, "support_ref", change.Room.SupportRef, "room_id", change.Room.ID, "conversation_id", change.Room.ConversationID, "outcome", "failed", "stage", "fanout")
			return err
		}
	}
	return ctx.Err()
}

// publishGroupRoomAfterMutation lets Redis remain authoritative when its
// mutation succeeded but best-effort Pub/Sub fan-out did not. The returned
// snapshot is delivered locally only after the membership lease commits.
func (h *Hub) publishGroupRoomAfterMutation(ctx context.Context, change GroupRoomChange) (*GroupRoomChange, error) {
	if err := h.publishGroupRoom(ctx, change); err == nil {
		return &change, nil
	} else if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return &change, nil
}

// notifyGroupRoom is for room changes without a membership lease. Commands
// authorized by a lease defer local socket enqueue until that lease commits.
func (h *Hub) notifyGroupRoom(ctx context.Context, change GroupRoomChange) error {
	unlock, err := h.lockGroupConversation(ctx, change.Room.ConversationID)
	if err != nil {
		h.logCallWarning(ctx, "group call event delivery failed", err,
			"event", change.Type, "source", change.Source,
			"room_id", change.Room.ID, "conversation_id", change.Room.ConversationID,
			"stage", "lock")
		return err
	}
	defer unlock()
	change.ParticipantConnectionIDs = groupParticipantConnectionIDs(change.Room)
	if change.Source == "expiry_sweep" {
		h.logCallLifecycle(ctx, "group call expiry terminal event fan-out attempted", Call{ID: change.Room.ID, SupportRef: change.Room.SupportRef, ConversationID: change.Room.ConversationID, Status: change.Room.Status},
			"event", "group.call.ended", "source", change.Source, "outcome", "attempted")
	}
	h.deliverGroupRoomLockedContext(ctx, change)
	return h.publishGroupRoom(ctx, change)
}

// DeliverGroupRoom sends a neutral lifecycle snapshot or a single targeted signal.
func (h *Hub) DeliverGroupRoom(ctx context.Context, change GroupRoomChange) {
	unlock, err := h.lockGroupConversation(ctx, change.Room.ConversationID)
	if err != nil {
		return
	}
	defer unlock()
	if ctx.Err() != nil {
		return
	}
	if !h.groupRoomChangeCurrent(change) {
		return
	}
	h.deliverGroupRoomLockedContext(ctx, change)
}

func (h *Hub) deliverGroupRoomLockedContext(ctx context.Context, change GroupRoomChange) {
	change.Room = withGroupParticipantConnections(change.Room, change.ParticipantConnectionIDs)
	if change.Type == "signal" {
		for _, recipient := range h.recipients(change.ToUserID) {
			if identified, ok := recipient.(protocolIdentified); ok && identified.ProtocolVersion() < ProtocolVersion {
				continue
			}
			if recipient.Identity().DeviceID == change.ToDeviceID && groupParticipantOwns(change.Room, GroupParticipant{UserID: change.ToUserID, DeviceID: change.ToDeviceID, ConnectionID: clientConnectionID(recipient)}) {
				lease, leaseCtx, cancel := h.beginGroupDeliveryLease(ctx, change, recipient)
				if leaseCtx.Err() != nil {
					if lease != nil {
						h.finishGroupDeliveryLease(lease, leaseCtx, cancel)
					} else {
						cancel()
					}
					continue
				}
				if lease == nil {
					cancel()
					continue
				}
				room, authorized := authorizedGroupRoom(change, lease, recipient.Identity().UserID, false)
				if authorized {
					recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.signal", Payload: struct {
						RoomID       uuid.UUID       `json:"room_id"`
						Generation   int64           `json:"generation"`
						FromUserID   uuid.UUID       `json:"from_user_id"`
						FromDeviceID string          `json:"from_device_id"`
						Signal       json.RawMessage `json:"signal"`
					}{room.ID, room.Generation, change.FromUserID, change.FromDeviceID, change.Signal}})
				}
				h.finishGroupDeliveryLease(lease, leaseCtx, cancel)
			}
		}
		return
	}
	recipients := make(map[string]Client)
	orderedRecipients := make([]Client, 0, len(change.Room.Participants)+len(change.RecipientUserIDs))
	addRecipient := func(recipient Client) {
		connectionID := clientConnectionID(recipient)
		if _, exists := recipients[connectionID]; exists {
			return
		}
		recipients[connectionID] = recipient
		orderedRecipients = append(orderedRecipients, recipient)
	}
	// The initiator needs the room ID before a member can react to the start
	// notification. Sending it first preserves that causal ordering even though
	// the remaining recipients are collected from maps.
	if change.Type == "started" {
		for _, participant := range change.Room.Participants {
			if participant.UserID != change.FromUserID || participant.DeviceID != change.FromDeviceID {
				continue
			}
			for _, recipient := range h.recipients(participant.UserID) {
				if clientConnectionID(recipient) == participant.ConnectionID {
					addRecipient(recipient)
				}
			}
		}
	}
	for _, participant := range change.Room.Participants {
		for _, recipient := range h.recipients(participant.UserID) {
			if recipient.Identity().DeviceID == participant.DeviceID && clientConnectionID(recipient) == participant.ConnectionID {
				addRecipient(recipient)
			}
		}
	}
	for _, userID := range change.RecipientUserIDs {
		for _, recipient := range h.recipients(userID) {
			addRecipient(recipient)
		}
	}
	for _, recipient := range orderedRecipients {
		if ctx.Err() != nil {
			return
		}
		if identified, ok := recipient.(protocolIdentified); ok && identified.ProtocolVersion() < ProtocolVersion {
			continue
		}
		lease, leaseCtx, cancel := h.beginGroupDeliveryLease(ctx, change, recipient)
		if leaseCtx.Err() != nil {
			if lease != nil {
				h.finishGroupDeliveryLease(lease, leaseCtx, cancel)
			} else {
				cancel()
			}
			continue
		}
		if change.Type == "ended" {
			// A deletion projection has no membership row to authorize against.
			// All other terminal payloads require a fresh lease held through enqueue.
			if change.MembershipProjectionDeleted || lease == nil {
				recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.ended", Payload: struct {
					RoomID        uuid.UUID `json:"room_id"`
					Generation    int64     `json:"generation"`
					Status        string    `json:"status"`
					StateRevision int64     `json:"state_revision"`
					SupportRef    uuid.UUID `json:"support_ref,omitzero"`
				}{change.Room.ID, change.Room.Generation, GroupRoomEnded, change.Room.StateRevision, change.Room.SupportRef}})
				if lease != nil {
					h.finishGroupDeliveryLease(lease, leaseCtx, cancel)
				} else {
					cancel()
				}
				continue
			}
			room, authorized := authorizedGroupRoom(change, lease, recipient.Identity().UserID, true)
			if authorized {
				h.sendFullGroupRoom(ctx, change, room, recipient)
			} else {
				recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call.ended", Payload: struct {
					RoomID        uuid.UUID `json:"room_id"`
					Generation    int64     `json:"generation"`
					Status        string    `json:"status"`
					StateRevision int64     `json:"state_revision"`
					SupportRef    uuid.UUID `json:"support_ref,omitzero"`
				}{change.Room.ID, change.Room.Generation, GroupRoomEnded, change.Room.StateRevision, change.Room.SupportRef}})
			}
			h.finishGroupDeliveryLease(lease, leaseCtx, cancel)
			continue
		}
		if lease == nil {
			cancel()
			continue
		}
		room, authorized := authorizedGroupRoom(change, lease, recipient.Identity().UserID, false)
		if authorized {
			h.sendFullGroupRoom(ctx, change, room, recipient)
		}
		h.finishGroupDeliveryLease(lease, leaseCtx, cancel)
	}
}

// beginGroupDeliveryLease bounds how long fan-out can hold the authoritative
// membership lock while a recipient's socket queue is admitted.
func (h *Hub) beginGroupDeliveryLease(parent context.Context, change GroupRoomChange, recipient Client) (GroupCallLease, context.Context, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(parent, groupCallOperationTimeout)
	if h.groupCallAuth == nil || ctx.Err() != nil {
		return nil, ctx, cancel
	}
	lease, err := h.groupCallAuth.BeginGroupCall(ctx, change.Room.ConversationID, recipient.Identity().UserID)
	if err != nil || lease == nil || ctx.Err() != nil {
		if lease != nil {
			h.finishGroupDeliveryLease(lease, ctx, cancel)
			return nil, ctx, func() {}
		}
		return nil, ctx, cancel
	}
	return lease, ctx, cancel
}

func (h *Hub) finishGroupDeliveryLease(lease GroupCallLease, ctx context.Context, cancel context.CancelFunc) {
	rollbackCtx, rollbackCancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	_ = lease.Rollback(rollbackCtx)
	rollbackCancel()
	cancel()
}

func authorizedGroupRoom(change GroupRoomChange, lease GroupCallLease, recipientID uuid.UUID, terminal bool) (GroupRoom, bool) {
	if lease == nil {
		return GroupRoom{}, false
	}
	revision := lease.MembershipRevision()
	if terminal {
		minimumRevision := change.MembershipProjectionRevision
		if minimumRevision == 0 {
			minimumRevision = change.Room.MembershipRevision
		}
		if revision < minimumRevision {
			return GroupRoom{}, false
		}
	} else if revision != change.Room.MembershipRevision {
		return GroupRoom{}, false
	}
	memberIDs := lease.ActiveMemberIDs()
	activeMembers := make(map[uuid.UUID]struct{}, len(memberIDs))
	for _, userID := range memberIDs {
		activeMembers[userID] = struct{}{}
	}
	if _, active := activeMembers[recipientID]; !active {
		return GroupRoom{}, false
	}
	room := change.Room
	room.Participants = make([]GroupParticipant, 0, len(change.Room.Participants))
	connections := make(map[string]string, len(change.ParticipantConnectionIDs))
	for _, participant := range change.Room.Participants {
		if _, active := activeMembers[participant.UserID]; !active {
			continue
		}
		room.Participants = append(room.Participants, participant)
		key := groupParticipantKey(participant.UserID, participant.DeviceID)
		if connectionID := change.ParticipantConnectionIDs[key]; connectionID != "" {
			connections[key] = connectionID
		}
	}
	if room.Presenter != nil {
		if _, active := activeMembers[room.Presenter.UserID]; !active {
			room.Presenter = nil
		} else if connectionID := connections[groupParticipantKey(room.Presenter.UserID, room.Presenter.DeviceID)]; connectionID != "" {
			room.Presenter.ConnectionID = connectionID
		}
	}
	room = withGroupParticipantConnections(room, connections)
	return room, true
}

func (h *Hub) sendFullGroupRoom(ctx context.Context, change GroupRoomChange, room GroupRoom, recipient Client) {
	var iceServers []ICEServer
	var iceExpiresAt *time.Time
	identity := recipient.Identity()
	if (room.Status == GroupRoomActive || room.Status == GroupRoomRinging) && h.turn != nil && groupParticipantOwns(room, GroupParticipant{UserID: identity.UserID, DeviceID: identity.DeviceID, ConnectionID: clientConnectionID(recipient)}) {
		server, err := h.turn.Issue(Call{ID: room.ID, ConversationID: room.ConversationID, Status: room.Status, ExpiresAt: room.ExpiresAt}, recipient.Identity().UserID)
		if err != nil {
			h.logCallWarning(ctx, "group TURN credential issuance failed", err, "event", change.Type, "room_id", room.ID, "participant_user_id", recipient.Identity().UserID)
			return
		}
		iceServers = []ICEServer{server}
		if !server.ExpiresAt.IsZero() {
			iceExpiresAt = &server.ExpiresAt
		}
	}
	recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "group.call." + change.Type, Payload: struct {
		GroupRoom
		ICEServers   []ICEServer `json:"ice_servers,omitempty"`
		ICEExpiresAt *time.Time  `json:"ice_expires_at,omitempty"`
	}{GroupRoom: room, ICEServers: iceServers, ICEExpiresAt: iceExpiresAt}})
}

func (h *Hub) lockGroupConversation(ctx context.Context, conversationID uuid.UUID) (func(), error) {
	// Fixed stripes bound synchronization state independently of conversation
	// cardinality. Hash collisions only serialize unrelated conversations.
	var hash uint64 = 14695981039346656037
	for _, b := range conversationID {
		hash ^= uint64(b)
		hash *= 1099511628211
	}
	lock := h.groupOrder[hash%uint64(len(h.groupOrder))]
	select {
	case lock <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-lock
			return nil, err
		}
		return func() { <-lock }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// groupRoomChangeCurrent rejects delayed pub/sub room snapshots after a
// membership revision has advanced. BeginGroupCall is a short read lease
// that also proves the event actor is still an active member.
func (h *Hub) groupRoomChangeCurrent(change GroupRoomChange) bool {
	if h.groupCallAuth == nil || change.Room.MembershipRevision <= 0 {
		return false
	}
	if change.Type == "started" {
		rooms := h.callPorts.rooms
		if rooms == nil {
			return false
		}
		ctx, cancel := context.WithTimeout(context.Background(), groupCallOperationTimeout)
		current, err := rooms.GetGroupRoom(ctx, change.Room.ID)
		cancel()
		if err != nil || current.ID != change.Room.ID || current.ConversationID != change.Room.ConversationID || current.Generation != change.Room.Generation || (current.Status != GroupRoomRinging && current.Status != GroupRoomActive) || !current.ExpiresAt.After(time.Now()) || (!current.RingExpiresAt.IsZero() && !current.RingExpiresAt.After(time.Now())) {
			return false
		}
	}
	if change.Type == "ended" && change.MembershipProjectionRevision > change.Room.MembershipRevision {
		if change.MembershipProjectionDeleted {
			// A deletion projection comes from the trusted PostgreSQL outbox; the
			// group row is intentionally no longer available to query remotely.
			return true
		}
		verifier := h.callPorts.projections
		if verifier == nil {
			return false
		}
		ctx, cancel := context.WithTimeout(context.Background(), groupCallOperationTimeout)
		defer cancel()
		revision, err := verifier.GroupMembershipRevision(ctx, change.Room.ConversationID)
		return err == nil && revision >= change.MembershipProjectionRevision
	}
	actorID := change.FromUserID
	if actorID == uuid.Nil && len(change.Room.Participants) > 0 {
		actorID = change.Room.Participants[0].UserID
	}
	if actorID == uuid.Nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), groupCallOperationTimeout)
	defer cancel()
	lease, err := h.groupCallAuth.BeginGroupCall(ctx, change.Room.ConversationID, actorID)
	if err != nil {
		return false
	}
	defer func() {
		rollbackCtx, rollbackCancel := context.WithTimeout(context.Background(), time.Second)
		defer rollbackCancel()
		_ = lease.Rollback(rollbackCtx)
	}()
	return lease.MembershipRevision() == change.Room.MembershipRevision
}

func groupParticipantConnectionIDs(room GroupRoom) map[string]string {
	connections := make(map[string]string, len(room.Participants))
	for _, participant := range room.Participants {
		if participant.ConnectionID != "" {
			connections[groupParticipantKey(participant.UserID, participant.DeviceID)] = participant.ConnectionID
		}
	}
	return connections
}

func withGroupParticipantConnections(room GroupRoom, connections map[string]string) GroupRoom {
	for index := range room.Participants {
		room.Participants[index].ConnectionID = connections[groupParticipantKey(room.Participants[index].UserID, room.Participants[index].DeviceID)]
	}
	if room.Presenter != nil {
		room.Presenter.ConnectionID = connections[groupParticipantKey(room.Presenter.UserID, room.Presenter.DeviceID)]
	}
	return room
}

func groupParticipantKey(userID uuid.UUID, deviceID string) string {
	return userID.String() + ":" + deviceID
}

func (h *Hub) handleCall(ctx context.Context, client Client, requestID, eventType string, conversationID, callID uuid.UUID, signal json.RawMessage, supportRef uuid.UUID, video bool) error {
	if h.calls == nil || h.presence == nil || h.coord == nil {
		return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
	}
	identity := client.Identity()
	var (
		call Call
		err  error
	)
	switch eventType {
	case "call.start":
		if conversationID == uuid.Nil {
			return &RequestError{RequestID: requestID, Err: errors.New("conversation is required")}
		}
		recipientID, recipientErr := h.presence.RecipientID(ctx, identity.UserID, conversationID)
		if recipientErr != nil {
			return &RequestError{RequestID: requestID, Err: errors.New("conversation not found")}
		}
		admission := h.callPorts.admission
		if admission == nil {
			err = ErrCallUnavailable
		}
		var token string
		if err == nil {
			token, err = admission.AcquireCallAdmission(ctx, []uuid.UUID{identity.UserID, recipientID})
		}
		if token != "" {
			defer func() {
				releaseCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
				defer cancel()
				admission.ReleaseCallAdmission(releaseCtx, []uuid.UUID{identity.UserID, recipientID}, token)
			}()
		}
		if err == nil {
			start := Call{ID: uuid.New(), Video: video, SupportRef: supportRef, ConversationID: conversationID, CallerID: identity.UserID, RecipientID: recipientID, CallerDeviceID: identity.DeviceID, CallerConnectionID: clientConnectionID(client)}
			if source := h.callPorts.invitations; source != nil {
				audience, loadErr := source.InvitationAudience(ctx, conversationID, identity.UserID)
				start.Audience, err = &audience, loadErr
			}
			if err == nil {
				call, err = h.calls.Start(ctx, start, token)
			}
		}
		if err == nil {
			h.publishCall(ctx, CallChange{Type: "started", Call: call})
			if queue := h.callPushQueue(); queue != nil {
				if !queue.Enqueue(callpush.Job{CallID: call.ID, ConversationID: call.ConversationID, StarterID: call.CallerID, Recipients: []uuid.UUID{call.RecipientID}, ExpiresAt: call.ExpiresAt}) {
					slog.WarnContext(ctx, "direct call push enqueue rejected")
				}
			}
		}
	case "call.recover":
		call, err = h.calls.Get(ctx, callID)
		if err != nil && !errors.Is(err, ErrCallNotFound) {
			return &RequestError{RequestID: requestID, Err: ErrCallUnavailable}
		}
		recovery := CallRecovery{Status: CallRecoveryMissed}
		if err == nil && call.RecipientID == identity.UserID && call.Status == CallRinging && h.now().Before(call.ExpiresAt) {
			recovery.Status = CallRecoveryRinging
			recovery.Call = &CallRecoveryProjection{
				Video:          video && call.Video,
				CallID:         call.ID,
				ConversationID: call.ConversationID,
				CallerID:       call.CallerID,
				Status:         call.Status,
				ExpiresAt:      call.ExpiresAt,
			}
		}
		client.SendJSON(serverEvent{Version: ProtocolVersion, Type: "call.recovered", RequestID: requestID, Payload: recovery})
		return nil
	case "call.accept":
		call, err = h.calls.Accept(ctx, callID, identity.UserID, identity.DeviceID, clientConnectionID(client))
		if err == nil {
			if credentialErr := h.validateCallCredentials(call); credentialErr != nil {
				ended, endErr := h.calls.End(ctx, call.ID, identity.UserID, identity.DeviceID, clientConnectionID(client))
				if endErr == nil {
					h.publishCall(ctx, CallChange{Type: "ended", Call: ended})
				} else {
					h.logCallWarning(ctx, "could not release call after credential failure", endErr, "call_id", call.ID)
				}
				err = credentialErr
			} else {
				h.publishCall(ctx, CallChange{Type: "accepted", Call: call})
			}
		}
	case "call.decline":
		call, err = h.calls.Decline(ctx, callID, identity.UserID, identity.DeviceID, clientConnectionID(client))
		if err == nil {
			h.publishCall(ctx, CallChange{Type: "declined", Call: call})
		}
	case "call.cancel":
		call, err = h.calls.Cancel(ctx, callID, identity.UserID, identity.DeviceID, clientConnectionID(client))
		if err == nil {
			h.publishCall(ctx, CallChange{Type: "ended", Call: call})
		}
	case "call.end":
		call, err = h.calls.End(ctx, callID, identity.UserID, identity.DeviceID, clientConnectionID(client))
		if err == nil {
			h.publishCall(ctx, CallChange{Type: "ended", Call: call})
		}
	case "call.signal":
		if callID == uuid.Nil || len(signal) == 0 {
			return &RequestError{RequestID: requestID, Err: errors.New("call and signal are required")}
		}
		call, err = h.calls.Get(ctx, callID)
		if err == nil && call.Status != CallActive {
			err = ErrCallNotAllowed
		}
		if err == nil {
			var toDeviceID string
			var toConnectionID string
			switch {
			case identity.UserID == call.CallerID && identity.DeviceID == call.CallerDeviceID && (call.CallerConnectionID == "" || clientConnectionID(client) == call.CallerConnectionID) && call.AcceptedDeviceID != "":
				toDeviceID = call.AcceptedDeviceID
				toConnectionID = call.AcceptedConnectionID
			case identity.UserID == call.RecipientID && identity.DeviceID == call.AcceptedDeviceID && (call.AcceptedConnectionID == "" || clientConnectionID(client) == call.AcceptedConnectionID):
				toDeviceID = call.CallerDeviceID
				toConnectionID = call.CallerConnectionID
			default:
				err = ErrCallNotAllowed
			}
			if err == nil {
				h.publishCall(ctx, CallChange{Type: "signal", Call: call, FromDeviceID: identity.DeviceID, ToDeviceID: toDeviceID, FromConnectionID: clientConnectionID(client), ToConnectionID: toConnectionID, Signal: signal})
			}
		}
	default:
		return &RequestError{RequestID: requestID, Err: errors.New("unsupported event")}
	}
	if err != nil {
		h.logCallWarning(ctx, "call command rejected", err, "command", eventType, "request_id", requestID, "support_ref", call.SupportRef, "connection_id", clientConnectionID(client), "call_id", callID, "outcome", "rejected", "source", "command", "actor_user_id", identity.UserID, "actor_device_id", identity.DeviceID)
		return &RequestError{RequestID: requestID, SupportRef: supportRef, Err: err}
	}
	if eventType != "call.signal" {
		h.logCallLifecycle(ctx, "call command accepted", call, "command", eventType, "request_id", requestID, "support_ref", call.SupportRef, "connection_id", clientConnectionID(client), "outcome", "accepted", "source", "command", "actor_user_id", identity.UserID, "actor_device_id", identity.DeviceID)
	}
	return nil
}

func (h *Hub) publishCall(ctx context.Context, change CallChange) {
	change.CallerConnectionID = change.Call.CallerConnectionID
	change.AcceptedConnectionID = change.Call.AcceptedConnectionID
	if change.Type != "signal" {
		source := change.Source
		if source == "" {
			source = "command"
		}
		h.logCallLifecycle(ctx, "call event emitted", change.Call, "event", change.Type, "source", source, "outcome", "emitted")
	}
	h.DeliverCall(change)
	if h.calls != nil {
		if err := h.calls.PublishCall(ctx, change); err != nil {
			h.logCallWarning(ctx, "call event fanout failed", err, "event", change.Type, "source", change.Source, "support_ref", change.Call.SupportRef, "call_id", change.Call.ID, "conversation_id", change.Call.ConversationID, "outcome", "failed")
		}
	}
}

func (h *Hub) logCallLifecycle(ctx context.Context, message string, call Call, args ...any) {
	if h.logger == nil {
		return
	}
	fields := []any{"call_id", call.ID, "support_ref", call.SupportRef, "conversation_id", call.ConversationID, "caller_id", call.CallerID, "recipient_id", call.RecipientID, "status", call.Status}
	h.logger.InfoContext(ctx, message, boundedCallLogArgs(append(fields, args...)...)...)
}

func (h *Hub) warnPresenceFailure(ctx context.Context, stage string, err error) {
	if err != nil && h.logger != nil && !errors.Is(ctx.Err(), context.Canceled) {
		h.logger.WarnContext(ctx, "presence operation failed", "stage", stage)
	}
}

func (h *Hub) logCallWarning(ctx context.Context, message string, err error, args ...any) {
	if h.logger == nil {
		return
	}
	fields := append([]any{"reason", callErrorReason(err)}, args...)
	h.logger.WarnContext(ctx, message, boundedCallLogArgs(fields...)...)
}

func boundedCallLogArgs(args ...any) []any {
	bounded := make([]any, len(args))
	copy(bounded, args)
	for index := 1; index < len(bounded); index += 2 {
		value, ok := bounded[index].(string)
		if ok && len(value) > 128 {
			bounded[index] = value[:128]
		}
	}
	return bounded
}

func callErrorReason(err error) string {
	switch {
	case errors.Is(err, ErrCallUnavailable):
		return "unavailable"
	case errors.Is(err, ErrCallBusy):
		return "busy"
	case errors.Is(err, ErrCallNotFound):
		return "not_found"
	case errors.Is(err, ErrCallNotAllowed):
		return "not_allowed"
	case errors.Is(err, ErrCallTaken):
		return "already_taken"
	case errors.Is(err, ErrGroupRoomFull):
		return "group_full"
	case err != nil && err.Error() == "call rate limit exceeded":
		return "rate_limited"
	case err != nil && err.Error() == "recipient is offline":
		return "recipient_offline"
	default:
		return "internal"
	}
}

// DeliverCall fans an already-authorized call event only to participating devices.
func (h *Hub) DeliverCall(change CallChange) {
	call := change.Call
	if call.CallerConnectionID == "" {
		call.CallerConnectionID = change.CallerConnectionID
	}
	if call.AcceptedConnectionID == "" {
		call.AcceptedConnectionID = change.AcceptedConnectionID
	}
	send := func(userID uuid.UUID, deviceID, connectionID, eventType string, payload any) {
		for _, recipient := range h.recipients(userID) {
			if recipient.Identity().DeviceID == deviceID && (connectionID == "" || clientConnectionID(recipient) == connectionID) {
				recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: eventType, Payload: payload})
			}
		}
	}
	switch change.Type {
	case "started":
		// A recipient can accept as soon as its incoming event is enqueued. Queue
		// the caller's ring first, otherwise a fast accept may overtake it and the
		// caller cannot correlate the accepted event to a call ID yet.
		send(call.CallerID, call.CallerDeviceID, call.CallerConnectionID, "call.ringing", call)
		for _, recipient := range h.recipients(call.RecipientID) {
			recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "call.incoming", Payload: call})
		}
	case "accepted":
		callerPayload := h.callAcceptedPayload(call, call.CallerID)
		recipientPayload := h.callAcceptedPayload(call, call.RecipientID)
		if callerPayload == nil || recipientPayload == nil {
			return
		}
		send(call.CallerID, call.CallerDeviceID, call.CallerConnectionID, "call.accepted", callerPayload)
		send(call.RecipientID, call.AcceptedDeviceID, call.AcceptedConnectionID, "call.accepted", recipientPayload)
	case "declined":
		send(call.CallerID, call.CallerDeviceID, call.CallerConnectionID, "call.declined", call)
		for _, recipient := range h.recipients(call.RecipientID) {
			recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "call.declined", Payload: call})
		}
	case "ended":
		send(call.CallerID, call.CallerDeviceID, call.CallerConnectionID, "call.ended", call)
		if call.AcceptedDeviceID != "" {
			send(call.RecipientID, call.AcceptedDeviceID, call.AcceptedConnectionID, "call.ended", call)
			return
		}
		for _, recipient := range h.recipients(call.RecipientID) {
			recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: "call.ended", Payload: call})
		}
	case "signal":
		userID := call.CallerID
		if change.ToDeviceID == call.AcceptedDeviceID {
			userID = call.RecipientID
		}
		send(userID, change.ToDeviceID, change.ToConnectionID, "call.signal", struct {
			CallID uuid.UUID       `json:"call_id"`
			Signal json.RawMessage `json:"signal"`
		}{CallID: call.ID, Signal: change.Signal})
	}
}

func (h *Hub) callAcceptedPayload(call Call, userID uuid.UUID) any {
	if h.turn == nil {
		return nil
	}
	server, err := h.turn.Issue(call, userID)
	if err != nil {
		return nil
	}
	return struct {
		Call
		ICEServers []ICEServer `json:"ice_servers"`
	}{Call: call, ICEServers: []ICEServer{server}}
}

func (h *Hub) validateCallCredentials(call Call) error {
	if h.turn == nil {
		return ErrCallUnavailable
	}
	if _, err := h.turn.Issue(call, call.CallerID); err != nil {
		return ErrCallUnavailable
	}
	if _, err := h.turn.Issue(call, call.RecipientID); err != nil {
		return ErrCallUnavailable
	}
	return nil
}

func (h *Hub) replayPending(ctx context.Context, client Client) {
	if h.delivery == nil {
		return
	}
	deviceID, err := uuid.Parse(client.Identity().DeviceID)
	if err != nil {
		return
	}
	const batchSize = 100
	var cursor messaging.PendingCursor
	var pages, catchUpPages int
	listedCandidates := false
	for ctx.Err() == nil {
		page, err := h.delivery.PendingIDs(ctx, deviceID, cursor, batchSize)
		if err != nil || (!page.Done && page.Next == cursor) {
			return
		}
		for _, id := range page.IDs {
			attempt := func(try func(any, *time.Time) bool) (bool, error) {
				attemptCtx, cancel := context.WithTimeout(ctx, messageVisibilityTimeout)
				defer cancel()
				return h.delivery.AdmitPending(attemptCtx, deviceID, id, func(message messaging.Message) bool {
					if attemptCtx.Err() != nil {
						return false
					}
					return try(serverEvent{Version: ProtocolVersion, Type: "message.created", Payload: message}, message.ExpiresAt)
				})
			}
			if replay, ok := client.(replayClient); ok {
				if !replay.SendReplay(ctx, attempt) {
					return
				}
				continue
			}
			done, err := attempt(func(event any, expires *time.Time) bool {
				return ctx.Err() == nil && (expires == nil || time.Now().Before(*expires)) && client.SendJSON(event)
			})
			if err != nil || !done {
				return
			}
		}
		cursor = page.Next
		if catchUpPages > 0 {
			catchUpPages--
			if page.Done || catchUpPages == 0 {
				return
			}
			continue
		}
		pages++
		listedCandidates = listedCandidates || len(page.IDs) > 0
		if page.Done {
			if pages == 1 || !listedCandidates {
				return
			}
			// A send may commit behind the cursor even if listed candidates
			// become ineligible. Check once from the start with a new bound
			// and a budget from the first pass.
			cursor = messaging.PendingCursor{}
			catchUpPages = pages
		}
	}
}

func validCallSignal(signal json.RawMessage) bool {
	return validateCallSignal(signal, false)
}

func validGroupCallSignal(signal json.RawMessage) bool {
	return validateCallSignal(signal, true)
}

func validateCallSignal(signal json.RawMessage, group bool) bool {
	decoder := json.NewDecoder(bytes.NewReader(signal))
	var fields map[string]json.RawMessage
	if err := decoder.Decode(&fields); err != nil || fields == nil {
		return false
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return false
	}
	typeField, ok := fields["type"]
	if !ok {
		return false
	}
	var signalType string
	if err := json.Unmarshal(typeField, &signalType); err != nil {
		return false
	}
	validObject := func(raw json.RawMessage) bool {
		trimmed := bytes.TrimSpace(raw)
		return len(trimmed) > 0 && trimmed[0] == '{' && json.Valid(trimmed)
	}
	switch signalType {
	case "offer", "answer":
		expectedFields := 2
		if group {
			expectedFields++
			var id string
			if err := json.Unmarshal(fields["negotiation_id"], &id); err != nil {
				return false
			}
			parsed, err := uuid.Parse(id)
			if err != nil || parsed == uuid.Nil || parsed.String() != id {
				return false
			}
		}
		if len(fields) != expectedFields {
			return false
		}
		sdp, ok := fields["sdp"]
		if !ok {
			return false
		}
		var value string
		return json.Unmarshal(sdp, &value) == nil && value != ""
	case "candidate":
		candidate, ok := fields["candidate"]
		return len(fields) == 2 && ok && validObject(candidate) && (!group || validGroupICECandidate(candidate))
	case "screen-share-started", "screen-share-stopped", "camera-started", "camera-stopped":
		return len(fields) == 1
	default:
		return false
	}
}

func (h *Hub) DeliverTyping(eventType string, conversationID, userID uuid.UUID, recipientIDs []uuid.UUID) {
	for _, recipientID := range recipientIDs {
		if recipientID == userID {
			continue
		}
		for _, recipient := range h.recipients(recipientID) {
			recipient.SendJSON(serverEvent{Version: ProtocolVersion, Type: eventType, Payload: struct {
				ConversationID uuid.UUID `json:"conversation_id"`
				UserID         uuid.UUID `json:"user_id"`
			}{ConversationID: conversationID, UserID: userID}})
		}
	}
}

// DeliverTypingToConversation is the application boundary used by both local
// commands and Redis pub/sub delivery. It always re-authorizes recipients from
// current conversation membership instead of trusting transport-supplied IDs.
func (h *Hub) DeliverTypingToConversation(ctx context.Context, eventType string, conversationID, userID uuid.UUID) error {
	if h.typingRecipients == nil {
		return errors.New("typing recipients unavailable")
	}
	recipientIDs, err := h.typingRecipients.ResolveTypingRecipients(ctx, userID, conversationID)
	if err != nil {
		return err
	}
	h.DeliverTyping(eventType, conversationID, userID, recipientIDs)
	return nil
}

type serverEvent struct {
	Version   int    `json:"version"`
	Type      string `json:"type"`
	RequestID string `json:"request_id,omitempty"`
	Payload   any    `json:"payload,omitempty"`
}

func (h *Hub) recipients(userID uuid.UUID) []Client {
	h.mu.RLock()
	defer h.mu.RUnlock()
	clients := h.userClients[userID]
	recipients := make([]Client, 0, len(clients))
	for _, client := range clients {
		recipients = append(recipients, client)
	}
	return recipients
}

func (h *Hub) removeUserClientLocked(userID uuid.UUID, clientKey string) {
	clients := h.userClients[userID]
	delete(clients, clientKey)
	if len(clients) == 0 {
		delete(h.userClients, userID)
	}
}

func clientConnectionID(client Client) string {
	if identified, ok := client.(connectionIdentified); ok && identified.ConnectionID() != "" {
		return identified.ConnectionID()
	}
	return key(client.Identity())
}

func presenceConnectionID(client Client) string {
	connectionID := clientConnectionID(client)
	if connectionID == key(client.Identity()) {
		return connectionID
	}
	return (SocketLease{DeviceID: client.Identity().DeviceID, ConnectionID: connectionID}).PresenceID()
}

func key(identity sharedauth.Identity) string {
	return identity.UserID.String() + ":" + identity.DeviceID
}

func (h *Hub) userOnlineLocked(userID uuid.UUID) bool {
	return len(h.userClients[userID]) > 0
}

func (h *Hub) onlineUsersLocked() map[uuid.UUID]bool {
	users := make(map[uuid.UUID]bool)
	for _, client := range h.clients {
		users[client.Identity().UserID] = true
	}
	return users
}
