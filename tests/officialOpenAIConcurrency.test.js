jest.mock('../src/models/redis', () => ({
  incrConcurrency: jest.fn(),
  decrConcurrency: jest.fn(),
  refreshConcurrencyLease: jest.fn(),
  getConcurrency: jest.fn()
}))

jest.mock('../src/utils/logger', () => ({ error: jest.fn() }))

const { EventEmitter } = require('events')
const redis = require('../src/models/redis')
const {
  acquireOfficialAccountSlot,
  getOfficialAccountConcurrency,
  isOfficialOpenAIBaseApi,
  parseMaxConcurrentTasks
} = require('../src/utils/officialOpenAIConcurrency')

const officialAccount = (id = 'account-1', limit = 1) => ({
  id,
  baseApi: 'https://api.openai.com/v1',
  maxConcurrentTasks: limit
})

function request() {
  const res = new EventEmitter()
  res.destroyed = false
  res.writableEnded = false
  res.destroy = jest.fn(() => {
    res.destroyed = true
    res.emit('close')
  })
  return { res, controller: new AbortController() }
}

describe('official OpenAI account concurrency', () => {
  let slots

  beforeEach(() => {
    jest.clearAllMocks()
    slots = new Map()
    redis.incrConcurrency.mockImplementation(async (key, requestId, leaseSeconds, limit) => {
      const requests = slots.get(key) || new Set()
      if (limit > 0 && requests.size >= limit) {
        return 0
      }
      requests.add(requestId)
      slots.set(key, requests)
      return requests.size
    })
    redis.decrConcurrency.mockImplementation(async (key, requestId) => {
      const requests = slots.get(key)
      requests?.delete(requestId)
      return requests?.size || 0
    })
    redis.refreshConcurrencyLease.mockResolvedValue(1)
    redis.getConcurrency.mockImplementation(async (key) => slots.get(key)?.size || 0)
  })

  test('only recognizes official HTTPS API URLs', () => {
    expect(isOfficialOpenAIBaseApi('https://api.openai.com')).toBe(true)
    expect(isOfficialOpenAIBaseApi('https://api.openai.com/v1/')).toBe(true)
    expect(isOfficialOpenAIBaseApi('http://api.openai.com/v1')).toBe(false)
    expect(isOfficialOpenAIBaseApi('https://api.openai.com.example.org/v1')).toBe(false)
    expect(isOfficialOpenAIBaseApi('https://api.openai.com:8443/v1')).toBe(false)
    expect(parseMaxConcurrentTasks()).toBe(0)
    expect(parseMaxConcurrentTasks('2')).toBe(2)
    for (const invalid of [-1, 1.5, true, null, '', '1.5']) {
      expect(() => parseMaxConcurrentTasks(invalid)).toThrow()
    }
  })

  test('shares a cap across simultaneous requests and releases once', async () => {
    const account = officialAccount()
    const first = request()
    const second = request()
    const results = await Promise.all([
      acquireOfficialAccountSlot(account, first.res, first.controller),
      acquireOfficialAccountSlot(account, second.res, second.controller)
    ])
    expect(results).toEqual([true, false])
    expect(await getOfficialAccountConcurrency(account)).toBe(1)
    first.res.emit('finish')
    first.res.emit('close')
    expect(first.controller.signal.aborted).toBe(true)
    expect(await getOfficialAccountConcurrency(account)).toBe(0)
    expect(redis.decrConcurrency).toHaveBeenCalledTimes(1)

    expect(await acquireOfficialAccountSlot(account, second.res, second.controller)).toBe(true)
    second.res.emit('close')
    expect(await getOfficialAccountConcurrency(account)).toBe(0)
  })

  test('counts unlimited requests and isolates separate account records', async () => {
    const unlimited = officialAccount('unlimited', 0)
    const limited = officialAccount('limited')
    const first = request()
    const second = request()
    const third = request()
    expect(await acquireOfficialAccountSlot(unlimited, first.res, first.controller)).toBe(true)
    expect(await acquireOfficialAccountSlot(unlimited, second.res, second.controller)).toBe(true)
    expect(await acquireOfficialAccountSlot(limited, third.res, third.controller)).toBe(true)
    expect(await getOfficialAccountConcurrency(unlimited)).toBe(2)
    expect(await getOfficialAccountConcurrency(limited)).toBe(1)
    first.res.emit('close')
    second.res.emit('finish')
    third.res.emit('finish')
  })

  test('does not apply account concurrency to third-party endpoints', async () => {
    const account = { ...officialAccount(), baseApi: 'https://example.org/v1' }
    const { res, controller } = request()
    expect(await acquireOfficialAccountSlot(account, res, controller)).toBe(true)
    expect(await getOfficialAccountConcurrency(account)).toBeNull()
    expect(redis.incrConcurrency).not.toHaveBeenCalled()
  })

  test('rejects when the client disconnects during acquisition', async () => {
    const account = officialAccount()
    const { res, controller } = request()
    redis.incrConcurrency.mockImplementationOnce(async () => {
      res.destroyed = true
      return 1
    })
    expect(await acquireOfficialAccountSlot(account, res, controller)).toBe(false)
    expect(redis.decrConcurrency).toHaveBeenCalledTimes(1)
  })

  test('aborts an in-flight request when its reservation cannot be renewed', async () => {
    jest.useFakeTimers()
    try {
      const account = officialAccount()
      const { res, controller } = request()
      redis.refreshConcurrencyLease.mockResolvedValue(0)
      expect(await acquireOfficialAccountSlot(account, res, controller)).toBe(true)
      await jest.advanceTimersByTimeAsync(30000)
      expect(controller.signal.aborted).toBe(true)
      expect(res.destroy).toHaveBeenCalledTimes(1)
      expect(await getOfficialAccountConcurrency(account)).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })
})
