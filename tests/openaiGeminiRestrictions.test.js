const express = require('express')
const request = require('supertest')

jest.mock('../src/middleware/auth', () => ({
  authenticateApiKey(req, res, next) {
    req.apiKey = {
      permissions: ['gemini'],
      enableModelRestriction: true,
      restrictedModels: ['FlAsH']
    }
    next()
  }
}))
jest.mock('../src/utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('../src/services/apiKeyService', () => ({ hasPermission: () => true }))
jest.mock('../src/services/account/geminiAccountService', () => ({ getAccount: async () => ({}) }))
jest.mock('../src/services/scheduler/unifiedGeminiScheduler', () => ({
  selectAccountForApiKey: jest.fn(async () => ({ accountId: 'test' }))
}))
jest.mock('../src/services/relay/geminiRelayService', () => ({
  getAvailableModels: async () => [{ id: 'gemini-2.5-flash' }, { id: 'gemini-2.5-pro' }]
}))
jest.mock('../src/utils/requestDetailHelper', () => ({}))

const scheduler = require('../src/services/scheduler/unifiedGeminiScheduler')
const app = express()
app.use(express.json())
app.use('/openai/gemini', require('../src/routes/openaiGeminiRoutes'))

describe('OpenAI-compatible Gemini API key blacklist', () => {
  test.each(['models', 'v1/models'])('excludes only matches from %s', async (route) => {
    const res = await request(app).get(`/openai/gemini/${route}`).expect(200)
    expect(res.body.data).toEqual([{ id: 'gemini-2.5-pro' }])
  })

  test('hides only blocked model details', async () => {
    await request(app).get('/openai/gemini/v1/models/gemini-FLASH-preview').expect(404)
    await request(app).get('/openai/gemini/v1/models/gemini-2.5-pro').expect(200)
  })

  test('rejects a matching chat request before account selection', async () => {
    scheduler.selectAccountForApiKey.mockClear()
    const res = await request(app)
      .post('/openai/gemini/v1/chat/completions')
      .send({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'test' }] })
      .expect(403)
    expect(res.body.error.code).toBe('model_not_allowed')
    expect(scheduler.selectAccountForApiKey).not.toHaveBeenCalled()
  })
})
