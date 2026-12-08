const { randomUUID } = require('crypto')
const redis = require('../models/redis')
const logger = require('./logger')

const LEASE_SECONDS = 300
const RENEW_INTERVAL_MS = 30000

function parseMaxConcurrentTasks(value = 0) {
  if (
    (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < 0
  ) {
    throw new Error('Maximum concurrent requests must be a non-negative integer')
  }
  return Number(value)
}

function getOAuthConcurrencyKey(accountId) {
  return `openai_oauth_account:${accountId}`
}

async function acquireAccountSlot(key, maxConcurrentTasks, res, controller) {
  const limit = parseMaxConcurrentTasks(maxConcurrentTasks)
  const isClosed = () => res.destroyed || res.writableEnded || controller.signal.aborted
  if (isClosed()) {
    return false
  }

  const requestId = randomUUID()
  const count = await redis.incrConcurrency(key, requestId, LEASE_SECONDS, limit)
  if (count === 0) {
    return false
  }
  if (isClosed()) {
    await redis.decrConcurrency(key, requestId)
    return false
  }

  trackAccountSlot(key, requestId, res, controller)
  return true
}

function trackAccountSlot(key, requestId, res, controller) {
  let released = false
  const release = () => {
    if (released) {
      return
    }
    released = true
    clearInterval(renewTimer)
    res.removeListener('finish', release)
    res.removeListener('close', release)
    controller.abort()
    redis.decrConcurrency(key, requestId).catch((error) => {
      logger.error('Failed to release OpenAI account concurrency slot:', error)
    })
  }

  const renewTimer = setInterval(async () => {
    const renewed = await redis.refreshConcurrencyLease(key, requestId, LEASE_SECONDS)
    if (!renewed && !released) {
      release()
      res.destroy()
    }
  }, RENEW_INTERVAL_MS)
  renewTimer.unref()
  res.once('finish', release)
  res.once('close', release)
}

module.exports = {
  acquireAccountSlot,
  getOAuthConcurrencyKey,
  parseMaxConcurrentTasks,
  LEASE_SECONDS,
  trackAccountSlot
}
