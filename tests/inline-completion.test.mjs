import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// The renderer is ESM inside a CommonJS Electron package. This pure module has
// no relative imports and can be exercised without a browser or API account.
const source = await readFile(new URL('../src/renderer/utils/inline-completion.js', import.meta.url), 'utf8')
const { htmlCursorContext, normalizeInlineSuggestion, shouldRequestInline, inlineConfiguration, createInlineRequestManager } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const html = (before, suffix = '</p>') => ({ language: 'html', prefix: before, beforeCursor: before, suffix, afterCursor: suffix, ...htmlCursorContext(before) })

test('HTML prose does not turn a typed word into an invented link or block', () => {
  const context = html('<p>por')
  assert.equal(context.completionKind, 'prose')
  assert.equal(normalizeInlineSuggestion('<a href="">un momento</a>', context), '')
  assert.equal(normalizeInlineSuggestion('<div>un momento</div>', context), '')
})

test('prose continuation removes echoed words and existing closing tags, preserves word spacing', () => {
  const context = html('<p>por')
  assert.equal(normalizeInlineSuggestion('por un momento, estamos trabajando.</p>', context), ' un momento, estamos trabajando.')
  assert.equal(normalizeInlineSuggestion('un momento</p>', context), ' un momento')
  assert.equal(normalizeInlineSuggestion('</div>', context), '')
})

test('a partial word continues instead of repeating the typed prefix', () => {
  assert.equal(normalizeInlineSuggestion('Guatemala</p>', html('<p>viajes a g')), 'uatemala')
  assert.equal(normalizeInlineSuggestion('console.log(value)', { language: 'javascript', prefix: 'console.', beforeCursor: 'console.', suffix: '', afterCursor: '' }), 'log(value)')
})

test('HTML attributes respect quoted > characters and embedded scripts remain code', () => {
  assert.equal(htmlCursorContext('<a title="x > y" href="').inOpeningTag, true)
  const script = htmlCursorContext('<html><body><script>if (a < b) fn(')
  assert.equal(script.completionKind, 'code')
  assert.equal(script.embeddedLanguage, 'javascript')
  assert.equal(htmlCursorContext('<p><!-- unfinished').inComment, true)
})

test('code indentation and multiline insert are preserved only at end of line', () => {
  const context = { language: 'javascript', prefix: 'function f() {', beforeCursor: 'function f() {', suffix: '', afterCursor: '' }
  assert.equal(normalizeInlineSuggestion('\n  return 1;\n}', context), '\n  return 1;\n}')
  assert.equal(normalizeInlineSuggestion('42;', { ...context, beforeCursor: 'const n = ', suffix: ';', afterCursor: ';' }), '42')
  assert.equal(normalizeInlineSuggestion('value\nnext()', { ...context, suffix: ')', afterCursor: ')' }), 'value')
})

test('automatic suggestions do not replace the middle of a word or empty comments', () => {
  assert.equal(shouldRequestInline({ beforeCursor: 'foo', afterCursor: 'bar' }), false)
  assert.equal(shouldRequestInline({ beforeCursor: '// ', afterCursor: '' }), false)
  assert.equal(shouldRequestInline({ beforeCursor: '  ', afterCursor: '' }, true), true)
})

test('active provider and the existing settings keys determine credentials', () => {
  const values = { ide_provider: 'ollama', ide_deepseek_key: 'deepseek-test-key', ide_groq_key: 'groq-test-key' }
  const storage = { getItem: name => values[name] }
  assert.deepEqual(inlineConfiguration({ aiModel: 'local-code' }, storage), { provider: 'ollama', model: 'local-code', apiKey: '' })
  assert.equal(inlineConfiguration({ aiProvider: 'deepseek', aiModel: 'deepseek-chat' }, storage).apiKey, 'deepseek-test-key')
  assert.equal(inlineConfiguration({ aiProvider: 'groq' }, storage).apiKey, 'groq-test-key')
})

test('superseding a debounce settles its promise and sends only the current request', async () => {
  const sent = []
  const manager = createInlineRequestManager({ request: async p => { sent.push(p); return 'current' }, debounceMs: 8 })
  const first = manager.run({ key: 'old', payload: { marker: 'old' } })
  const second = manager.run({ key: 'new', payload: { marker: 'new' } })
  assert.equal((await first).cancelled, true)
  assert.equal((await second).text, 'current')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].marker, 'new')
  manager.clear()
})

test('cancelled in-flight completions cannot overwrite a newer result', async () => {
  let completeOld
  const cancelled = []
  const manager = createInlineRequestManager({ request: p => p.old ? new Promise(resolve => { completeOld = resolve }) : Promise.resolve('new'), cancel: id => cancelled.push(id), debounceMs: 0 })
  const first = manager.run({ key: 'old', payload: { old: true } })
  await delay(5)
  const second = manager.run({ key: 'new', payload: {} })
  assert.equal((await first).cancelled, true)
  assert.equal((await second).text, 'new')
  completeOld('stale')
  await delay(1)
  assert.equal(cancelled.length, 1)
  manager.clear()
})

test('a changed model version rejects a response and does not cache it', async () => {
  let valid = true, complete, calls = 0
  const manager = createInlineRequestManager({ request: () => { calls++; return new Promise(resolve => { complete = resolve }) }, debounceMs: 0 })
  const first = manager.run({ key: 'same', payload: {}, valid: () => valid })
  await delay(5)
  valid = false
  complete('stale')
  assert.equal((await first).cancelled, true)
  valid = true
  const second = manager.run({ key: 'same', payload: {}, valid: () => valid })
  await delay(5)
  complete('fresh')
  assert.equal((await second).text, 'fresh')
  assert.equal(calls, 2)
  manager.clear()
})

test('Monaco cancellation before debounce sends no request and disposes listener', async () => {
  let listener, disposed = false, calls = 0
  const token = { isCancellationRequested: false, onCancellationRequested: fn => { listener = fn; return { dispose() { disposed = true } } } }
  const manager = createInlineRequestManager({ request: async () => { calls++; return 'unused' }, debounceMs: 20 })
  const pending = manager.run({ key: 'cancel', payload: {}, token })
  token.isCancellationRequested = true
  listener()
  assert.equal((await pending).cancelled, true)
  await delay(25)
  assert.equal(calls, 0)
  assert.equal(disposed, true)
})

test('request timeout settles and cancels transport instead of hanging Monaco', async () => {
  let cancelled = false
  const manager = createInlineRequestManager({ request: () => new Promise(() => {}), cancel: () => { cancelled = true }, debounceMs: 0, timeoutMs: 15 })
  assert.equal((await manager.run({ key: 'timeout', payload: {} })).cancelled, true)
  assert.equal(cancelled, true)
})
