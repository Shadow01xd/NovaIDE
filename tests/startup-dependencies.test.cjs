const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const MONACO_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.45.0/min/vs'
const TERMINAL = 'https://unpkg.com/xterm@5.3.0/lib/xterm.js'
const FIT = 'https://unpkg.com/xterm-addon-fit@0.8.0/lib/xterm-addon-fit.js'
const WEBLINKS = 'https://unpkg.com/xterm-addon-web-links@0.9.0/lib/xterm-addon-web-links.js'
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }

function runtime() {
  let now = 0, nextTimer = 0
  const timers = new Map(), elements = [], modules = [], warnings = []
  const window = {}
  const document = {
    createElement(tag) {
      return { tag, dataset: {}, removed: false, remove() { this.removed = true } }
    },
    head: { appendChild: element => elements.push(element) },
    querySelectorAll: () => elements.filter(element => element.tag === 'script' && !element.removed),
  }
  const context = {
    window, document, AbortController,
    console: { warn: (...args) => warnings.push(args) },
    setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, { at: now + delay, fn }); return id },
    clearTimeout: id => timers.delete(id),
  }
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/startup-dependencies.js'), 'utf8')
    .replace(/^export /gm, '')
  vm.runInNewContext(source + '\nthis.load = loadStartupDependencies', context)
  const resource = url => {
    const element = elements.find(element => (element.src || element.href) === url)
    assert.ok(element, `Expected resource ${url}`)
    return element
  }
  return {
    window, document, elements, modules, warnings, load: context.load, resource,
    pendingTimers: () => timers.size,
    complete: url => resource(url).onload?.(),
    fail: url => resource(url).onerror?.(),
    installAMD() {
      window.define = { amd: {} }
      window.require = (ids, resolve, reject) => modules.push({ id: ids[0], resolve, reject })
      window.require.config = options => { this.configuration = options }
      this.complete(`${MONACO_BASE}/loader.min.js`)
    },
    module(id) {
      const requested = modules.find(module => module.id === id)
      assert.ok(requested, `Expected module ${id}`)
      return requested
    },
    advance(ms) {
      const target = now + ms
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        now = next[1].at
        timers.delete(next[0])
        next[1].fn()
      }
      now = target
    },
  }
}

async function completeMonaco(app) {
  app.installAMD()
  await flush()
  app.complete(`${MONACO_BASE}/editor/editor.main.min.css`)
  app.window.monaco = { editor: { create() {}, defineTheme() {} } }
  app.module('vs/editor/editor.main').resolve()
  return app.window.monacoReady
}

test('startup publishes readiness synchronously and requests external scripts asynchronously', () => {
  const app = runtime()
  const ready = app.load()
  assert.equal(ready, app.window.monacoReady)
  assert.equal(typeof app.window.terminalReady.then, 'function')
  assert.equal(app.load(), ready)
  assert.equal(app.elements.length, 5)
  assert.ok(app.elements.filter(element => element.tag === 'script').every(element => element.async))
})

test('essential readiness waits for Monaco and its CSS while optional libraries remain pending', async () => {
  const app = runtime()
  app.load()
  app.installAMD()
  await flush()
  let ready = false
  app.window.monacoReady.then(() => { ready = true })
  app.window.monaco = { editor: { create() {} } }
  app.module('vs/editor/editor.main').resolve()
  await flush()
  assert.equal(ready, false)
  app.complete(`${MONACO_BASE}/editor/editor.main.min.css`)
  assert.equal(await app.window.monacoReady, app.window.monaco)
  assert.equal(ready, true)
  assert.ok(app.module(TERMINAL))
  assert.equal(app.modules.some(module => module.id === FIT), false)
})

test('AMD xterm exports become globals and addons are requested only after the core is ready', async () => {
  const app = runtime()
  app.load()
  await completeMonaco(app)
  const Terminal = function Terminal() {}
  app.module(TERMINAL).resolve({ Terminal })
  await flush()
  assert.equal(app.window.Terminal, Terminal)
  const fit = { FitAddon: function FitAddon() {} }
  const links = { WebLinksAddon: function WebLinksAddon() {} }
  app.module(FIT).resolve(fit)
  app.module(WEBLINKS).resolve(links)
  app.complete('https://unpkg.com/xterm@5.3.0/css/xterm.css')
  assert.equal(await app.window.terminalReady, Terminal)
  assert.equal(app.window.FitAddon, fit)
  assert.equal(app.window.WebLinksAddon, links)
})

test('optional terminal failure is handled and cannot reject the ready editor', async () => {
  const app = runtime()
  app.load()
  await completeMonaco(app)
  app.module(TERMINAL).reject(new Error('xterm download failed'))
  await assert.rejects(app.window.terminalReady, /No se pudo cargar/)
  assert.equal(await app.window.monacoReady, app.window.monaco)
  assert.equal(app.warnings.length, 1)
})

test('Monaco download failure removes its pending resources and exposes a rejected recovery promise', async () => {
  const app = runtime()
  app.load()
  app.fail(`${MONACO_BASE}/loader.min.js`)
  await assert.rejects(app.window.monacoReady, /No se pudo descargar/)
  assert.equal(app.resource(`${MONACO_BASE}/loader.min.js`).removed, true)
  assert.equal(app.resource(`${MONACO_BASE}/editor/editor.main.min.css`).removed, true)
  assert.equal(app.resource(`${MONACO_BASE}/loader.min.js`).onload, null)
  assert.equal(app.resource(`${MONACO_BASE}/editor/editor.main.min.css`).onerror, null)
})

test('a stalled AMD editor is bounded by the same 15 second startup deadline', async () => {
  const app = runtime()
  app.load()
  app.installAMD()
  await flush()
  app.complete(`${MONACO_BASE}/editor/editor.main.min.css`)
  app.complete('https://unpkg.com/xterm@5.3.0/css/xterm.css')
  app.complete('https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js')
  app.complete('https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css')
  // Finish the optional terminal as well, so the remaining deadline belongs
  // exclusively to essential Monaco initialization.
  app.module(TERMINAL).resolve({ Terminal: function Terminal() {} })
  await flush()
  app.module(FIT).resolve({ FitAddon: function FitAddon() {} })
  app.module(WEBLINKS).resolve({ WebLinksAddon: function WebLinksAddon() {} })
  await app.window.terminalReady
  app.advance(14999)
  let settled = false
  app.window.monacoReady.catch(() => { settled = true })
  await flush()
  assert.equal(settled, false)
  app.advance(1)
  await assert.rejects(app.window.monacoReady, /No se pudo cargar/)
  assert.equal(app.pendingTimers(), 0)
})

test('a failed optional highlight resource is removed without delaying editor readiness', async () => {
  const app = runtime()
  app.load()
  const url = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js'
  app.fail(url)
  await completeMonaco(app)
  assert.equal(app.resource(url).removed, true)
  assert.equal(app.warnings.length, 1)
})
