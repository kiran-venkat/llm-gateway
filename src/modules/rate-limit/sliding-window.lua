-- Atomic sliding-window rate-limit check + increment.
--
-- KEYS[1]  = sorted set key (e.g. ratelimit:{tenantId}:{provider}:rpm)
-- ARGV[1]  = now in Unix milliseconds (string)
-- ARGV[2]  = window size in milliseconds (e.g. 60000 for RPM)
-- ARGV[3]  = max requests allowed within the window (limit)
-- ARGV[4]  = unique member for this request (now + random suffix)
-- ARGV[5]  = optional cost: slots this request takes (integer >= 1, default 1).
--            All or nothing: either every slot is added or none is. Callers
--            that pass only ARGV[1..4] get exactly the original behaviour.
--
-- Returns:
--   {1, remaining}  when the request is allowed (remaining = slots left after this one)
--   {0, 0}          when the request is rejected (not enough slots left)

local now    = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit  = tonumber(ARGV[3])
local member = ARGV[4]
local cost   = math.floor(tonumber(ARGV[5]) or 1)
if cost < 1 then cost = 1 end

-- Remove entries that have fallen outside the sliding window.
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - window)

-- Count requests currently inside the window.
local count = redis.call('ZCARD', KEYS[1])

if count + cost <= limit then
  -- Register this request at the current timestamp (one member per slot;
  -- cost 1 adds exactly `member`, as before).
  redis.call('ZADD', KEYS[1], now, member)
  for i = 2, cost do
    redis.call('ZADD', KEYS[1], now, member .. ':' .. i)
  end
  -- Keep the key alive for at least one full window so ZREMRANGEBYSCORE
  -- can clean it up; +1 guards against sub-second rounding.
  redis.call('EXPIRE', KEYS[1], math.ceil(window / 1000) + 1)
  return {1, limit - count - cost}
else
  return {0, 0}
end
