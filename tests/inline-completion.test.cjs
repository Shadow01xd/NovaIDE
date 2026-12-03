const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createInlineCompletionService, sanitizeInlineText, buildInlinePrompt } = require('../src/main/ai/inline-completion')
const sender = id => Object.assign(new EventEmitter(), { id })
const response = text => ({ ok: true, json: async () => ({ response: text, choices: [{ message: { content: text } }] }) })

test('routes local models to Ollama without an API key and preserves code indentation', async () => {
  const owner = sender(1)
  let request
  const service = createInlineCompletionService({ fetchImpl: async (url, options) => { request = { url, ...options }; return response('\n    return value: str\n') }, readSettings: () => { throw new Error('unnecessary synchronous settings read') } })
  assert.equal(await service.complete(owner, { provider: 'ollama', model: 'deepseek-coder', baseUrl: 'http://localhost:11434/v1' }), '\n    return value: str\n')
  assert.equal(request.url, 'http://localhost:11434/api/generate')
  assert.equal(request.headers.Authorization, undefined)
  assert.equal(JSON.parse(request.body).stream, false)
  assert.equal(owner.listenerCount('destroyed'), 0)
})

test('uses explicit provider instead of guessing the endpoint from the model name', async () => {
  const urls = []
  const service = createInlineCompletionService({ fetchImpl: async url => { urls.push(url); return response('text') } })
  await service.complete(sender(1), { provider: 'deepseek', model: 'llama-custom', apiKey: 'private' })
  await service.complete(sender(2), { provider: 'groq', model: 'custom-model', apiKey: 'private' })
  assert.deepEqual(urls, ['https://api.deepseek.com/v1/chat/completions', 'https://api.groq.com/openai/v1/chat/completions'])
})

test('cancellation is scoped to renderer and request ID; superseded late results are ignored', async () => {
  const pending = []
  const service = createInlineCompletionService({ fetchImpl: (url, options) => new Promise(resolve => pending.push({ resolve, signal: options.signal })) })
  const owner = sender(1), other = sender(2)
  const payload = { provider: 'ollama', model: 'model' }
  const old = service.complete(owner, { ...payload, requestId: 'old' })
  service.cancel(other, 'old')
  service.cancel(owner, 'different')
  assert.equal(pending[0].signal.aborted, false)
  const current = service.complete(owner, { ...payload, requestId: 'current' })
  assert.equal(pending[0].signal.aborted, true)
  pending[1].resolve(response('current text'))
  assert.equal(await current, 'current text')
  pending[0].resolve(response('outdated text'))
  assert.equal(await old, '')
  assert.equal(owner.listenerCount('destroyed'), 0)
})

test('cancels on explicit dismissal, renderer destruction, and timeout', async () => {
  const owner = sender(1)
  const service = createInlineCompletionService({ timeoutMs: 15, fetchImpl: (url, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })) })
  const payload = { provider: 'ollama', model: 'model', requestId: 'request' }
  const explicit = service.complete(owner, payload)
  service.cancel(owner, 'request')
  assert.equal(await explicit, '')
  const destroyed = service.complete(owner, payload)
  owner.emit('destroyed')
  assert.equal(await destroyed, '')
  assert.equal(await service.complete(owner, payload), '')
  assert.equal(owner.listenerCount('destroyed'), 0)
})

test('HTML prose prompt forbids injected markup while embedded scripts remain code', () => {
  const p = buildInlinePrompt({ language: 'html', completionKind: 'prose', prefix: '<p>por', suffix: '</p>' })
  assert.match(p.system, /Do not insert HTML tags, links, URLs, or closing tags/)
  const script = buildInlinePrompt({ language: 'html', completionKind: 'code', structuralContext: { inElementContent: true, embeddedLanguage: 'javascript' } })
  assert.doesNotMatch(script.system, /cursor is in human-readable text/)
})

test('sanitizer removes code fences without deleting Python annotations or leading spaces', () => {
  assert.equal(sanitizeInlineText('```python\n    value: str = "x"\n```'), '    value: str = "x"')
  assert.equal(sanitizeInlineText(' un momento'), ' un momento')
})
