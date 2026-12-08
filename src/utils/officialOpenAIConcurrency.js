const redis = require('../models/redis')
const { acquireAccountSlot, parseMaxConcurrentTasks } = require('./openaiAccountConcurrency')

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

function getConcurrencyKey(accountId) {
  return `official_openai_account:${accountId}`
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

  return acquireAccountSlot(
    getConcurrencyKey(account.id),
    account.maxConcurrentTasks,
    res,
    controller
  )
}

module.exports = {
  acquireOfficialAccountSlot,
  getOfficialAccountConcurrency,
  isOfficialOpenAIBaseApi,
  parseMaxConcurrentTasks
}
