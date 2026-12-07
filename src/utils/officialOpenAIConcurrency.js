const crypto = require('crypto')
const redis = require('../models/redis')
const logger = require('./logger')

const LEASE_SECONDS = 300
const RENEW_INTERVAL_MS = 30000

function isOfficialOpenAIBaseApi(baseApi) {
  try {
    const url = new URL(baseApi)
    return (
      url.origin === 'https://api.openai.com' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      ['/', '/v1', '/v1/'].includes(url.pathname)
    )
  } catch {
    return false
  }
}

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

function getConcurrencyKey(accountId) {
  return `official_openai_account:${accountId}`
}

function getOfficialAccountLimit(account) {
  return isOfficialOpenAIBaseApi(account.baseApi)
    ? parseMaxConcurrentTasks(account.maxConcurrentTasks || 0)
    : 0
}

async function getOfficialAccountConcurrency(account) {
  if (!isOfficialOpenAIBaseApi(account.baseApi)) {
    return null
  }
  return redis.getConcurrency(getConcurrencyKey(account.id))
}

async function acquireOfficialAccountSlot(account, res, controller) {
  if (!isOfficialOpenAIBaseApi(account.baseApi)) {
    return true
  }

  const limit = getOfficialAccountLimit(account)
  if (res.destroyed || res.writableEnded || controller.signal.aborted) {
    return false
  }

  const key = getConcurrencyKey(account.id)
  const requestId = crypto.randomUUID()
  const count = await redis.incrConcurrency(key, requestId, LEASE_SECONDS)
  if (
    (limit > 0 && count > limit) ||
    res.destroyed ||
    res.writableEnded ||
    controller.signal.aborted
  ) {
    await redis.decrConcurrency(key, requestId)
    return false
  }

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
      logger.error('Failed to release official OpenAI account concurrency slot:', error)
    })
  }

  const renewTimer = setInterval(async () => {
    if (released) {
      return
    }
    const renewed = await redis.refreshConcurrencyLease(key, requestId, LEASE_SECONDS)
    if (!renewed && !released) {
      release()
      if (!res.destroyed) {
        res.destroy()
      }
    }
  }, RENEW_INTERVAL_MS)
  renewTimer.unref()
  res.once('finish', release)
  res.once('close', release)
  return true
}

module.exports = {
  acquireOfficialAccountSlot,
  getOfficialAccountConcurrency,
  isOfficialOpenAIBaseApi,
  parseMaxConcurrentTasks
}
