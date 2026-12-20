package redis

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"sync"
	"time"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
	"github.com/KovalMax/zwei/services/shared/messaging"
	"github.com/google/uuid"
	redis "github.com/redis/go-redis/v9"
)

const (
	presenceChannel       = "zwei:presence"
	conversationChannel   = "zwei:conversation"
	typingChannel         = "zwei:typing"
	messageChannel        = "zwei:message"
	readChannel           = "zwei:read"
	presenceTTL           = 30 * time.Second
	websocketTicketTTL    = 30 * time.Second
	messageWindow         = time.Minute
	messageLimit          = 60
	typingStartTTL        = time.Second
	presenceRefreshWindow = time.Minute
	presenceRefreshLimit  = 30
	reconciliationWindow  = time.Minute
	reconciliationLimit   = 30
	readWindow            = time.Minute
	readLimit             = 300
	callWindow            = time.Minute
	callLimit             = 30
	signalWindow          = time.Minute
	signalLimit           = 240
	connectionBudgetTTL   = 90 * time.Second
	connectionBudgetLimit = 8
	presenceLookupBatch   = 512
)

type Change struct {
	Source string    `json:"source,omitempty"`
	UserID uuid.UUID `json:"user_id"`
	Online bool      `json:"online"`
}

type ConversationChange struct {
	Source             string      `json:"source,omitempty"`
	ConversationID     uuid.UUID   `json:"conversation_id"`
	MembershipRevision int64       `json:"membership_revision,omitempty"`
	Deleted            bool        `json:"deleted,omitempty"`
	UserIDs            []uuid.UUID `json:"user_ids"`
}

type TypingChange struct {
	Source         string    `json:"source,omitempty"`
	ConversationID uuid.UUID `json:"conversation_id"`
	UserID         uuid.UUID `json:"user_id"`
	Started        bool      `json:"started"`
}

type MessageChange struct {
	Message      messaging.Message `json:"message"`
	RecipientID  uuid.UUID         `json:"recipient_id"`
	RecipientIDs []uuid.UUID       `json:"recipient_ids"`
}

type ReadChange struct {
	ConversationID      uuid.UUID   `json:"conversation_id"`
	ReaderID            uuid.UUID   `json:"reader_id"`
	RecipientIDs        []uuid.UUID `json:"recipient_ids"`
	Sequence            int64       `json:"sequence"`
	VisibleFromSequence int64       `json:"visible_from_sequence"`
}

var _ application.ConnectionBudget = (*PresenceCoordinator)(nil)

type PresenceCoordinator struct {
	client            *redis.Client
	instanceID        string
	mu                sync.Mutex
	connections       map[string]uuid.UUID
	budgetConnections map[string]application.SocketLease
}

func NewPresenceCoordinator(rawURL string) (*PresenceCoordinator, error) {
	options, err := redis.ParseURL(rawURL)
	if err != nil {
		return nil, err
	}
	options.ContextTimeoutEnabled = true
	return &PresenceCoordinator{client: redis.NewClient(options), instanceID: uuid.NewString(), connections: make(map[string]uuid.UUID)}, nil
}

func (c *PresenceCoordinator) Ping(ctx context.Context) error { return c.client.Ping(ctx).Err() }
func (c *PresenceCoordinator) Close() error                   { return c.client.Close() }

// ConsumeWebSocketTicket atomically permits one upgrade for a signed ticket across all replicas.
func (c *PresenceCoordinator) ConsumeWebSocketTicket(ctx context.Context, ticket string) (bool, error) {
	return c.client.SetNX(ctx, websocketTicketKey(ticket), "1", websocketTicketTTL).Result()
}

func (c *PresenceCoordinator) AllowMessage(ctx context.Context, userID uuid.UUID) (bool, error) {
	return c.allow(ctx, messageRateKey(userID), messageWindow, messageLimit)
}

func (c *PresenceCoordinator) AllowTypingStart(ctx context.Context, userID, conversationID uuid.UUID) (bool, error) {
	return c.client.SetNX(ctx, typingRateKey(userID, conversationID), "1", typingStartTTL).Result()
}

func (c *PresenceCoordinator) AllowPresenceRefresh(ctx context.Context, userID uuid.UUID) (bool, error) {
	return c.allow(ctx, commandRateKey("presence-refresh", userID), presenceRefreshWindow, presenceRefreshLimit)
}

func (c *PresenceCoordinator) AllowReconciliation(ctx context.Context, userID uuid.UUID) (bool, error) {
	return c.allow(ctx, commandRateKey("reconcile", userID), reconciliationWindow, reconciliationLimit)
}

func (c *PresenceCoordinator) AllowRead(ctx context.Context, userID uuid.UUID) (bool, error) {
	return c.allow(ctx, commandRateKey("read", userID), readWindow, readLimit)
}

func (c *PresenceCoordinator) AllowCall(ctx context.Context, userID uuid.UUID) (bool, error) {
	return c.allow(ctx, commandRateKey("call", userID), callWindow, callLimit)
}

func (c *PresenceCoordinator) AllowSignal(ctx context.Context, userID uuid.UUID) (bool, error) {
	return c.allow(ctx, commandRateKey("signal", userID), signalWindow, signalLimit)
}

func (c *PresenceCoordinator) AllowConnection(ctx context.Context, lease application.SocketLease) (bool, error) {
	userID, connection := lease.UserID, lease.ConnectionID
	if lease.Lost == nil {
		return false, errors.New("missing socket lease signal")
	}
	allowed, err := c.client.Eval(ctx, connectionBudgetScript, []string{connectionBudgetKey(userID)}, int(connectionBudgetTTL.Seconds()), connectionBudgetLimit, connection).Int()
	if err == nil && allowed == 1 {
		c.mu.Lock()
		if c.budgetConnections == nil {
			c.budgetConnections = make(map[string]application.SocketLease)
		}
		c.budgetConnections[connection] = lease
		c.mu.Unlock()
	}
	return allowed == 1, err
}

func (c *PresenceCoordinator) ReleaseConnection(ctx context.Context, userID uuid.UUID, connection string) error {
	c.mu.Lock()
	delete(c.budgetConnections, connection)
	c.mu.Unlock()
	return c.client.ZRem(ctx, connectionBudgetKey(userID), connection).Err()
}

func (c *PresenceCoordinator) Connect(ctx context.Context, userID uuid.UUID, connection string) (bool, error) {
	// Connection leases are per socket, while the returned transition is the user's global state.
	member := c.member(connection)
	result, err := c.client.Eval(ctx, connectScript, []string{presenceSetKey(userID), presenceConnectionKey(userID, member)}, member, int(presenceTTL.Seconds())).Int()
	if err == nil {
		c.mu.Lock()
		c.connections[member] = userID
		c.mu.Unlock()
	}
	return result == 1, err
}

func (c *PresenceCoordinator) Disconnect(ctx context.Context, userID uuid.UUID, connection string) (bool, error) {
	member := c.member(connection)
	c.mu.Lock()
	delete(c.connections, member)
	c.mu.Unlock()
	result, err := c.client.Eval(ctx, disconnectScript, []string{presenceSetKey(userID), presenceConnectionKey(userID, member)}, member).Int()
	return result == 1, err
}

func (c *PresenceCoordinator) Online(ctx context.Context, userIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	// Online answers are user-scoped aggregates, not per-device connection status.
	online := make(map[uuid.UUID]bool, len(userIDs))
	for start := 0; start < len(userIDs); start += presenceLookupBatch {
		end := min(start+presenceLookupBatch, len(userIDs))
		pipe := c.client.Pipeline()
		commands := make([]*redis.Cmd, end-start)
		for index, userID := range userIDs[start:end] {
			commands[index] = pipe.Eval(ctx, countScript, []string{presenceSetKey(userID)}, "")
		}
		if _, err := pipe.Exec(ctx); err != nil {
			return nil, err
		}
		for index, userID := range userIDs[start:end] {
			count, err := commands[index].Int()
			if err != nil {
				return nil, err
			}
			online[userID] = count > 0
		}
	}
	return online, nil
}

func (c *PresenceCoordinator) Publish(ctx context.Context, userID uuid.UUID, online bool) error {
	payload, err := json.Marshal(Change{Source: c.instanceID, UserID: userID, Online: online})
	if err != nil {
		return err
	}
	return c.client.Publish(ctx, presenceChannel, payload).Err()
}

// PublishPresenceIfCurrent fences delayed transitions against the current
// global socket leases in the same Redis operation as publication.
func (c *PresenceCoordinator) PublishPresenceIfCurrent(ctx context.Context, userID uuid.UUID, online bool) (bool, error) {
	payload, err := json.Marshal(Change{Source: c.instanceID, UserID: userID, Online: online})
	if err != nil {
		return false, err
	}
	want := 0
	if online {
		want = 1
	}
	result, err := c.client.Eval(ctx, publishPresenceIfCurrentScript, []string{presenceSetKey(userID)}, want, presenceChannel, payload).Int()
	return result == 1, err
}

func (c *PresenceCoordinator) PublishConversation(ctx context.Context, conversationID uuid.UUID, userIDs []uuid.UUID) error {
	payload, err := json.Marshal(ConversationChange{Source: c.instanceID, ConversationID: conversationID, UserIDs: userIDs})
	if err != nil {
		return err
	}
	subscribers, err := c.client.Publish(ctx, conversationChannel, payload).Result()
	if err != nil {
		return err
	}
	if subscribers == 0 {
		return errors.New("conversation event has no subscribers")
	}
	return nil
}

func (c *PresenceCoordinator) PublishGroupProjection(ctx context.Context, conversationID uuid.UUID, revision int64, deleted bool, userIDs []uuid.UUID) error {
	payload, err := json.Marshal(ConversationChange{Source: c.instanceID, ConversationID: conversationID, MembershipRevision: revision, Deleted: deleted, UserIDs: userIDs})
	if err != nil {
		return err
	}
	subscribers, err := c.client.Publish(ctx, conversationChannel, payload).Result()
	if err != nil {
		return err
	}
	if subscribers == 0 {
		return errors.New("group projection event has no subscribers")
	}
	return nil
}

func (c *PresenceCoordinator) PublishTyping(ctx context.Context, conversationID, userID uuid.UUID, started bool) error {
	payload, err := json.Marshal(TypingChange{Source: c.instanceID, ConversationID: conversationID, UserID: userID, Started: started})
	if err != nil {
		return err
	}
	return c.client.Publish(ctx, typingChannel, payload).Err()
}

func (c *PresenceCoordinator) PublishMessage(ctx context.Context, message messaging.Message) error {
	payload, err := json.Marshal(MessageChange{Message: message, RecipientID: message.RecipientID, RecipientIDs: message.RecipientIDs})
	if err != nil {
		return err
	}
	return c.client.Publish(ctx, messageChannel, payload).Err()
}

func (c *PresenceCoordinator) PublishRead(ctx context.Context, readerID uuid.UUID, recipientIDs []uuid.UUID, conversationID uuid.UUID, sequence, visibleFromSequence int64) error {
	change := ReadChange{ConversationID: conversationID, ReaderID: readerID, RecipientIDs: recipientIDs, Sequence: sequence, VisibleFromSequence: visibleFromSequence}
	payload, err := json.Marshal(change)
	if err != nil {
		return err
	}
	return c.client.Publish(ctx, readChannel, payload).Err()
}

func (c *PresenceCoordinator) StartHeartbeat(ctx context.Context) {
	ticker := time.NewTicker(presenceTTL / 3)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			c.runHeartbeatTick(ctx, time.Now())
		}
	}
}

func (c *PresenceCoordinator) runHeartbeatTick(ctx context.Context, now time.Time) {
	c.mu.Lock()
	connections := maps.Clone(c.connections)
	budgetConnections := maps.Clone(c.budgetConnections)
	c.mu.Unlock()

	if len(budgetConnections) == 0 {
		return
	}
	// Each socket renews both leases atomically. During upgrade only the
	// budget exists; after registration missing presence is terminal.
	tickCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	pipe := c.client.Pipeline()
	results := make(map[string]*redis.Cmd, len(budgetConnections))
	for id, lease := range budgetConnections {
		member := c.member(lease.PresenceID())
		keys := []string{connectionBudgetKey(lease.UserID)}
		if connections[member] == lease.UserID {
			keys = append(keys, presenceSetKey(lease.UserID), presenceConnectionKey(lease.UserID, member))
		}
		results[id] = pipe.Eval(tickCtx, renewSocketScript, keys, id, member, int(connectionBudgetTTL.Seconds()), int(presenceTTL.Seconds()))
	}
	_, execErr := pipe.Exec(tickCtx)
	cancel()
	// Exec also returns the first Redis command error. Only a transport
	// failure makes the whole pipeline's renewal outcome uncertain.
	var commandErr redis.Error
	batchFailed := execErr != nil && !errors.As(execErr, &commandErr)
	roomCtx, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	rooms := c.client.Pipeline()
	for id, lease := range budgetConnections {
		renewed, err := results[id].Int()
		if batchFailed || err != nil || renewed != 1 {
			c.mu.Lock()
			if c.budgetConnections[id] == lease {
				delete(c.budgetConnections, id)
				close(lease.Lost)
			}
			c.mu.Unlock()
			continue
		}
		if connections[c.member(lease.PresenceID())] == lease.UserID {
			c.queueRoomRenewal(roomCtx, rooms, lease, now)
		}
	}
	// Room failure is retried next tick, never on the socket deadline.
	if _, err := rooms.Exec(roomCtx); err != nil && ctx.Err() == nil {
		slog.WarnContext(ctx, "room lease renewal unavailable")
	}
}

func (c *PresenceCoordinator) Consume(ctx context.Context, handler func(Change)) error {
	subscription := c.client.Subscribe(ctx, presenceChannel)
	defer subscription.Close()
	if _, err := subscription.Receive(ctx); err != nil {
		return err
	}
	for {
		message, err := subscription.ReceiveMessage(ctx)
		if err != nil {
			return err
		}
		var change Change
		if json.Unmarshal([]byte(message.Payload), &change) == nil && change.Source != c.instanceID {
			handler(change)
		}
	}
}

func (c *PresenceCoordinator) ConsumeConversations(ctx context.Context, handler func(ConversationChange)) error {
	subscription := c.client.Subscribe(ctx, conversationChannel)
	defer subscription.Close()
	if _, err := subscription.Receive(ctx); err != nil {
		return err
	}
	for {
		message, err := subscription.ReceiveMessage(ctx)
		if err != nil {
			return err
		}
		var change ConversationChange
		if json.Unmarshal([]byte(message.Payload), &change) == nil && change.Source != c.instanceID {
			handler(change)
		}
	}
}

func (c *PresenceCoordinator) ConsumeTyping(ctx context.Context, handler func(TypingChange)) error {
	subscription := c.client.Subscribe(ctx, typingChannel)
	defer subscription.Close()
	if _, err := subscription.Receive(ctx); err != nil {
		return err
	}
	for {
		message, err := subscription.ReceiveMessage(ctx)
		if err != nil {
			return err
		}
		var change TypingChange
		if json.Unmarshal([]byte(message.Payload), &change) == nil && change.Source != c.instanceID {
			handler(change)
		}
	}
}

func (c *PresenceCoordinator) ConsumeMessages(ctx context.Context, handler func(MessageChange)) error {
	subscription := c.client.Subscribe(ctx, messageChannel)
	defer subscription.Close()
	if _, err := subscription.Receive(ctx); err != nil {
		return err
	}
	for {
		message, err := subscription.ReceiveMessage(ctx)
		if err != nil {
			return err
		}
		var change MessageChange
		if json.Unmarshal([]byte(message.Payload), &change) == nil {
			change.Message.RecipientID = change.RecipientID
			change.Message.RecipientIDs = change.RecipientIDs
			handler(change)
		}
	}
}

func (c *PresenceCoordinator) ConsumeReads(ctx context.Context, handler func(ReadChange)) error {
	subscription := c.client.Subscribe(ctx, readChannel)
	defer subscription.Close()
	if _, err := subscription.Receive(ctx); err != nil {
		return err
	}
	for {
		message, err := subscription.ReceiveMessage(ctx)
		if err != nil {
			return err
		}
		var change ReadChange
		if json.Unmarshal([]byte(message.Payload), &change) == nil {
			handler(change)
		}
	}
}

func (c *PresenceCoordinator) member(connection string) string {
	return c.instanceID + ":" + connection
}
func websocketTicketKey(ticket string) string {
	hash := sha256.Sum256([]byte(ticket))
	return "zwei:websocket-ticket:" + hex.EncodeToString(hash[:])
}
func messageRateKey(userID uuid.UUID) string { return "zwei:rate:message:" + userID.String() }
func commandRateKey(command string, userID uuid.UUID) string {
	return "zwei:rate:" + command + ":" + userID.String()
}
func connectionBudgetKey(userID uuid.UUID) string {
	return "zwei:websocket:connections:" + userID.String()
}
func typingRateKey(userID, conversationID uuid.UUID) string {
	return "zwei:rate:typing:" + userID.String() + ":" + conversationID.String()
}
func (c *PresenceCoordinator) allow(ctx context.Context, key string, window time.Duration, limit int) (bool, error) {
	allowed, err := c.client.Eval(ctx, rateLimitScript, []string{key}, int(window.Seconds()), limit).Int()
	return allowed == 1, err
}
func presenceSetKey(userID uuid.UUID) string { return fmt.Sprintf("zwei:presence:%s", userID) }
func presenceConnectionKey(userID uuid.UUID, member string) string {
	return fmt.Sprintf("zwei:presence:%s:%s", userID, member)
}

const connectScript = `redis.call('SET', KEYS[2], '1', 'EX', ARGV[2]); redis.call('SADD', KEYS[1], ARGV[1]); local count = 0; for _, member in ipairs(redis.call('SMEMBERS', KEYS[1])) do if redis.call('EXISTS', string.sub(KEYS[1], 1, -1) .. ':' .. member) == 1 then count = count + 1 else redis.call('SREM', KEYS[1], member) end end; if count == 1 then return 1 end; return 0`
const renewSocketScript = `
local now = tonumber(redis.call('TIME')[1])
local expiry = tonumber(redis.call('ZSCORE', KEYS[1], ARGV[1]))
if not expiry or expiry <= now then return 0 end
if #KEYS == 3 then
  if redis.call('SISMEMBER', KEYS[2], ARGV[2]) ~= 1 or redis.call('EXPIRE', KEYS[3], ARGV[4]) ~= 1 then return 0 end
end
redis.call('ZADD', KEYS[1], 'XX', now + tonumber(ARGV[3]), ARGV[1])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3])*2)
return 1`
const disconnectScript = `redis.call('DEL', KEYS[2]); redis.call('SREM', KEYS[1], ARGV[1]); local count = 0; for _, member in ipairs(redis.call('SMEMBERS', KEYS[1])) do if redis.call('EXISTS', string.sub(KEYS[1], 1, -1) .. ':' .. member) == 1 then count = count + 1 else redis.call('SREM', KEYS[1], member) end end; if count == 0 then return 1 end; return 0`
const countScript = `local count = 0; for _, member in ipairs(redis.call('SMEMBERS', KEYS[1])) do if redis.call('EXISTS', KEYS[1] .. ':' .. member) == 1 then count = count + 1 else redis.call('SREM', KEYS[1], member) end end; return count`

const publishPresenceIfCurrentScript = `local count = 0; for _, member in ipairs(redis.call('SMEMBERS', KEYS[1])) do if redis.call('EXISTS', KEYS[1] .. ':' .. member) == 1 then count = count + 1 else redis.call('SREM', KEYS[1], member) end end; local online = 0; if count > 0 then online = 1 end; if online ~= tonumber(ARGV[1]) then return 0 end; redis.call('PUBLISH', ARGV[2], ARGV[3]); return 1`
const rateLimitScript = `local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end; if count <= tonumber(ARGV[2]) then return 1 end; return 0`
const connectionBudgetScript = `
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[1]), ARGV[3])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]) * 2)
return 1`
