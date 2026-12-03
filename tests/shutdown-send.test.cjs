const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const sourcePath = path.join(__dirname, '../src/main/main.js')
const source = () => fs.readFileSync(sourcePath, 'utf8')
const flush = async () => { for (let index = 0; index < 10; index++) await Promise.resolve() }
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function senderSource() {
  const match = source().match(/^function createWindowSender\([^\n]*\)\s*\{[\s\S]*?^\}/m)
  assert.ok(match, 'The main process must expose its captured-window sender helper')
  return match[0]
}

function senderFactory() {
  const context = {}
  vm.runInNewContext(senderSource() + '\nthis.factory = createWindowSender', context)
  return context.factory
}

function windowDouble({ contentsDestroyed = false, missingContents = false, sendError } = {}) {
  let destroyed = false, getterReads = 0
  const sent = []
  const contents = {
    isDestroyed: () => contentsDestroyed,
    send(...args) { if (sendError) throw sendError; sent.push(args) },
  }
  const window = {
    isDestroyed: () => destroyed,
    get webContents() {
      getterReads++
      if (destroyed) throw new Error('Destroyed BrowserWindow.webContents must never be accessed')
      return missingContents ? null : contents
    },
  }
  return { window, contents, sent, destroy: () => { destroyed = true }, getterReads: () => getterReads }
}

function handlerRuntime(code, options = {}) {
  const handlers = new Map(), listeners = new Map(), original = options.original || windowDouble()
  const context = {
    mainWin: original.window,
    ipcMain: { handle: (name, handler) => handlers.set(name, handler), on: (name, handler) => listeners.set(name, handler) },
    console: { log() {}, error() {}, warn() {} },
    TextDecoder,
    ...options.context,
  }
  vm.runInNewContext(senderSource() + '\n' + code, context)
  return { context, handlers, listeners, original }
}

function between(first, last) {
  const text = source()
  const start = text.indexOf(first), end = text.indexOf(last, start + first.length)
  assert.ok(start >= 0 && end > start, `Main-process fixture boundaries must exist: ${first}`)
  return text.slice(start, end)
}

test('absent windows return false without attempting IPC', () => {
  const create = senderFactory()
  assert.equal(create(null)('ai:token', { done: true }), false)
  assert.equal(create(undefined)('terminal:data', { data: 'late' }), false)
})

test('a destroyed window is checked before its throwing webContents getter is read', () => {
  const original = windowDouble(), send = senderFactory()(original.window)
  original.destroy()
  assert.equal(send('ai:token', { token: 'late' }), false)
  assert.equal(original.getterReads(), 0)
  assert.equal(original.sent.length, 0)
})

test('missing or destroyed contents suppress delivery without calling send', () => {
  for (const configuration of [{ missingContents: true }, { contentsDestroyed: true }]) {
    const original = windowDouble(configuration)
    assert.equal(senderFactory()(original.window)('terminal:exit', { id: 'old' }), false)
    assert.equal(original.sent.length, 0)
  }
})

test('a live captured sender preserves the exact channel, payload and argument identities', () => {
  const original = windowDouble(), send = senderFactory()(original.window)
  const payload = { reqId: 'request-1', token: 'á\n', done: false }, extra = Buffer.from([0, 127, 255])
  assert.equal(send('ai:token', payload, extra, 7), true)
  assert.equal(original.sent.length, 1)
  assert.equal(original.sent[0][0], 'ai:token')
  assert.equal(original.sent[0][1], payload)
  assert.equal(original.sent[0][2], extra)
  assert.equal(original.sent[0][3], 7)
})

test('recreating the main window never retargets an old asynchronous sender', async () => {
  const original = windowDouble(), replacement = windowDouble(), completion = deferred()
  let mainWin = original.window
  const send = senderFactory()(mainWin)
  const result = completion.promise.then(() => send('terminal:data', { id: 'original', data: 'late' }))
  mainWin = replacement.window
  original.destroy()
  completion.resolve()
  assert.equal(await result, false)
  assert.equal(original.getterReads(), 0)
  assert.equal(replacement.sent.length, 0)
  assert.equal(senderFactory()(mainWin)('terminal:data', { id: 'replacement', data: 'current' }), true)
  assert.equal(replacement.sent.length, 1)
})

test('live delivery errors remain visible rather than being swallowed as shutdown errors', () => {
  const failure = new Error('Unexpected live IPC failure')
  const original = windowDouble({ sendError: failure })
  assert.throws(() => senderFactory()(original.window)('ai:token', {}), error => error === failure)
})

test('actual PTY data and exit callbacks remain bound to their creating window', async () => {
  let onData, onExit
  const terminal = { onData(callback) { onData = callback }, onExit(callback) { onExit = callback }, kill() {} }
  const app = handlerRuntime(between('const ptys = {}', '// ── AI Agent Tools'), {
    context: {
      require(name) { assert.equal(name, 'node-pty'); return { spawn: () => terminal } },
      os: { platform: () => 'win32', homedir: () => 'C:/workspace' },
      process: { env: {} },
    },
  })
  const created = await app.handlers.get('terminal:create')({}, { id: 'terminal-1', cwd: 'C:/workspace' })
  assert.equal(created.ok, true)
  const replacement = windowDouble()
  app.context.mainWin = replacement.window
  onData('before shutdown')
  assert.equal(app.original.sent.length, 1)
  assert.equal(app.original.sent[0][0], 'terminal:data')
  assert.equal(app.original.sent[0][1].data, 'before shutdown')
  app.original.destroy()
  const readsBeforeLateEvents = app.original.getterReads()
  assert.doesNotThrow(() => { onData('after shutdown'); onExit({ exitCode: 0 }) })
  assert.equal(app.original.getterReads(), readsBeforeLateEvents)
  assert.equal(replacement.sent.length, 0)
})

test('actual Ollama streaming preserves its original window across awaited fetch and shutdown', async () => {
  const fetched = deferred(), firstRead = deferred(), secondRead = deferred()
  let reads = 0
  const app = handlerRuntime(between("ipcMain.handle('ai:stream',", '// ── Settings persistence'), {
    context: { fetch: () => fetched.promise },
  })
  const pending = app.handlers.get('ai:stream')({}, { messages: [], reqId: 'ollama-original' })
  const replacement = windowDouble()
  app.context.mainWin = replacement.window
  fetched.resolve({ ok: true, body: { getReader: () => ({ read: () => [firstRead.promise, secondRead.promise, Promise.resolve({ done: true })][reads++] }) } })
  await flush()
  firstRead.resolve({ done: false, value: new TextEncoder().encode('{"message":{"content":"first"},"done":false}\n') })
  await flush()
  assert.equal(app.original.sent.length, 1)
  assert.equal(app.original.sent[0][1].reqId, 'ollama-original')
  app.original.destroy()
  const readsBeforeLateToken = app.original.getterReads()
  secondRead.resolve({ done: false, value: new TextEncoder().encode('{"message":{"content":"second"},"done":true}\n') })
  assert.equal(await pending, 'firstsecond')
  assert.equal(app.original.getterReads(), readsBeforeLateToken)
  assert.equal(replacement.sent.length, 0)
})

test('a late Ollama network error keeps its original cause without touching either closed or replacement IPC', async () => {
  const fetched = deferred(), failure = new Error('Ollama unavailable')
  const app = handlerRuntime(between("ipcMain.handle('ai:stream',", '// ── Settings persistence'), {
    context: { fetch: () => fetched.promise },
  })
  const pending = app.handlers.get('ai:stream')({}, { messages: [], reqId: 'closed-request' })
  const replacement = windowDouble()
  app.context.mainWin = replacement.window
  app.original.destroy()
  fetched.reject(failure)
  await assert.rejects(pending, error => error === failure)
  assert.equal(app.original.getterReads(), 0)
  assert.equal(replacement.sent.length, 0)
})
