const mockRouter = {
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  patch: jest.fn(),
  delete: jest.fn()
}

jest.mock(
  'express',
  () => ({
    Router: () => mockRouter
  }),
  { virtual: true }
)

jest.mock('../src/middleware/auth', () => ({
  authenticateAdmin: jest.fn((_req, _res, next) => next())
}))

jest.mock('../src/services/apiKeyService', () => ({
  updateApiKey: jest.fn()
}))

jest.mock('../src/models/redis', () => ({ getApiKey: jest.fn() }))

jest.mock('../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  success: jest.fn()
}))

jest.mock('../src/utils/costCalculator', () => ({
  calculateCost: jest.fn(),
  formatCost: jest.fn()
}))

jest.mock(
  '../config/config',
  () => ({
    system: {
      timezoneOffset: 8
    }
  }),
  { virtual: true }
)

jest.mock('../src/services/requestBodyRuleService', () => ({
  validateAndNormalizeRules: jest.fn()
}))

const apiKeyService = require('../src/services/apiKeyService')
const redis = require('../src/models/redis')
const requestBodyRuleService = require('../src/services/requestBodyRuleService')
require('../src/routes/admin/apiKeys')

function createResponse() {
  const res = {
    statusCode: 200,
    body: null,
    json: jest.fn((payload) => {
      res.body = payload
      return res
    }),
    status: jest.fn((code) => {
      res.statusCode = code
      return res
    })
  }

  return res
}

function findPutHandler(path) {
  const route = mockRouter.put.mock.calls.find((call) => call[0] === path)
  return route?.[2]
}

describe('batch model restrictions', () => {
  async function runBatch(updates, keyIds = ['a', 'b']) {
    const res = createResponse()
    await findPutHandler('/api-keys/batch')({ body: { keyIds, updates } }, res)
    return res
  }

  beforeEach(() => {
    apiKeyService.updateApiKey.mockReset()
    redis.getApiKey
      .mockReset()
      .mockImplementation(async (id) =>
        id === 'a'
          ? { restrictedModels: '["Opus","Astra","astra-pro"]', enableModelRestriction: 'true' }
          : { restrictedModels: ['ASTRA'], enableModelRestriction: 'false' }
      )
  })

  test('adds without replacing per-key rules, enables the switch and combines other edits', async () => {
    const res = await runBatch({
      modelOperation: 'add',
      restrictedModels: [' astra ', ' Mini ', 'mini', ' '],
      concurrencyLimit: 3
    })
    expect(res.body.data).toMatchObject({ successCount: 2, failedCount: 0 })
    expect(apiKeyService.updateApiKey).toHaveBeenCalledWith('a', {
      enableModelRestriction: true,
      restrictedModels: ['Opus', 'Astra', 'astra-pro', 'Mini'],
      concurrencyLimit: 3
    })
    expect(apiKeyService.updateApiKey).toHaveBeenCalledWith('b', {
      enableModelRestriction: true,
      restrictedModels: ['ASTRA', 'Mini'],
      concurrencyLimit: 3
    })
  })

  test('removes only whole keywords regardless of case and turns off empty lists', async () => {
    await runBatch({ modelOperation: 'remove', restrictedModels: [' aStRa ', 'OPUS'] })
    expect(apiKeyService.updateApiKey).toHaveBeenCalledWith('a', {
      restrictedModels: ['astra-pro']
    })
    expect(apiKeyService.updateApiKey).toHaveBeenCalledWith('b', {
      enableModelRestriction: false,
      restrictedModels: []
    })
  })

  test('unrelated batch changes leave all restrictions untouched', async () => {
    await runBatch({ isActive: false }, ['b'])
    expect(apiKeyService.updateApiKey.mock.calls).toEqual([['b', { isActive: false }]])
  })

  test.each([
    { modelOperation: 'add', restrictedModels: [' '] },
    { modelOperation: 'remove', restrictedModels: [null] },
    { modelOperation: 'replace', restrictedModels: ['astra'] },
    { modelOperation: 'add' },
    { restrictedModels: ['astra'] }
  ])('rejects invalid changes before writing any keys: %j', async (updates) => {
    const res = await runBatch(updates)
    expect(res.statusCode).toBe(400)
    expect(apiKeyService.updateApiKey).not.toHaveBeenCalled()
  })

  test('reports a corrupt list separately instead of overwriting it', async () => {
    redis.getApiKey.mockResolvedValueOnce({ restrictedModels: 'broken' })
    const res = await runBatch({ modelOperation: 'add', restrictedModels: ['astra'] })
    expect(res.body.data).toMatchObject({ successCount: 1, failedCount: 1 })
    expect(apiKeyService.updateApiKey).toHaveBeenCalledTimes(1)
    expect(apiKeyService.updateApiKey.mock.calls[0][0]).toBe('b')
  })
})

describe('admin api keys route payload rule updates', () => {
  beforeEach(() => {
    apiKeyService.updateApiKey.mockReset()
    apiKeyService.updateApiKey.mockResolvedValue()

    requestBodyRuleService.validateAndNormalizeRules.mockReset()
    requestBodyRuleService.validateAndNormalizeRules.mockImplementation((rules) => ({
      valid: true,
      rules
    }))
  })

  test('does not clear stored payload rules when the toggle is disabled without sending rules', async () => {
    const handler = findPutHandler('/api-keys/:keyId')
    const res = createResponse()

    await handler(
      {
        params: { keyId: 'key-1' },
        body: {
          name: 'Renamed Key',
          enableOpenAIResponsesPayloadRules: false
        }
      },
      res
    )

    expect(requestBodyRuleService.validateAndNormalizeRules).not.toHaveBeenCalled()

    const updates = apiKeyService.updateApiKey.mock.calls[0][1]
    expect(updates).toEqual({
      name: 'Renamed Key',
      enableOpenAIResponsesPayloadRules: false
    })
    expect(updates).not.toHaveProperty('openaiResponsesPayloadRules')

    expect(res.status).not.toHaveBeenCalled()
    expect(res.body).toEqual({
      success: true,
      message: 'API key updated successfully'
    })
  })

  test('accepts payload rules even when the toggle is disabled', async () => {
    const handler = findPutHandler('/api-keys/:keyId')
    const res = createResponse()
    const rules = [{ path: 'model', valueType: 'string', value: 'gpt-5' }]

    await handler(
      {
        params: { keyId: 'key-2' },
        body: {
          enableOpenAIResponsesPayloadRules: false,
          openaiResponsesPayloadRules: rules
        }
      },
      res
    )

    expect(requestBodyRuleService.validateAndNormalizeRules).toHaveBeenCalledWith(rules)
    expect(apiKeyService.updateApiKey).toHaveBeenCalledWith('key-2', {
      enableOpenAIResponsesPayloadRules: false,
      openaiResponsesPayloadRules: rules
    })

    expect(res.status).not.toHaveBeenCalled()
    expect(res.body.success).toBe(true)
  })

  test('allows explicitly clearing payload rules with an empty array', async () => {
    const handler = findPutHandler('/api-keys/:keyId')
    const res = createResponse()

    await handler(
      {
        params: { keyId: 'key-3' },
        body: {
          openaiResponsesPayloadRules: []
        }
      },
      res
    )

    expect(requestBodyRuleService.validateAndNormalizeRules).toHaveBeenCalledWith([])
    expect(apiKeyService.updateApiKey).toHaveBeenCalledWith('key-3', {
      openaiResponsesPayloadRules: []
    })

    expect(res.status).not.toHaveBeenCalled()
    expect(res.body.success).toBe(true)
  })
})
