package redis

import (
	"context"
	"encoding/json"
	"sort"
	"time"

	"github.com/google/uuid"
	redis "github.com/redis/go-redis/v9"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
)

const (
	callChannel   = "zwei:call"
	callRingTTL   = 30 * time.Second
	callActiveTTL = 2 * time.Hour
	callEndedTTL  = time.Minute
)

func (c *PresenceCoordinator) Start(ctx context.Context, call application.Call, admissionToken string) (application.Call, error) {
	if admissionToken == "" {
		return application.Call{}, application.ErrCallNotAllowed
	}
	now := time.Now().UTC()
	expiresAt := now.Add(callRingTTL)
	audience, err := encodeAudience(call.Audience)
	if err != nil {
		return application.Call{}, err
	}
	result, err := c.client.Eval(ctx, startCallScript, []string{callKey(call.ID), callUserKey(call.CallerID), callUserKey(call.RecipientID), callExpiryKey()}, call.ID.String(), call.ConversationID.String(), call.CallerID.String(), call.RecipientID.String(), call.CallerDeviceID, call.CallerConnectionID, expiresAt.Format(time.RFC3339Nano), expiresAt.UnixMilli(), now.Format(time.RFC3339Nano), admissionToken, call.SupportRef.String(), call.Video, audience).Slice()
	if err != nil {
		return application.Call{}, err
	}
	return decodeCallScriptResult(call.ID, result)
}

func (c *PresenceCoordinator) AcquireCallAdmission(ctx context.Context, userIDs []uuid.UUID) (string, error) {
	if len(userIDs) == 0 {
		return "", application.ErrCallNotAllowed
	}
	ids := append([]uuid.UUID(nil), userIDs...)
	sort.Slice(ids, func(i, j int) bool { return ids[i].String() < ids[j].String() })
	token := uuid.NewString()
	keys := make([]string, 0, len(ids))
	args := make([]any, 0, len(ids)+1)
	for _, userID := range ids {
		if userID == uuid.Nil {
			return "", application.ErrCallNotAllowed
		}
		keys = append(keys, "zwei:call:admission:"+userID.String())
		args = append(args, userID.String())
	}
	args = append(args, token)
	result, err := c.client.Eval(ctx, callAdmissionScript, keys, args...).Int()
	if err != nil {
		return "", err
	}
	if result != 1 {
		return "", application.ErrCallBusy
	}
	return token, nil
}

func (c *PresenceCoordinator) ReleaseCallAdmission(ctx context.Context, userIDs []uuid.UUID, token string) {
	if token == "" {
		return
	}
	keys := make([]string, 0, len(userIDs))
	for _, userID := range userIDs {
		keys = append(keys, "zwei:call:admission:"+userID.String())
	}
	_ = c.client.Eval(ctx, releaseCallAdmissionScript, keys, token).Err()
}

func (c *PresenceCoordinator) Accept(ctx context.Context, callID, userID uuid.UUID, deviceID, connectionID string) (application.Call, error) {
	return c.transitionCall(ctx, acceptCallScript, callID, userID, deviceID, connectionID)
}
func (c *PresenceCoordinator) Decline(ctx context.Context, callID, userID uuid.UUID, deviceID, connectionID string) (application.Call, error) {
	return c.transitionCall(ctx, declineCallScript, callID, userID, deviceID, connectionID)
}
func (c *PresenceCoordinator) Cancel(ctx context.Context, callID, userID uuid.UUID, deviceID, connectionID string) (application.Call, error) {
	return c.transitionCall(ctx, cancelCallScript, callID, userID, deviceID, connectionID)
}
func (c *PresenceCoordinator) End(ctx context.Context, callID, userID uuid.UUID, deviceID, connectionID string) (application.Call, error) {
	return c.transitionCall(ctx, endCallScript, callID, userID, deviceID, connectionID)
}

func (c *PresenceCoordinator) transitionCall(ctx context.Context, script string, callID, userID uuid.UUID, deviceID, connectionID string) (application.Call, error) {
	now := time.Now().UTC()
	activeUntil := now.Add(callActiveTTL)
	result, err := c.client.Eval(ctx, script, []string{callKey(callID), callUserKey(userID), callExpiryKey()}, userID.String(), deviceID, connectionID, activeUntil.Format(time.RFC3339Nano), activeUntil.UnixMilli(), int(callActiveTTL.Seconds()), int(callEndedTTL.Seconds()), now.Format(time.RFC3339Nano), now.UnixMilli()).Slice()
	if err != nil {
		return application.Call{}, err
	}
	return decodeCallScriptResult(callID, result)
}

func (c *PresenceCoordinator) EndByDevice(ctx context.Context, userID uuid.UUID, deviceID, connectionID string) ([]application.Call, error) {
	keys := []string{callDeviceKey(userID, deviceID), callUserKey(userID)}
	seen := make(map[uuid.UUID]struct{}, len(keys))
	ended := make([]application.Call, 0, len(keys))
	for _, key := range keys {
		callID, err := c.client.Get(ctx, key).Result()
		if err == redis.Nil {
			continue
		}
		if err != nil {
			return nil, err
		}
		id, err := uuid.Parse(callID)
		if err != nil {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		call, err := c.End(ctx, id, userID, deviceID, connectionID)
		if err == application.ErrCallNotFound || err == application.ErrCallNotAllowed {
			continue
		}
		if err != nil {
			return nil, err
		}
		ended = append(ended, call)
	}
	return ended, nil
}

func (c *PresenceCoordinator) Get(ctx context.Context, callID uuid.UUID) (application.Call, error) {
	return c.call(ctx, callID)
}

func (c *PresenceCoordinator) call(ctx context.Context, callID uuid.UUID) (application.Call, error) {
	values, err := c.client.HGetAll(ctx, callKey(callID)).Result()
	if err != nil {
		return application.Call{}, err
	}
	return decodeCall(callID, values)
}

func decodeCall(callID uuid.UUID, values map[string]string) (application.Call, error) {
	if len(values) == 0 {
		return application.Call{}, application.ErrCallNotFound
	}
	conversationID, err := uuid.Parse(values["conversation_id"])
	if err != nil {
		return application.Call{}, application.ErrCallNotFound
	}
	callerID, err := uuid.Parse(values["caller_id"])
	if err != nil {
		return application.Call{}, application.ErrCallNotFound
	}
	recipientID, err := uuid.Parse(values["recipient_id"])
	if err != nil {
		return application.Call{}, application.ErrCallNotFound
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, values["expires_at"])
	if err != nil {
		return application.Call{}, application.ErrCallNotFound
	}
	supportRef, _ := uuid.Parse(values["support_ref"])
	return application.Call{ID: callID, Video: values["video"] == "1", SupportRef: supportRef, ConversationID: conversationID, CallerID: callerID, RecipientID: recipientID, CallerDeviceID: values["caller_device_id"], AcceptedDeviceID: values["accepted_device_id"], CallerConnectionID: values["caller_connection_id"], AcceptedConnectionID: values["accepted_connection_id"], Status: values["status"], ExpiresAt: expiresAt}, nil
}

func decodeRedisHash(raw any) (map[string]string, bool) {
	fields, ok := raw.([]any)
	if !ok || len(fields)%2 != 0 {
		return nil, false
	}
	values := make(map[string]string, len(fields)/2)
	for i := 0; i < len(fields); i += 2 {
		key, keyOK := fields[i].(string)
		value, valueOK := fields[i+1].(string)
		if !keyOK || !valueOK {
			return nil, false
		}
		values[key] = value
	}
	return values, true
}

func decodeCallScriptResult(callID uuid.UUID, result []any) (application.Call, error) {
	if len(result) < 1 {
		return application.Call{}, application.ErrCallUnavailable
	}
	code, ok := result[0].(int64)
	if !ok {
		return application.Call{}, application.ErrCallUnavailable
	}
	if code != 1 {
		return application.Call{}, callResultError(int(code))
	}
	if len(result) != 2 {
		return application.Call{}, application.ErrCallUnavailable
	}
	values, ok := decodeRedisHash(result[1])
	if !ok {
		return application.Call{}, application.ErrCallUnavailable
	}
	return decodeCall(callID, values)
}

func (c *PresenceCoordinator) PublishCall(ctx context.Context, change application.CallChange) error {
	change.Source = c.instanceID
	payload, err := json.Marshal(change)
	if err != nil {
		return err
	}
	return c.client.Publish(ctx, callChannel, payload).Err()
}

func (c *PresenceCoordinator) ConsumeCalls(ctx context.Context, handler func(application.CallChange)) error {
	subscription := c.client.Subscribe(ctx, callChannel)
	defer subscription.Close()
	if _, err := subscription.Receive(ctx); err != nil {
		return err
	}
	for {
		message, err := subscription.ReceiveMessage(ctx)
		if err != nil {
			return err
		}
		var change application.CallChange
		if json.Unmarshal([]byte(message.Payload), &change) == nil && change.Source != c.instanceID {
			handler(change)
		}
	}
}

func (c *PresenceCoordinator) ExpireCalls(ctx context.Context) ([]application.Call, error) {
	now := time.Now().UnixMilli()
	entries, err := c.client.Eval(ctx, expireCallsScript, []string{callExpiryKey()}, now).Slice()
	if err != nil {
		return nil, err
	}
	calls := make([]application.Call, 0, len(entries))
	for _, entry := range entries {
		pair, ok := entry.([]any)
		if !ok || len(pair) != 2 {
			continue
		}
		rawID, ok := pair[0].(string)
		if !ok {
			continue
		}
		callID, err := uuid.Parse(rawID)
		if err != nil {
			continue
		}
		values, ok := decodeRedisHash(pair[1])
		if !ok {
			continue
		}
		call, err := decodeCall(callID, values)
		if err == nil {
			calls = append(calls, call)
		}
	}
	return calls, nil
}

func callResultError(result int) error {
	switch result {
	case 2:
		return application.ErrCallNotFound
	case 3:
		return application.ErrCallNotAllowed
	case 4:
		return application.ErrCallBusy
	case 5:
		return application.ErrCallTaken
	case 6:
		return application.ErrCallUnavailable
	default:
		return application.ErrCallUnavailable
	}
}

func callKey(callID uuid.UUID) string     { return "zwei:call:" + callID.String() }
func callUserKey(userID uuid.UUID) string { return "zwei:call:user:" + userID.String() }
func callDeviceKey(userID uuid.UUID, deviceID string) string {
	return "zwei:call:device:" + userID.String() + ":" + deviceID
}
func callExpiryKey() string { return "zwei:calls:expires" }

// All state transitions use Redis scripts so no replica can observe two winners for a user or acceptance,
// and return the post-mutation hash atomically to eliminate post-write TOCTOU reads.
const startCallScript = historyLua + `if ARGV[10] == '' or redis.call('GET', 'zwei:call:admission:' .. ARGV[3]) ~= ARGV[10] or redis.call('GET', 'zwei:call:admission:' .. ARGV[4]) ~= ARGV[10] then return {4} end; if redis.call('EXISTS', 'zwei:group-call:user:' .. ARGV[3]) == 1 or redis.call('EXISTS', 'zwei:group-call:user:' .. ARGV[4]) == 1 then return {4} end; local function memberMatchesDevice(member, deviceID) local suffix = ':' .. deviceID; local marker = ':' .. deviceID .. ':'; return string.sub(member, -string.len(suffix)) == suffix or string.find(member, marker, 1, true) ~= nil end; local function deviceOnline(userID, deviceID) if not deviceID then return false end; local presenceKey = 'zwei:presence:' .. userID; for _, member in ipairs(redis.call('SMEMBERS', presenceKey)) do if memberMatchesDevice(member, deviceID) then if redis.call('EXISTS', presenceKey .. ':' .. member) == 1 then return true end; redis.call('SREM', presenceKey, member) end end; return false end; local function connectionOnline(userID, connectionID) if not connectionID or connectionID == '' then return false end; local presenceKey = 'zwei:presence:' .. userID; local suffix = ':' .. connectionID; for _, member in ipairs(redis.call('SMEMBERS', presenceKey)) do if string.sub(member, -string.len(suffix)) == suffix then if redis.call('EXISTS', presenceKey .. ':' .. member) == 1 then return true end; redis.call('SREM', presenceKey, member) end end; return false end; local function removeIfMatches(key, id) if redis.call('GET', key) == id then redis.call('DEL', key) end end; local function recoverStaleCall(id) local key = 'zwei:call:' .. id; if redis.call('EXISTS', key) == 0 then removeIfMatches(KEYS[2], id); removeIfMatches(KEYS[3], id); return true end; local status = redis.call('HGET', key, 'status'); local stale = status ~= 'active' and status ~= 'ringing'; local caller = redis.call('HGET', key, 'caller_id'); local recipient = redis.call('HGET', key, 'recipient_id'); local callerDevice = redis.call('HGET', key, 'caller_device_id'); local acceptedDevice = redis.call('HGET', key, 'accepted_device_id'); local callerConnection = redis.call('HGET', key, 'caller_connection_id'); local acceptedConnection = redis.call('HGET', key, 'accepted_connection_id'); if status == 'active' and (not caller or not recipient or (callerConnection and callerConnection ~= '' and not connectionOnline(caller, callerConnection)) or (not callerConnection and not deviceOnline(caller, callerDevice)) or (acceptedConnection and acceptedConnection ~= '' and not connectionOnline(recipient, acceptedConnection)) or (not acceptedConnection and not deviceOnline(recipient, acceptedDevice))) then stale = true end; if status == 'ringing' and (not caller or not recipient or (callerConnection and callerConnection ~= '' and not connectionOnline(caller, callerConnection)) or (not callerConnection and not deviceOnline(caller, callerDevice))) then stale = true end; if not stale then return false end; if status == 'active' or status == 'ringing' then finishHistory('zwei:history:direct:' .. id, 'cancelled') end; redis.call('HSET', key, 'status', 'ended'); redis.call('EXPIRE', key, 60); removeIfMatches('zwei:call:user:' .. (caller or ''), id); removeIfMatches('zwei:call:user:' .. (recipient or ''), id); if caller and callerDevice then removeIfMatches('zwei:call:device:' .. caller .. ':' .. callerDevice, id) end; if recipient and acceptedDevice then removeIfMatches('zwei:call:device:' .. recipient .. ':' .. acceptedDevice, id) end; redis.call('ZREM', KEYS[4], id); return true end; if redis.call('EXISTS', KEYS[2]) == 1 then local existing = redis.call('GET', KEYS[2]); if existing then recoverStaleCall(existing) end end; if redis.call('EXISTS', KEYS[3]) == 1 then local existing = redis.call('GET', KEYS[3]); if existing then recoverStaleCall(existing) end end; if redis.call('EXISTS', KEYS[2]) == 1 or redis.call('EXISTS', KEYS[3]) == 1 then return {4} end; redis.call('HSET', KEYS[1], 'conversation_id', ARGV[2], 'caller_id', ARGV[3], 'recipient_id', ARGV[4], 'caller_device_id', ARGV[5], 'caller_connection_id', ARGV[6], 'support_ref', ARGV[11], 'video', ARGV[12], 'status', 'ringing', 'expires_at', ARGV[7], 'expires_at_unix_ms', ARGV[8]); redis.call('EXPIRE', KEYS[1], 60); redis.call('SET', KEYS[2], ARGV[1], 'EX', 30); redis.call('SET', KEYS[3], ARGV[1], 'EX', 30); redis.call('SET', 'zwei:call:device:' .. ARGV[3] .. ':' .. ARGV[5], ARGV[1], 'EX', 30); redis.call('ZADD', KEYS[4], ARGV[8], ARGV[1]); beginHistory('zwei:history:direct:' .. ARGV[1],ARGV[13],ARGV[1],ARGV[2],ARGV[3],false,ARGV[8]); return {1, redis.call('HGETALL', KEYS[1])}`
const acceptCallScript = historyLua + `if redis.call('EXISTS', KEYS[1]) == 0 then return {2} end; local expMs = tonumber(redis.call('HGET', KEYS[1], 'expires_at_unix_ms')); local expired = (expMs and expMs <= tonumber(ARGV[9])) or (not expMs and redis.call('HGET', KEYS[1], 'expires_at') <= ARGV[8]); if redis.call('HGET', KEYS[1], 'status') ~= 'ringing' or expired then return {5} end; if redis.call('HGET', KEYS[1], 'recipient_id') ~= ARGV[1] then return {3} end; local id = string.sub(KEYS[1], 11); local caller = redis.call('HGET', KEYS[1], 'caller_id'); local callerDevice = redis.call('HGET', KEYS[1], 'caller_device_id'); redis.call('HSET', KEYS[1], 'accepted_device_id', ARGV[2], 'accepted_connection_id', ARGV[3], 'status', 'active', 'expires_at', ARGV[4], 'expires_at_unix_ms', ARGV[5]); redis.call('EXPIRE', KEYS[1], ARGV[6]); redis.call('SET', 'zwei:call:user:' .. caller, id, 'EX', ARGV[6]); redis.call('SET', KEYS[2], id, 'EX', ARGV[6]); redis.call('SET', 'zwei:call:device:' .. caller .. ':' .. callerDevice, id, 'EX', ARGV[6]); redis.call('SET', 'zwei:call:device:' .. ARGV[1] .. ':' .. ARGV[2], id, 'EX', ARGV[6]); redis.call('ZADD', KEYS[3], ARGV[5], id); updateHistory('zwei:history:direct:' .. id,'accept',ARGV[1],ARGV[5]); return {1, redis.call('HGETALL', KEYS[1])}`
const declineCallScript = historyLua + `if redis.call('EXISTS', KEYS[1]) == 0 then return {2} end; if redis.call('HGET', KEYS[1], 'status') ~= 'ringing' then return {5} end; if redis.call('HGET', KEYS[1], 'recipient_id') ~= ARGV[1] then return {3} end; local caller = redis.call('HGET', KEYS[1], 'caller_id'); local callerDevice = redis.call('HGET', KEYS[1], 'caller_device_id'); local id = string.sub(KEYS[1], 11); finishHistory('zwei:history:direct:' .. id,'declined'); redis.call('HSET', KEYS[1], 'status', 'ended'); redis.call('EXPIRE', KEYS[1], ARGV[7]); if redis.call('GET', 'zwei:call:user:' .. caller) == id then redis.call('DEL', 'zwei:call:user:' .. caller) end; if redis.call('GET', KEYS[2]) == id then redis.call('DEL', KEYS[2]) end; if redis.call('GET', 'zwei:call:device:' .. caller .. ':' .. callerDevice) == id then redis.call('DEL', 'zwei:call:device:' .. caller .. ':' .. callerDevice) end; redis.call('ZREM', KEYS[3], id); return {1, redis.call('HGETALL', KEYS[1])}`
const cancelCallScript = historyLua + `if redis.call('EXISTS', KEYS[1]) == 0 then return {2} end; if redis.call('HGET', KEYS[1], 'status') ~= 'ringing' then return {5} end; if redis.call('HGET', KEYS[1], 'caller_id') ~= ARGV[1] or redis.call('HGET', KEYS[1], 'caller_device_id') ~= ARGV[2] then return {3} end; local storedConnection = redis.call('HGET', KEYS[1], 'caller_connection_id'); if storedConnection and storedConnection ~= '' and storedConnection ~= ARGV[3] then return {3} end; local recipient = redis.call('HGET', KEYS[1], 'recipient_id'); local id = string.sub(KEYS[1], 11); finishHistory('zwei:history:direct:' .. id,'cancelled'); redis.call('HSET', KEYS[1], 'status', 'ended'); redis.call('EXPIRE', KEYS[1], ARGV[7]); if redis.call('GET', KEYS[2]) == id then redis.call('DEL', KEYS[2]) end; if redis.call('GET', 'zwei:call:user:' .. recipient) == id then redis.call('DEL', 'zwei:call:user:' .. recipient) end; if redis.call('GET', 'zwei:call:device:' .. ARGV[1] .. ':' .. ARGV[2]) == id then redis.call('DEL', 'zwei:call:device:' .. ARGV[1] .. ':' .. ARGV[2]) end; redis.call('ZREM', KEYS[3], id); return {1, redis.call('HGETALL', KEYS[1])}`
const endCallScript = historyLua + `if redis.call('EXISTS', KEYS[1]) == 0 then return {2} end; local caller = redis.call('HGET', KEYS[1], 'caller_id'); local recipient = redis.call('HGET', KEYS[1], 'recipient_id'); local callerDevice = redis.call('HGET', KEYS[1], 'caller_device_id'); local acceptedDevice = redis.call('HGET', KEYS[1], 'accepted_device_id'); local callerConnection = redis.call('HGET', KEYS[1], 'caller_connection_id'); local acceptedConnection = redis.call('HGET', KEYS[1], 'accepted_connection_id'); local status = redis.call('HGET', KEYS[1], 'status'); local function userOnline(userID) local presenceKey = 'zwei:presence:' .. userID; for _, member in ipairs(redis.call('SMEMBERS', presenceKey)) do if redis.call('EXISTS', presenceKey .. ':' .. member) == 1 then return true end; redis.call('SREM', presenceKey, member) end; return false end; local callerMatches = ARGV[1] == caller and ARGV[2] == callerDevice and (not callerConnection or callerConnection == '' or callerConnection == ARGV[3]); local recipientMatches = ARGV[1] == recipient and ARGV[2] == acceptedDevice and (not acceptedConnection or acceptedConnection == '' or acceptedConnection == ARGV[3]); local recipientRinging = status == 'ringing' and ARGV[1] == recipient and (not acceptedDevice or acceptedDevice == '') and not userOnline(recipient); if not callerMatches and not recipientMatches and not recipientRinging then return {3} end; if redis.call('HGET', KEYS[1], 'status') == 'ended' then return {2} end; local id = string.sub(KEYS[1], 11); finishHistory('zwei:history:direct:' .. id,recipientRinging and 'unanswered' or 'cancelled'); redis.call('HSET', KEYS[1], 'status', 'ended'); redis.call('EXPIRE', KEYS[1], ARGV[7]); if redis.call('GET', 'zwei:call:user:' .. caller) == id then redis.call('DEL', 'zwei:call:user:' .. caller) end; if redis.call('GET', 'zwei:call:user:' .. recipient) == id then redis.call('DEL', 'zwei:call:user:' .. recipient) end; if redis.call('GET', 'zwei:call:device:' .. caller .. ':' .. callerDevice) == id then redis.call('DEL', 'zwei:call:device:' .. caller .. ':' .. callerDevice) end; if acceptedDevice and redis.call('GET', 'zwei:call:device:' .. recipient .. ':' .. acceptedDevice) == id then redis.call('DEL', 'zwei:call:device:' .. recipient .. ':' .. acceptedDevice) end; redis.call('ZREM', KEYS[3], id); return {1, redis.call('HGETALL', KEYS[1])}`
const expireCallsScript = historyLua + `local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1]); local expired = {}; for _, id in ipairs(ids) do local key = 'zwei:call:' .. id; finishHistory('zwei:history:direct:' .. id,'unanswered'); if redis.call('EXISTS', key) == 1 then local caller = redis.call('HGET', key, 'caller_id'); local recipient = redis.call('HGET', key, 'recipient_id'); local callerDevice = redis.call('HGET', key, 'caller_device_id'); local acceptedDevice = redis.call('HGET', key, 'accepted_device_id'); redis.call('HSET', key, 'status', 'ended'); redis.call('EXPIRE', key, 60); if redis.call('GET', 'zwei:call:user:' .. caller) == id then redis.call('DEL', 'zwei:call:user:' .. caller) end; if redis.call('GET', 'zwei:call:user:' .. recipient) == id then redis.call('DEL', 'zwei:call:user:' .. recipient) end; if redis.call('GET', 'zwei:call:device:' .. caller .. ':' .. callerDevice) == id then redis.call('DEL', 'zwei:call:device:' .. caller .. ':' .. callerDevice) end; if acceptedDevice and redis.call('GET', 'zwei:call:device:' .. recipient .. ':' .. acceptedDevice) == id then redis.call('DEL', 'zwei:call:device:' .. recipient .. ':' .. acceptedDevice) end; table.insert(expired, {id, redis.call('HGETALL', key)}); end; redis.call('ZREM', KEYS[1], id); end; return expired`
const callAdmissionScript = `for index, userID in ipairs(ARGV) do if index < #ARGV and redis.call('EXISTS', KEYS[index]) == 1 then return 4 end end; for index, key in ipairs(KEYS) do redis.call('SET', key, ARGV[#ARGV], 'NX', 'EX', 2) end; for _, key in ipairs(KEYS) do if redis.call('GET', key) ~= ARGV[#ARGV] then for _, cleanup in ipairs(KEYS) do if redis.call('GET', cleanup) == ARGV[#ARGV] then redis.call('DEL', cleanup) end end; return 4 end end; return 1`
const releaseCallAdmissionScript = `for _, key in ipairs(KEYS) do if redis.call('GET', key) == ARGV[1] then redis.call('DEL', key) end end; return 1`

var _ application.CallCoordinator = (*PresenceCoordinator)(nil)
var _ application.CallConsumer = (*PresenceCoordinator)(nil)
var _ application.CallExpiryCoordinator = (*PresenceCoordinator)(nil)
var _ application.CallAdmissionCoordinator = (*PresenceCoordinator)(nil)
