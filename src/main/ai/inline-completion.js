const { randomUUID } = require('crypto')

function buildInlinePrompt(payload = {}) {
  const prefix = String(payload.prefix || '').slice(-12000)
  const suffix = String(payload.suffix || '').slice(0, 8000)
  const structure = payload.structuralContext || {}
  const kind = payload.completionKind || structure.completionKind
  const prose = kind ? kind === 'prose' : (payload.language === 'html' && structure.inElementContent && !structure.inOpeningTag && !structure.embeddedLanguage)
  return {
    system: [
      'You are an inline completion engine inside a code editor.',
      'Return ONLY the missing continuation at the cursor, without markdown fences or explanations.',
      'Preserve the language, indentation and writing language already used in the file.',
      'Never repeat the prefix or text already present in the suffix. Keep the continuation short and relevant.',
      'Complete the current statement or nearby block; do not rewrite the file or invent unrelated content.',
      'HTML: distinguish tag syntax, attribute values and plain text. Never insert a link or URL into prose unless the user is explicitly writing that markup.',
      prose ? 'The cursor is in human-readable text: continue the sentence as plain text. Do not insert HTML tags, links, URLs, or closing tags.' : 'Only suggest markup or code when the cursor context calls for it.',
      'If there is no useful continuation, return an empty response.',
    ].join('\n'),
    user: [
      `File: ${String(payload.filePath || '').slice(-300)}`,
      `Language: ${String(payload.language || 'plaintext').slice(0, 50)}`,
      `Context: ${prose ? 'plain text inside an element' : JSON.stringify(structure).slice(0, 1800)}`,
      '<prefix>', prefix, '</prefix>', '<cursor/>', '<suffix>', suffix, '</suffix>',
      'Continue exactly at <cursor/>. Output only the insertion.',
    ].join('\n'),
  }
}

function sanitizeInlineText(value) {
  if (typeof value !== 'string') return ''
  // Preserve significant indentation, leading spaces and colons in actual code.
  return value.replace(/\r\n?/g, '\n')
    .replace(/^```[\w+-]*[^\S\n]*\n/, '').replace(/\n?```\s*$/, '')
    .replace(/\u0000/g, '').slice(0, 4000)
}

function createInlineCompletionService({ fetchImpl = fetch, readSettings = () => ({}), timeoutMs = 12000 } = {}) {
  const active = new Map()

  function cancel(sender, requestId) {
    const request = active.get(sender.id)
    if (request && (!requestId || request.id === requestId)) request.controller.abort()
  }

  async function complete(sender, payload = {}) {
    cancel(sender)
    const settings = payload.provider && payload.model ? {} : readSettings()
    const provider = payload.provider || settings.aiProvider || 'ollama'
    if (!['ollama', 'deepseek', 'groq'].includes(provider)) return ''
    const model = payload.model || settings.aiModel || (provider === 'ollama' ? 'deepseek-coder' : 'deepseek-chat')
    const apiKey = payload.apiKey || settings.aiApiKey || ''
    if (provider !== 'ollama' && !apiKey) return ''

    const controller = new AbortController()
    const request = { id: payload.requestId || randomUUID(), controller }
    active.set(sender.id, request)
    const onDestroyed = () => controller.abort()
    sender.once?.('destroyed', onDestroyed)
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const prompt = buildInlinePrompt(payload)
      let url, body, headers = { 'Content-Type': 'application/json' }
      if (provider === 'ollama') {
        const base = new URL(payload.baseUrl || 'http://127.0.0.1:11434')
        if (!['http:', 'https:'].includes(base.protocol)) return ''
        url = `${base.origin}${base.pathname.replace(/\/(?:api|v1)\/?$/, '').replace(/\/$/, '')}/api/generate`
        body = { model, system: prompt.system, prompt: prompt.user, stream: false, options: { temperature: 0.1, num_predict: 192 } }
      } else {
        url = provider === 'groq' ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://api.deepseek.com/v1/chat/completions'
        headers.Authorization = `Bearer ${apiKey}`
        body = { model, temperature: 0.1, max_tokens: 192, stream: false, messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] }
      }
      const response = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal })
      if (!response.ok || controller.signal.aborted) return ''
      const data = await response.json()
      if (controller.signal.aborted || active.get(sender.id) !== request) return ''
      return sanitizeInlineText(provider === 'ollama' ? data.response : data.choices?.[0]?.message?.content)
    } catch {
      // Inline completion is optional; cancellation/offline providers must not interrupt typing.
      return ''
    } finally {
      clearTimeout(timeout)
      sender.removeListener?.('destroyed', onDestroyed)
      if (active.get(sender.id) === request) active.delete(sender.id)
    }
  }
  return { complete, cancel }
}

module.exports = { buildInlinePrompt, sanitizeInlineText, createInlineCompletionService }
