const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function runtime(window = {}) {
  let now = 0, nextTimer = 0
  const timers = new Map()
  const events = []
  const context = {
    window,
    document: { dispatchEvent: event => events.push(event.type) },
    CustomEvent: class { constructor(type) { this.type = type } },
    console: { log() {}, error() {}, warn() {} },
    setTimeout(fn, delay) {
      const timer = ++nextTimer
      timers.set(timer, { at: now + delay, fn })
      return timer
    },
    clearTimeout: timer => timers.delete(timer),
  }
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/components/ThemeManager.js'), 'utf8')
    .replace(/^export /gm, '')
  vm.runInNewContext(source + '\nthis.ThemeManager = ThemeManager', context)
  return {
    manager: new context.ThemeManager(), window, events,
    pendingTimers: () => timers.size,
    advance(ms) {
      const target = now + ms
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        now = next[1].at
        timers.delete(next[0])
        next[1].fn()
      }
      now = target
    },
  }
}

const monaco = () => ({ editor: { create() {}, defineTheme() {} } })
const flushMicrotasks = async () => { await Promise.resolve(); await Promise.resolve() }

test('an available editor is ready immediately without scheduling a loading delay', async () => {
  const app = runtime({ monaco: monaco() })
  await app.manager._waitForMonaco()
  assert.equal(app.manager.monacoReady, true)
  assert.equal(app.pendingTimers(), 0)
})

test('a successful loader settles readiness and clears its failure deadline', async () => {
  const loader = deferred()
  const app = runtime({ monacoReady: loader.promise })
  const ready = app.manager._waitForMonaco()
  assert.equal(app.pendingTimers(), 1)
  app.window.monaco = monaco()
  loader.resolve()
  await ready
  assert.equal(app.manager.monacoReady, true)
  assert.equal(app.pendingTimers(), 0)
})

test('a loader error reaches startup recovery immediately and removes all timers', async () => {
  const loader = deferred()
  const app = runtime({ monacoReady: loader.promise })
  const ready = app.manager._waitForMonaco()
  const error = new Error('CDN unavailable')
  loader.reject(error)
  await assert.rejects(ready, error)
  assert.equal(app.manager.monacoReady, false)
  assert.equal(app.pendingTimers(), 0)
})

test('a loader rejection without an error still fails essential readiness', async () => {
  const app = runtime({ monacoReady: Promise.reject() })
  await assert.rejects(app.manager._waitForMonaco(), /No se pudo cargar el editor/)
  assert.equal(app.manager.monacoReady, false)
  assert.equal(app.pendingTimers(), 0)
})

test('a stalled loader times out and a late download cannot change the failed startup', async () => {
  const loader = deferred()
  const app = runtime({ monacoReady: loader.promise })
  const ready = app.manager._waitForMonaco({ timeoutMs: 100 })
  app.advance(100)
  await assert.rejects(ready, { code: 'MONACO_LOAD_TIMEOUT' })
  app.window.monaco = monaco()
  loader.resolve()
  await flushMicrotasks()
  assert.equal(app.manager.monacoReady, false)
  assert.equal(app.pendingTimers(), 0)
})

test('fallback polling detects the editor and removes polling and deadline timers', async () => {
  const app = runtime()
  const ready = app.manager._waitForMonaco({ timeoutMs: 500, pollIntervalMs: 50 })
  app.advance(50)
  app.window.monaco = monaco()
  app.advance(50)
  await ready
  assert.equal(app.manager.monacoReady, true)
  assert.equal(app.pendingTimers(), 0)
})

test('fallback polling is bounded when the editor never arrives', async () => {
  const app = runtime()
  const ready = app.manager._waitForMonaco({ timeoutMs: 125, pollIntervalMs: 50 })
  app.advance(125)
  await assert.rejects(ready, { code: 'MONACO_LOAD_TIMEOUT' })
  assert.equal(app.pendingTimers(), 0)
})

test('a loader that completes without a usable editor fails instead of reporting readiness', async () => {
  const app = runtime({ monacoReady: Promise.resolve(), monaco: {} })
  await assert.rejects(app.manager._waitForMonaco(), /editor no está disponible/)
  assert.equal(app.manager.monacoReady, false)
  assert.equal(app.pendingTimers(), 0)
})

function stubBuiltinThemes(manager) {
  const applied = []
  manager._registerMonacoThemes = () => {}
  manager._loadSavedTheme = async () => { manager.currentTheme = 'dark' }
  manager.applyTheme = theme => { applied.push(theme); return true }
  return applied
}

test('pending optional extension contributions do not hold essential theme readiness', async () => {
  const contributions = deferred()
  const app = runtime({
    monaco: monaco(),
    api: { getExtensionContributions: () => contributions.promise },
  })
  const applied = stubBuiltinThemes(app.manager)
  await app.manager.init()
  assert.deepEqual(applied, ['dark'])
  assert.equal(app.manager.monacoReady, true)
  let extensionsComplete = false
  app.manager.extensionThemesPromise.then(() => { extensionsComplete = true })
  await flushMicrotasks()
  assert.equal(extensionsComplete, false)
  contributions.resolve(null)
  await app.manager.extensionThemesPromise
  assert.equal(extensionsComplete, true)
  assert.deepEqual(app.events, ['themes:updated'])
  assert.equal(app.pendingTimers(), 0)
})

test('a failed essential initialization can be retried successfully', async () => {
  const app = runtime({ monaco: monaco() })
  stubBuiltinThemes(app.manager)
  app.manager._loadExtensionThemes = async () => {}
  let attempts = 0
  app.manager._waitForMonaco = async () => {
    if (++attempts === 1) throw new Error('download failed')
    app.manager.monacoReady = true
  }
  await assert.rejects(app.manager.init(), /download failed/)
  assert.equal(app.manager.initPromise, null)
  await app.manager.init()
  assert.equal(attempts, 2)
  assert.equal(app.manager.monacoReady, true)
})

test('an optional extension failure cannot reject the ready workbench', async () => {
  const app = runtime({ monaco: monaco() })
  stubBuiltinThemes(app.manager)
  app.manager._loadExtensionThemes = async () => { throw new Error('extension IPC failed') }
  await app.manager.init()
  await app.manager.extensionThemesPromise
  assert.equal(app.manager.monacoReady, true)
})
