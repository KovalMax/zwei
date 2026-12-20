package redis

import (
	"encoding/json"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
)

func encodeAudience(a *application.InvitationAudience) (string, error) {
	if a == nil {
		return "", nil
	}
	data, err := json.Marshal(a)
	return string(data), err
}

// Each mutation executes with the reservation in one Lua invocation. Direct
// hashes can expire before the sweeper runs, so keep their minimal facts until
// the expiry index is consumed. Group rooms already persist until retirement.
const historyLua = `
local function nowMS()
  local t = redis.call('TIME')
  return tonumber(t[1])*1000 + math.floor(tonumber(t[2])/1000)
end
local function beginHistory(key, audience, id, conversation, starter, group, deadline)
  if not audience or audience == '' then return end
  local h = cjson.decode(audience)
  h.ID, h.Conversation, h.Starter = id, conversation, starter
  h.Started, h.Deadline = nowMS(), tonumber(deadline)
  h.Active, h.Duration = {}, {}
  if group then h.Active[starter] = h.Started end
  redis.call('HSET', key, 'history', cjson.encode(h))
end
local function closeInterval(h, user, at)
  if h.Active[user] then
    h.Duration[user] = (h.Duration[user] or 0) + math.max(0,at-h.Active[user])
    h.Active[user] = nil
  end
end
local function updateHistory(key, action, user, deadline)
  local data = redis.call('HGET',key,'history')
  if not data then return end
  local h, at = cjson.decode(data), nowMS()
  if action == 'accept' then
    h.Active[h.Starter], h.Deadline = at, tonumber(deadline)
  end
  if action == 'leave' then closeInterval(h,user,at)
  else
    h.Active[user] = at
    if user ~= h.Starter then h.Answered = true end
  end
  redis.call('HSET',key,'history',cjson.encode(h))
end
local function finishHistory(key, outcome, deadline)
  local data = redis.call('HGET',key,'history')
  if not data then return end
  local h = cjson.decode(data)
  h.Ended = math.max(h.Started,math.min(nowMS(),tonumber(deadline) or h.Deadline))
  for user,_ in pairs(h.Active) do closeInterval(h,user,h.Ended) end
  h.Active, h.Deadline = nil,nil
  h.Outcome = h.Answered and 'answered' or outcome
  redis.call('XADD','zwei:history:v1','*','facts',cjson.encode(h))
  redis.call('HDEL',key,'history')
end
`
