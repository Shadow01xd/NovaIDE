'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const tools = ['write_file', 'read_file'].map(name => ({
  type: 'function',
  function: { name, description: name, parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path'] } },
}))
const event = (delta, finish = null) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n'
const flush = async () => { for (let index = 0; index < 12; index++) await Promise.resolve() }

function runtime(chunks, response = {}) {
  const handlers = new Map(), sent = [], requests = []
  let next = 0, released = false, destroyed = false
  const window = {
    isDestroyed: () => destroyed,
    webContents: { isDestroyed: () => destroyed, send: (channel, payload) => sent.push([channel, payload]) },
  }
  const context = {
    mainWin: window, TextDecoder,
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    console: { error() {}, log() {}, warn() {} },
    createWindowSender: captured => (channel, payload) => {
      if (captured.isDestroyed() || captured.webContents.isDestroyed()) return false
      captured.webContents.send(channel, payload)
      return true
    },
    fetch: async (url, options) => {
      requests.push({ url, options, body: JSON.parse(options.body) })
      return {
        ok: response.ok ?? true,
        status: response.status ?? 200,
        text: async () => response.text || '',
        body: { getReader: () => ({
          async read() {
            const chunk = chunks[next++]
            if (typeof chunk === 'function') return chunk()
            return chunk == null ? { done: true } : { done: false, value: Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk) }
          },
          releaseLock() { released = true },
        }) },
      }
    },
  }
  const source = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  const start = source.indexOf('// ── Helper: streaming SSE')
  const end = source.indexOf('// No lo inicializamos aquí', start)
  assert.ok(start >= 0 && end > start)
  vm.runInNewContext(source.slice(start, end) + '\nthis.api = { streamSSE, withProviderTools }', context)
  return {
    sent, requests, handlers,
    get released() { return released },
    destroy() { destroyed = true },
    run: (body = { tools }) => context.api.streamSSE('https://provider.invalid/chat', body, {}, 'request-1', context.createWindowSender(window)),
    provider: (channel, options = {}) => handlers.get(channel)({}, { messages: [{ role: 'user', content: 'Change code' }], model: 'llama-3.3-70b-versatile', apiKey: 'sk-test-key-for-fixture', reqId: 'provider-request', tools, ...options }),
  }
}

const tokens = fixture => fixture.sent.map(([, payload]) => payload).filter(payload => !payload.done && typeof payload.token === 'string').map(payload => payload.token)
const toolCalls = fixture => tokens(fixture).filter(token => token.trim().startsWith('{')).map(token => JSON.parse(token))
const nativeEvents = fixture => fixture.sent.map(([, payload]) => payload).filter(payload => payload.nativeMessage)

test('streamed native function names and arguments assemble across UTF-8 byte boundaries before tool JSON is emitted', async () => {
  const raw = event({ content: 'Voy a editar. ' })
    + event({ tool_calls: [{ index: 0, id: 'call-one', type: 'function', function: { name: 'write_', arguments: '{"path":"src/a.js",' } }] })
    + event({ tool_calls: [{ index: 0, function: { name: 'file', arguments: '"content":"café ☕"}' } }] })
    + event({}, 'tool_calls') + 'data: [DONE]'
  const bytes = Buffer.from(raw)
  const chunks = Array.from({ length: bytes.length }, (_, index) => bytes.subarray(index, index + 1))
  const f = runtime(chunks)
  await f.run()

  assert.equal(tokens(f)[0], 'Voy a editar. ')
  assert.deepEqual(toolCalls(f), [{ tool: 'write_file', params: { path: 'src/a.js', content: 'café ☕' } }])
  assert.equal(f.sent.at(-1)[1].done, true)
  assert.equal(f.released, true)
})

test('parallel native tool calls keep their indexes and id-only continuation fragments separate', async () => {
  const f = runtime([
    event({ tool_calls: [
      { index: 1, id: 'read-id', type: 'function', function: { name: 'read_file', arguments: '{"path":' } },
      { index: 0, id: 'write-id', type: 'function', function: { name: 'write_file', arguments: '{"path":"a",' } },
    ] }),
    event({ tool_calls: [{ id: 'read-id', function: { arguments: '"b"}' } }, { id: 'write-id', function: { arguments: '"content":"new"}' } }] }),
    event({}, 'tool_calls') + 'data: [DONE]\n',
  ])
  await f.run()
  assert.deepEqual(toolCalls(f), [
    { tool: 'write_file', params: { path: 'a', content: 'new' } },
    { tool: 'read_file', params: { path: 'b' } },
  ])
})

test('the complete native assistant envelope preserves IDs, exact arguments, text and reasoning before legacy tool presentation', async () => {
  const rawArguments = '{ "path": "src/café.js", "content": "é" }'
  const f = runtime([
    event({ content: 'Voy a guardar. ', reasoning_content: 'The existing file needs an edit.' }),
    event({ tool_calls: [{ index: 0, id: 'provider-original-id', type: 'function', function: { name: 'write_', arguments: rawArguments.slice(0, 19) } }] }),
    event({ reasoning_content: ' Preserve its other contents.', tool_calls: [{ index: 0, function: { name: 'file', arguments: rawArguments.slice(19) } }] }),
    event({}, 'tool_calls'),
    'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 72, completion_tokens: 21 } }) + '\n\n',
    'data: [DONE]\n',
  ])
  const outcome = await f.run()
  const native = nativeEvents(f)
  assert.equal(native.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(native[0].nativeMessage)), {
    role: 'assistant', content: 'Voy a guardar. ',
    reasoning_content: 'The existing file needs an edit. Preserve its other contents.',
    tool_calls: [{ id: 'provider-original-id', type: 'function', function: { name: 'write_file', arguments: rawArguments } }],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(native[0].metadata)), { finishReason: 'tool_calls', usage: { prompt_tokens: 72, completion_tokens: 21 } })
  assert.deepEqual(JSON.parse(JSON.stringify(outcome.message)), JSON.parse(JSON.stringify(native[0].nativeMessage)))
  assert.ok(f.sent.findIndex(([, payload]) => payload.nativeMessage) < f.sent.findIndex(([, payload]) => payload.token?.trim().startsWith('{')))
  assert.equal(f.sent.at(-1)[1].done, true)
})

for (const channel of ['ai:streamDeepSeek', 'ai:streamGroq']) {
  test(`${channel} retains a provider-native assistant/tool result exchange in the next request`, async () => {
    const first = runtime([
      event({ tool_calls: [{ index: 0, id: 'file-read-request', type: 'function', function: { name: 'read_file', arguments: '{"path":"nested/config.json"}' } }] }),
      event({}, 'tool_calls'),
    ])
    await first.provider(channel)
    const native = JSON.parse(JSON.stringify(nativeEvents(first)[0].nativeMessage))
    const messages = [
      { role: 'user', content: 'Read the configuration, then update it.' },
      native,
      { role: 'tool', tool_call_id: 'file-read-request', content: '{"existing":true}' },
    ]
    const next = runtime([event({ content: 'The file exists.' }, 'stop')])
    await next.provider(channel, { messages })
    assert.deepEqual(next.requests[0].body.messages, messages)
    assert.equal(next.requests[0].body.messages[1].tool_calls[0].id, next.requests[0].body.messages[2].tool_call_id)
    assert.equal(next.requests[0].body.messages[2].role, 'tool')
    assert.deepEqual(JSON.parse(JSON.stringify(nativeEvents(next)[0].nativeMessage)), { role: 'assistant', content: 'The file exists.' })
  })
}

test('a native call without a result identifier cannot escape as an executable batch', async () => {
  const f = runtime([
    event({ tool_calls: [
      { index: 0, id: 'first-valid', type: 'function', function: { name: 'read_file', arguments: '{"path":"safe.js"}' } },
      { index: 1, type: 'function', function: { name: 'write_file', arguments: '{"path":"safe.js","content":"changed"}' } },
    ] }),
    event({}, 'tool_calls'),
  ])
  await f.provider('ai:streamGroq')
  assert.deepEqual(toolCalls(f), [])
  assert.deepEqual(nativeEvents(f), [])
  assert.match(f.sent.at(-1)[1].error, /identificador/)
})

for (const reason of ['length', 'content_filter', null]) {
  test(`a ${reason || 'missing'} text completion reason cannot report a successful agent turn`, async () => {
    const f = runtime([event({ content: '<html>partial code' }, reason), 'data: [DONE]\n'])
    await f.provider('ai:streamDeepSeek')
    assert.deepEqual(nativeEvents(f), [])
    assert.match(f.sent.at(-1)[1].error, /complet|interrumpió/)
    assert.equal(f.sent.at(-1)[1].done, true)
  })
}

test('incomplete tool arguments remain private until completion and the entire batch validates', async () => {
  let resume
  const gate = new Promise(resolve => { resume = resolve })
  const f = runtime([
    event({ tool_calls: [{ index: 0, id: 'pending', function: { name: 'write_file', arguments: '{"path":' } }] }),
    () => gate,
  ])
  const pending = f.run()
  await flush()
  assert.deepEqual(toolCalls(f), [])
  assert.equal(f.sent.some(([, payload]) => payload.done), false)
  resume({ done: false, value: Buffer.from(event({ tool_calls: [{ index: 0, function: { arguments: '"a.js","content":"done"}' } }] }) + event({}, 'tool_calls')) })
  await pending
  assert.equal(toolCalls(f).length, 1)
})

for (const invalid of ['malformed-json', 'truncated', 'length', 'array-arguments', 'undeclared']) {
  test(`a ${invalid} native tool response publishes no executable JSON and surfaces a provider error`, async () => {
    let args = '{"path":"safe.js"}', name = 'write_file', finish = 'tool_calls'
    if (invalid === 'malformed-json') args = '{"path":'
    if (invalid === 'truncated') finish = null
    if (invalid === 'length') finish = 'length'
    if (invalid === 'array-arguments') args = '["unsafe"]'
    if (invalid === 'undeclared') name = 'unknown_native_tool'
    const f = runtime([
      event({ tool_calls: [
        { index: 0, id: 'valid-first', function: { name: 'read_file', arguments: '{"path":"a.js"}' } },
        { index: 1, id: 'invalid-second', function: { name, arguments: args } },
      ] }),
      finish ? event({}, finish) : '',
    ])
    await f.provider('ai:streamDeepSeek', { model: 'deepseek-chat' })
    assert.deepEqual(toolCalls(f), [], 'No earlier valid call may escape a malformed batch')
    const completion = f.sent.at(-1)[1]
    assert.equal(completion.done, true)
    assert.ok(typeof completion.error === 'string' && completion.error.length > 0)
    assert.equal(f.released, true)
  })
}

test('the final SSE line and split UTF-8 text flush even without a trailing newline', async () => {
  const raw = ': keep-alive\r\n\r\n' + event({ content: 'Inicio ' }) + event({ content: 'último' }, 'stop').trimEnd()
  const bytes = Buffer.from(raw)
  const split = bytes.indexOf(Buffer.from('ú')) + 1
  const f = runtime([bytes.subarray(0, split), bytes.subarray(split)])
  await f.run({})
  assert.equal(tokens(f).join(''), 'Inicio último')
  assert.equal(f.sent.filter(([, payload]) => payload.done).length, 1)
})

for (const channel of ['ai:streamDeepSeek', 'ai:streamGroq']) {
  test(`${channel} includes optional native tools and auto choice while preserving streaming messages`, async () => {
    const f = runtime([event({ content: 'done' }, 'stop')])
    await f.provider(channel, channel === 'ai:streamDeepSeek' ? { model: 'deepseek-chat' } : {})
    const request = f.requests[0]
    assert.deepEqual(request.body.tools, tools)
    assert.equal(request.body.tool_choice, 'auto')
    assert.equal(request.body.stream, true)
    assert.equal(request.body.messages[0].content, 'Change code')
    assert.equal(f.sent.at(-1)[1].done, true)
  })
}

test('text-only provider calls omit tool options and HTTP errors remain visible', async () => {
  const text = runtime([event({ content: 'normal answer' }, 'stop')])
  await text.provider('ai:streamGroq', { tools: undefined })
  assert.equal(Object.hasOwn(text.requests[0].body, 'tools'), false)
  assert.equal(Object.hasOwn(text.requests[0].body, 'tool_choice'), false)
  const error = runtime([], { ok: false, status: 429, text: 'rate limit fixture' })
  await error.provider('ai:streamGroq')
  assert.match(error.sent.at(-1)[1].error, /HTTP 429: rate limit fixture/)
})

test('closing the captured window drops later native tool events and completion safely', async () => {
  let resume
  const gate = new Promise(resolve => { resume = resolve })
  const f = runtime([() => gate])
  const pending = f.run()
  await flush()
  f.destroy()
  resume({ done: false, value: Buffer.from(event({ tool_calls: [{ index: 0, id: 'closing-call', function: { name: 'read_file', arguments: '{"path":"a"}' } }] }) + event({}, 'tool_calls')) })
  await pending
  assert.deepEqual(f.sent, [])
})

test('preload forwards the optional fifth tools argument for both provider APIs', async () => {
  let api
  const invoked = []
  const context = { require: () => ({
    contextBridge: { exposeInMainWorld(_name, value) { api = value } },
    ipcRenderer: { invoke(...args) { invoked.push(args); return Promise.resolve() }, on() {}, removeListener() {} },
  }) }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/main/preload.js'), 'utf8'), context)
  await api.aiStreamDeepSeek([], 'deepseek-chat', 'key', 'request-one', tools)
  await api.aiStreamGroq([], 'llama-3.3-70b-versatile', 'key', 'request-two', tools)
  assert.deepEqual(invoked.map(([channel]) => channel), ['ai:streamDeepSeek', 'ai:streamGroq'])
  assert.equal(invoked[0][1].tools, tools)
  assert.equal(invoked[1][1].tools, tools)
})
