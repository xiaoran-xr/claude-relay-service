const { randomUUID } = require('crypto')
const { setTimeout: sleep } = require('timers/promises')
const redis = require('../models/redis')
const logger = require('./logger')
const {
  getOAuthConcurrencyKey,
  LEASE_SECONDS,
  trackAccountSlot
} = require('./openaiAccountConcurrency')

const WAIT_LEASE_MS = 15000
const DEFAULT_TIMEOUT_MS = 300000

// The two sorted sets store FIFO order and liveness separately. Admission and
// registration are one operation so a newly arriving request cannot jump the line.
const TRY_SLOT = `
  local active, queue, expires, account = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
  local id, now = ARGV[1], tonumber(ARGV[2])
  local lease = tonumber(ARGV[3])
  local stale = redis.call('ZRANGEBYSCORE', expires, '-inf', now)
  for _, member in ipairs(stale) do redis.call('ZREM', queue, member) end
  redis.call('ZREMRANGEBYSCORE', expires, '-inf', now)
  redis.call('ZREMRANGEBYSCORE', active, '-inf', now)

  local fields = redis.call('HMGET', account, 'id', 'maxConcurrentTasks')
  if not fields[1] then return -1 end
  local limit = tonumber(fields[2] or '0')
  if redis.call('ZSCORE', active, id) then return 0 end
  local first = redis.call('ZRANGE', queue, 0, 0)[1]
  if (not first or first == id) and (limit == 0 or redis.call('ZCARD', active) < limit) then
    redis.call('ZREM', queue, id)
    redis.call('ZREM', expires, id)
    redis.call('ZADD', active, now + lease, id)
    redis.call('PEXPIRE', active, lease + 60000)
    return 0
  end

  if not redis.call('ZSCORE', queue, id) then
    local tail = redis.call('ZREVRANGE', queue, 0, 0, 'WITHSCORES')
    redis.call('ZADD', queue, tonumber(tail[2] or '0') + 1, id)
  end
  redis.call('ZADD', expires, ARGV[4], id)
  redis.call('PEXPIRE', queue, ARGV[5])
  redis.call('PEXPIRE', expires, ARGV[5])
  return redis.call('ZRANK', queue, id) + 1
`

function getQueueKey(accountId) {
  return `openai_oauth_queue:${accountId}`
}

function getOAuthQueueLength(accountId) {
  return redis.getClientSafe().zcount(`${getQueueKey(accountId)}:expires`, `(${Date.now()}`, '+inf')
}

async function waitForOAuthAccountSlot(accountId, res) {
  const configured = Number(process.env.OPENAI_OAUTH_QUEUE_TIMEOUT_MS)
  const timeout =
    Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_TIMEOUT_MS
  const deadline = Date.now() + timeout
  const key = getOAuthConcurrencyKey(accountId)
  const active = `concurrency:${key}`
  const queue = getQueueKey(accountId)
  const expires = `${queue}:expires`
  const id = randomUUID()
  const controller = new AbortController()
  const closed = () => res.destroyed || res.writableEnded || controller.signal.aborted
  if (closed()) {
    return { status: 'closed' }
  }

  const client = redis.getClientSafe()
  const onClose = () => controller.abort()
  res.once('close', onClose)
  res.once('finish', onClose)
  let acquired = false
  let waited = false
  try {
    while (!closed() && Date.now() < deadline) {
      const now = Date.now()
      const position = await client.eval(
        TRY_SLOT,
        4,
        active,
        queue,
        expires,
        `openai:account:${accountId}`,
        id,
        now,
        LEASE_SECONDS * 1000,
        Math.min(now + WAIT_LEASE_MS, deadline),
        WAIT_LEASE_MS
      )
      if (closed() || Date.now() >= deadline) {
        break
      }
      if (position === -1) {
        return { status: 'missing' }
      }
      if (position === 0) {
        trackAccountSlot(key, id, res, controller)
        acquired = true
        return { status: 'acquired', signal: controller.signal, waited }
      }
      waited = true
      await sleep(Math.min(100 * position, 1000, deadline - Date.now()), undefined, {
        signal: controller.signal
      })
    }
    return { status: closed() ? 'closed' : 'timeout' }
  } catch (error) {
    if (closed()) {
      return { status: 'closed' }
    }
    throw error
  } finally {
    res.removeListener('close', onClose)
    res.removeListener('finish', onClose)
    if (!acquired) {
      // Also undo a possible grant whose Redis reply was lost or arrived after cancellation.
      await client
        .multi()
        .zrem(queue, id)
        .zrem(expires, id)
        .zrem(active, id)
        .exec()
        .catch((error) => logger.error('Failed to clean up an OpenAI OAuth queue entry:', error))
    }
  }
}

module.exports = { getOAuthQueueLength, waitForOAuthAccountSlot }
