const { isModelRestricted } = require('../src/utils/modelHelper')

describe('API key model restriction matching', () => {
  const key = { enableModelRestriction: true, restrictedModels: [' ', null, ' Astra ', '6.3'] }

  test('matches substrings but treats punctuation literally and ignores empty rules', () => {
    expect(isModelRestricted(key, 'ccr,GPT-6-AsTrA-preview')).toBe(true)
    expect(isModelRestricted(key, 'gpt-6.3-mini')).toBe(true)
    expect(isModelRestricted(key, 'gpt-6x3-mini')).toBe(false)
    expect(isModelRestricted({ ...key, restrictedModels: ['ccr'] }, 'ccr,gpt-6')).toBe(false)
  })

  test('matches anywhere, including inside a word, without adding a token boundary', () => {
    expect(isModelRestricted({ ...key, restrictedModels: ['Mini'] }, 'gemini-flash')).toBe(true)
    expect(isModelRestricted({ ...key, restrictedModels: ['-mini'] }, 'gemini-flash')).toBe(false)
  })

  test('disabled, missing or malformed settings and non-string model names do not block', () => {
    expect(isModelRestricted({ ...key, enableModelRestriction: false }, 'astra')).toBe(false)
    expect(isModelRestricted({ ...key, enableModelRestriction: 'false' }, 'astra')).toBe(false)
    expect(isModelRestricted({ ...key, restrictedModels: [] }, 'astra')).toBe(false)
    expect(isModelRestricted({ ...key, restrictedModels: 'astra' }, 'astra')).toBe(false)
    expect(isModelRestricted(undefined, 'astra')).toBe(false)
    expect(isModelRestricted(key, {})).toBe(false)
  })
})
