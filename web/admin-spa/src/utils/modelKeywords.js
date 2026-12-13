import { computed } from 'vue'

export function uniqueModelKeywords(values) {
  const keywords = new Map()
  for (const value of values) {
    const word = typeof value === 'string' ? value.trim() : ''
    if (word && !keywords.has(word.toLowerCase())) {
      keywords.set(word.toLowerCase(), word)
    }
  }
  return [...keywords.values()]
}

export function parseModelKeywords(text) {
  return uniqueModelKeywords(text.split(/[,，;；\r\n]+/))
}

export function useModelKeywords(form) {
  const commonModels = ['claude-opus-4-20250514', 'claude-opus-4-1-20250805']
  const availableQuickModels = computed(() => {
    const existing = new Set(form.restrictedModels.map((rule) => rule.toLowerCase()))
    return commonModels.filter((model) => !existing.has(model.toLowerCase()))
  })

  function addRestrictedModel() {
    const words = parseModelKeywords(form.modelInput)
    form.restrictedModels = uniqueModelKeywords([...form.restrictedModels, ...words])
    form.modelInput = ''
  }

  function quickAddRestrictedModel(model) {
    form.restrictedModels = uniqueModelKeywords([...form.restrictedModels, model])
  }

  function removeRestrictedModel(index) {
    form.restrictedModels.splice(index, 1)
  }

  return {
    availableQuickModels,
    addRestrictedModel,
    quickAddRestrictedModel,
    removeRestrictedModel
  }
}
