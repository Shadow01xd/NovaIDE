const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

class Events {
  constructor() { this.listeners = new Map() }
  addEventListener(type, callback, options = {}) {
    const listeners = this.listeners.get(type) || []
    listeners.push({ callback, once: options.once })
    this.listeners.set(type, listeners)
  }
  removeEventListener(type, callback) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item.callback !== callback))
  }
  dispatchEvent(event) {
    for (const item of [...this.listeners.get(event.type) || []]) {
      if (item.once) this.removeEventListener(event.type, item.callback)
      item.callback(event)
    }
  }
  listenerCount() { return [...this.listeners.values()].reduce((count, items) => count + items.length, 0) }
}

function runtime({ reduced = false, hidden = false, presented = true, cycled = true, stabilized = true } = {}) {
  const animations = [], observers = [], nodes = [], events = []
  const calls = []
  const gates = { presentation: deferred(), cycles: deferred(), stabilization: deferred() }
  if (presented) gates.presentation.resolve(true)
  if (cycled) gates.cycles.resolve(true)
  if (stabilized) gates.stabilization.resolve(true)
  const timers = new Map()
  let now = 100, reloads = 0, nextTimer = 0
  const advance = ms => {
    const targetTime = now + ms
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= targetTime).sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) break
      now = next[1].at
      timers.delete(next[0])
      next[1].callback()
    }
    now = targetTime
  }
  const style = () => ({ removeProperty(key) { delete this[key] } })
  function animation(element, frames = [], options = {}) {
    const completion = deferred()
    const item = {
      element, frames, options, finished: completion.promise,
      cancelled: false, paused: false, currentTime: 0,
      finish: completion.resolve,
      get playState() { return this.cancelled ? 'idle' : this.paused ? 'paused' : 'running' },
      cancel() { this.cancelled = true; completion.reject(new Error('Animation cancelled')) },
      pause() { this.paused = true }, play() { this.paused = false },
      effect: {
        setKeyframes(value) { item.frames = value },
        updateTiming(value) { Object.assign(item.options, value) },
      },
    }
    item.finished.catch(() => {})
    animations.push(item)
    return item
  }
  class Node extends Events {
    constructor(tag, className = '', id = '') {
      super()
      Object.assign(this, { tag, className, id, children: [], parentNode: null, style: style(), dataset: {}, attributes: new Map() })
      this.rect = { left: 0, top: 0, width: 32, height: 32 }
      this.classList = {
        add: value => { if (!this.matches('.' + value)) this.className += ' ' + value },
        remove: value => { this.className = this.className.split(/\s+/).filter(name => name !== value).join(' ') },
        contains: value => this.matches('.' + value),
      }
      nodes.push(this)
    }
    matches(selector) {
      if (selector[0] === '.') return this.className.split(/\s+/).includes(selector.slice(1))
      if (selector[0] === '#') return this.id === selector.slice(1)
      return this.tag === selector
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...child.matches(selector) ? [child] : [], ...child.querySelectorAll(selector)])
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
    append(...children) { for (const child of children) { child.remove(); child.parentNode = this; this.children.push(child) } }
    prepend(child) { child.remove(); child.parentNode = this; this.children.unshift(child) }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this)
      this.parentNode = null
    }
    replaceWith(child) {
      const parent = this.parentNode
      child.remove()
      const index = parent.children.indexOf(this)
      parent.children.splice(index, 1, child)
      this.parentNode = null
      child.parentNode = parent
    }
    get isConnected() { return this === root || Boolean(this.parentNode?.isConnected) }
    setAttribute(key, value) { this.attributes.set(key, value) }
    getAttribute(key) { return this.attributes.get(key) ?? null }
    removeAttribute(key) {
      this.attributes.delete(key)
      if (key === 'id') this.id = ''
      if (key === 'style') this.style = style()
      if (key.startsWith('data-')) delete this.dataset[key.slice(5)]
    }
    getBoundingClientRect() { return { ...this.rect } }
    animate(frames, options) { return animation(this, frames, options) }
    getAnimations({ subtree } = {}) {
      const children = subtree ? this.querySelectorAll('*') : []
      return animations.filter(item => !item.cancelled && (item.element === this || children.includes(item.element)))
    }
    focus() { document.activeElement = this }
    set innerHTML(value) {
      this.html = value
      if (value.includes('<button')) this.append(new Node('button'))
    }
  }
  // Support subtree animation lookup without teaching the tests any CSS rules.
  const originalMatches = Node.prototype.matches
  Node.prototype.matches = function(selector) { return selector === '*' || originalMatches.call(this, selector) }
  const root = new Node('html'), body = new Node('body'), app = new Node('div', '', 'app')
  root.dataset.startup = 'loading'
  root.append(body)
  body.append(app)
  app.inert = true
  app.setAttribute('aria-hidden', 'true')
  const target = new Node('div', 'workbench-brand-slot', 'workbench-brand-slot')
  const placeholder = new Node('img', 'workbench-brand-mark')
  const wordmark = new Node('span', 'workbench-wordmark')
  target.rect = { left: 19.5, top: 8.25, width: 32, height: 32 }
  target.append(placeholder)
  app.append(target, wordmark)
  const overlay = new Node('div', 'startup', 'startup')
  const backdrop = new Node('div', 'startup-backdrop'), scene = new Node('div', 'startup-scene')
  const planet = new Node('div', 'startup-planet'), reflection = new Node('div', 'startup-reflection')
  const mark = new Node('canvas', 'startup-mark', 'startup-mark')
  mark.width = mark.height = 1254
  mark.rect = { left: 402.5, top: 119.25, width: 612, height: 612 }
  const reflectionCanvas = new Node('canvas')
  planet.append(mark)
  reflection.append(reflectionCanvas)
  scene.append(planet, reflection)
  overlay.append(backdrop, scene)
  body.append(overlay)
  const preference = new Events()
  preference.matches = reduced
  const window = new Events(), document = new Events()
  let rendererOptions
  function firstFrame() {
    rendererOptions.onFirstFrame()
    return animations.at(-1)
  }
  const engine = {
    ready: gates.presentation.promise,
    waitForCycles(count) { calls.push({ name: 'waitForCycles', count }); return gates.cycles.promise },
    stabilize(duration) { calls.push({ name: 'stabilize', duration }); return gates.stabilization.promise },
    finishStatic(width, height) { calls.push({ name: 'finishStatic', width, height }); mark.width = width; mark.height = height },
    pause() { calls.push({ name: 'pause' }) },
    resume() { calls.push({ name: 'resume' }) },
    dispose() {
      calls.push({ name: 'dispose' })
      gates.presentation.resolve(false)
      gates.cycles.resolve(false)
      gates.stabilization.resolve(false)
    },
  }
  document.hidden = hidden
  document.documentElement = root
  document.getElementById = id => root.querySelector('#' + id)
  document.querySelector = selector => root.querySelector(selector)
  document.createElement = tag => new Node(tag)
  const dispatch = document.dispatchEvent.bind(document)
  document.dispatchEvent = event => { events.push(event.type); dispatch(event) }
  const context = {
    window, document, matchMedia: () => preference,
    createPlanetLightRenderer(options) {
      rendererOptions = options
      calls.push({ name: 'create', options })
      if (presented) firstFrame().finish()
      return engine
    },
    getComputedStyle: element => ({
      opacity: element.style.opacity ?? (element === scene ? '.42' : element === reflection ? '.3' : '1'),
      transform: element.computedTransform || element.style.transform || 'none',
    }),
    performance: { now: () => now },
    setTimeout(callback, delay) {
      const id = ++nextTimer
      timers.set(id, { at: now + delay, callback })
      return id
    },
    clearTimeout: id => timers.delete(id),
    location: { reload: () => reloads++ },
    console: { error() {} },
    CustomEvent: class { constructor(type) { this.type = type } },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this) }
      observe(node) { this.node = node }
      disconnect() { this.disconnected = true }
    },
  }
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/startup.js'), 'utf8')
    .replace(/^import .*$/gm, '').replace(/^export /gm, '')
  vm.runInNewContext(source + '\nthis.api = { createStartup, flightTransform }', context)
  const startup = context.api.createStartup()
  return {
    ...context.api, startup, root, app, target, placeholder, wordmark, overlay, planet, reflection, mark, reflectionCanvas,
    document, window, preference, animations, observers, events, nodes,
    engine, gates, calls, firstFrame, rendererOptions, callsFor: name => calls.filter(call => call.name === name),
    reloads: () => reloads,
    advance,
    pendingTimers: () => timers.size,
    flight: () => animations.find(item => item.frames[0]?.transform),
    visibility(value) { document.hidden = value; document.dispatchEvent({ type: 'visibilitychange' }) },
  }
}

function assertClean(app) {
  assert.equal(app.window.listenerCount(), 0)
  assert.equal(app.document.listenerCount(), 0)
  assert.equal(app.preference.listenerCount(), 0)
  assert.ok(app.observers.every(observer => observer.disconnected))
  assert.equal(app.animations.filter(animation => !animation.cancelled).length, 0)
  assert.equal(app.pendingTimers(), 0)
  assert.equal(app.callsFor('dispose').length, 1, 'The layer renderer must release its resources exactly once')
}

test('the light engine starts before IDE readiness and presents the first complete canvas before counting cycles', async () => {
  const app = runtime({ presented: false, cycled: false })
  assert.equal(app.callsFor('create').length, 1)
  assert.equal(app.startup.ready, app.engine.ready)
  assert.equal(app.rendererOptions.canvas, app.mark)
  assert.equal(app.rendererOptions.reflectionCanvas, app.reflectionCanvas)
  assert.equal(app.rendererOptions.host, app.planet)
  assert.equal(app.rendererOptions.isPresented(), false)
  const arrival = app.firstFrame()
  assert.equal(arrival.options.duration, 300)
  assert.equal(app.rendererOptions.isPresented(), false)
  arrival.finish()
  await flush()
  assert.equal(app.rendererOptions.isPresented(), true)
  app.gates.presentation.resolve(true)
  app.gates.cycles.resolve(true)
  await app.startup.ready
  assert.equal(app.flight(), undefined, 'Completing the renderer cannot bypass IDE initialization')
  assert.equal(app.app.inert, true)
  const ready = app.startup.reveal()
  await flush()
  assert.ok(app.flight())
  app.flight().finish()
  await ready
  assertClean(app)
})

test('an early ready IDE waits for renderer presentation and two effective lighting cycles exactly once', async () => {
  const app = runtime({ presented: false, cycled: false })
  const ready = app.startup.reveal(), repeated = app.startup.reveal()
  await flush()
  assert.equal(app.flight(), undefined)
  assert.equal(app.callsFor('waitForCycles').length, 0)
  app.advance(60000)
  await flush()
  assert.equal(app.flight(), undefined, 'Wall time before visible rendering cannot satisfy the light-cycle gate')
  app.firstFrame().finish()
  app.gates.presentation.resolve(true)
  await flush()
  assert.equal(app.callsFor('waitForCycles').length, 1)
  assert.equal(app.callsFor('waitForCycles')[0].count, 2)
  assert.equal(app.overlay.dataset.phase, 'loading')
  assert.equal(app.app.inert, true)
  app.gates.cycles.resolve(true)
  await flush()
  assert.equal(app.flight().options.duration, 1000)
  assert.equal(app.pendingTimers(), 0, 'The controller must use effective renderer cycles rather than its own wall-clock timer')
  app.flight().finish()
  await Promise.all([ready, repeated])
  assert.equal(app.events.filter(type => type === 'nvcode:ready').length, 1)
  assertClean(app)
})

test('completed cycles do not bypass delayed renderer presentation or IDE readiness', async () => {
  const app = runtime({ presented: false })
  await flush()
  assert.equal(app.flight(), undefined)
  const ready = app.startup.reveal()
  app.advance(20000)
  await flush()
  assert.equal(app.flight(), undefined)
  app.firstFrame().finish()
  app.gates.presentation.resolve(true)
  await flush()
  assert.ok(app.flight())
  app.flight().finish()
  await ready
  assertClean(app)
})

test('the IDE stays hidden until lighting reaches its fully lit handoff before the full canvas flight', async () => {
  const app = runtime({ stabilized: false })
  const ready = app.startup.reveal()
  await flush()
  assert.equal(app.callsFor('stabilize').length, 1)
  assert.equal(app.callsFor('stabilize')[0].duration, 240)
  assert.equal(app.flight(), undefined, 'Travel cannot begin before the planets are fully lit')
  assert.equal(app.overlay.dataset.phase, 'loading')
  assert.equal(app.root.dataset.startup, 'loading')
  assert.equal(app.app.inert, true)
  assert.equal(app.app.getAttribute('aria-hidden'), 'true')
  app.advance(10000)
  await flush()
  assert.equal(app.flight(), undefined, 'Wall time cannot bypass the fully lit handoff')
  app.gates.stabilization.resolve(true)
  await flush()
  assert.ok(app.flight())
  assert.equal(app.overlay.dataset.phase, 'revealing')
  assert.equal(app.flight().options.duration, 1000)
  app.flight().finish()
  await ready
  assertClean(app)
})

for (const gate of ['presentation', 'cycles', 'stabilization']) {
  for (const action of ['fail', 'dispose', 'pagehide']) {
    test(`${action} cancels a pending ${gate} gate and later rendering cannot restart travel`, async () => {
      const option = gate === 'presentation' ? 'presented' : gate === 'cycles' ? 'cycled' : 'stabilized'
      const app = runtime({ [option]: false })
      const ready = app.startup.reveal()
      let settled = false
      ready.then(() => { settled = true })
      await flush()
      if (action === 'pagehide') app.window.dispatchEvent({ type: 'pagehide' })
      else if (action === 'fail') app.startup.fail(new Error('Essential initialization failed'))
      else app.startup.dispose()
      await flush()
      assert.equal(settled, true, 'Cancellation must settle the pending reveal')
      app.gates.presentation.resolve(true)
      app.gates.cycles.resolve(true)
      app.gates.stabilization.resolve(true)
      await ready
      assert.equal(app.flight(), undefined)
      assert.equal(app.events.includes('nvcode:ready'), false)
      if (action === 'fail') assert.equal(app.overlay.dataset.phase, 'error')
      assertClean(app)
    })
  }
}

test('the exact canvas travels to toolbar bounds and becomes the permanent 32px logo once', async () => {
  const app = runtime()
  const ready = app.startup.reveal(), duplicate = app.startup.reveal()
  await flush()
  const flight = app.flight()
  assert.equal(app.mark.tag, 'canvas')
  assert.equal(app.mark.parentNode, app.planet)
  assert.equal(app.planet.parentNode, app.overlay)
  assert.equal(app.placeholder.parentNode, app.target)
  assert.equal(app.target.children.includes(app.mark), false)
  assert.match(flight.frames[0].transform, /translate3d\(402\.5px, 119\.25px, 0\) scale\(1\)/)
  assert.equal(flight.frames[1].transform, `translate3d(19.5px, 8.25px, 0) scale(${32 / 612})`)
  assert.equal(flight.options.duration, 1000)
  assert.equal(app.callsFor('finishStatic').length, 0)
  flight.finish()
  await Promise.all([ready, duplicate])
  assert.equal(app.target.children.length, 1)
  assert.equal(app.target.children[0], app.mark)
  assert.equal(app.mark.className, 'workbench-brand-mark')
  assert.equal(app.mark.id, '')
  assert.equal(app.mark.width, 32)
  assert.equal(app.mark.height, 32)
  assert.equal(app.callsFor('finishStatic').length, 1)
  assert.equal(app.callsFor('finishStatic')[0].width, 32)
  assert.equal(app.callsFor('finishStatic')[0].height, 32)
  assert.equal(app.placeholder.isConnected, false)
  assert.equal(app.overlay.isConnected, false)
  assert.equal(app.app.inert, false)
  assert.equal(app.app.getAttribute('aria-hidden'), null)
  assert.equal(app.root.dataset.startup, undefined)
  assert.deepEqual(app.events, ['nvcode:ready'])
  assert.ok(app.calls.findIndex(call => call.name === 'finishStatic') < app.calls.findIndex(call => call.name === 'dispose'))
  assertClean(app)
})

test('resizing consumes only WAAPI animation time and repeated retargets retain uniform scale', async () => {
  const app = runtime()
  const ready = app.startup.reveal()
  await flush()
  const flight = app.flight()
  app.advance(9000)
  flight.currentTime = 300
  flight.element.computedTransform = 'matrix(.7, 0, 0, .7, 280, 80)'
  app.target.rect = { left: 30.25, top: 14.5, width: 40, height: 40 }
  app.window.dispatchEvent({ type: 'resize' })
  assert.equal(flight.frames[0].transform, flight.element.computedTransform)
  assert.equal(flight.frames[1].transform, `translate3d(30.25px, 14.5px, 0) scale(${40 / 612})`)
  assert.equal(flight.options.duration, 700)
  assert.equal(flight.currentTime, 0)
  app.observers[0].callback()
  assert.equal(flight.options.duration, 700, 'An unchanged destination must not consume the segment twice')
  flight.currentTime = 200
  app.target.rect.left = 44
  app.observers[0].callback()
  assert.equal(flight.options.duration, 500)
  assert.equal(flight.currentTime, 0)
  flight.finish()
  await ready
  assert.equal(app.callsFor('finishStatic')[0].width, 40)
  assertClean(app)
})

test('the reflection fades from its rendered brightness during the positional flight', async () => {
  const app = runtime()
  app.reflection.style.opacity = '.4'
  const ready = app.startup.reveal()
  await flush()
  const fade = app.animations.find(animation => animation.element === app.reflection)
  assert.equal(Number(fade.frames[0].opacity), .4)
  assert.equal(Number(fade.frames.at(-1).opacity), 0)
  assert.equal(fade.options.duration, 260)
  app.flight().finish()
  await ready
  assertClean(app)
})

test('reduced motion retains two lighting cycles and the full 1000ms positional flight', async () => {
  const app = runtime({ reduced: true, cycled: false })
  await flush()
  const arrival = app.animations.find(animation => animation.element.className === 'startup-scene')
  assert.equal(arrival.options.duration, 120)
  assert.equal(app.rendererOptions.reducedMotion(), true)
  const ready = app.startup.reveal()
  await flush()
  assert.equal(app.flight(), undefined)
  assert.equal(app.callsFor('waitForCycles')[0].count, 2)
  app.gates.cycles.resolve(true)
  await flush()
  assert.equal(app.flight().options.duration, 1000)
  assert.equal(app.animations.some(animation => animation.element === app.overlay), false, 'An overlay fade cannot replace the required shared-element journey')
  app.flight().finish()
  await ready
  assert.equal(app.target.children[0], app.mark)
  assertClean(app)
})

test('changing reduced motion during travel cannot bypass the remaining shared-element flight', async () => {
  const app = runtime()
  const ready = app.startup.reveal()
  await flush()
  const flight = app.flight()
  flight.currentTime = 400
  app.preference.matches = true
  app.preference.dispatchEvent({ type: 'change' })
  await flush()
  assert.equal(app.rendererOptions.reducedMotion(), true)
  assert.equal(app.mark.parentNode, app.planet)
  assert.equal(flight.cancelled, false)
  assert.equal(app.events.includes('nvcode:ready'), false)
  flight.finish()
  await ready
  assertClean(app)
})

test('a hidden document waits to reveal and resumes the same paused flight without jumping', async () => {
  const app = runtime({ hidden: true })
  const ready = app.startup.reveal()
  await flush()
  assert.equal(app.flight(), undefined)
  assert.equal(app.overlay.dataset.phase, 'loading')
  app.visibility(false)
  await flush()
  const flight = app.flight()
  assert.ok(flight)
  flight.currentTime = 400
  app.visibility(true)
  assert.equal(flight.paused, true)
  assert.equal(app.callsFor('pause').length, 1)
  app.advance(60000)
  app.target.rect.left = 28
  app.window.dispatchEvent({ type: 'resize' })
  assert.equal(flight.options.duration, 600, 'Hidden wall time must not consume visible travel')
  app.visibility(false)
  await flush()
  assert.equal(app.flight(), flight)
  assert.equal(flight.paused, false)
  assert.equal(app.callsFor('resume').length, 2)
  assert.equal(app.mark.parentNode, app.planet)
  assert.equal(app.events.includes('nvcode:ready'), false)
  flight.finish()
  await ready
  assert.equal(app.target.children[0], app.mark)
  assertClean(app)
})

test('page disposal interrupts travel without publishing readiness or flattening a permanent logo', async () => {
  const app = runtime()
  const ready = app.startup.reveal()
  await flush()
  app.window.dispatchEvent({ type: 'pagehide' })
  await ready
  assert.equal(app.target.children[0], app.placeholder)
  assert.equal(app.callsFor('finishStatic').length, 0)
  assert.equal(app.events.includes('nvcode:ready'), false)
  assertClean(app)
})

test('failure during travel keeps one usable recovery screen and releases the layer renderer', async () => {
  const app = runtime()
  const ready = app.startup.reveal()
  await flush()
  app.startup.fail(new Error('Essential service failed'))
  app.startup.fail(new Error('Duplicate failure'))
  await ready
  assert.equal(app.overlay.isConnected, true)
  assert.equal(app.overlay.dataset.phase, 'error')
  assert.equal(app.mark.parentNode, app.planet)
  assert.equal(app.mark.className, 'startup-mark')
  assert.equal(app.target.children[0], app.placeholder)
  assert.equal(app.app.inert, true)
  assert.equal(app.events.includes('nvcode:ready'), false)
  assert.equal(app.callsFor('finishStatic').length, 0)
  const recoveries = app.overlay.querySelectorAll('.startup-error')
  assert.equal(recoveries.length, 1)
  const retry = recoveries[0].querySelector('button')
  assert.equal(app.document.activeElement, retry)
  retry.dispatchEvent({ type: 'click' })
  assert.equal(app.reloads(), 1)
  assertClean(app)
})

test('failure while waiting for visibility settles reveal and does not resume the disposed engine', async () => {
  const app = runtime({ hidden: true })
  const ready = app.startup.reveal()
  await flush()
  app.startup.fail(new Error('Initialization failed'))
  await ready
  app.visibility(false)
  assert.equal(app.overlay.dataset.phase, 'error')
  assert.equal(app.flight(), undefined)
  assert.equal(app.callsFor('resume').length, 0)
  assertClean(app)
})

test('unmeasurable destination geometry rejects for recovery before creating a flight', async () => {
  const app = runtime()
  app.target.rect.width = 0
  await assert.rejects(app.startup.reveal(), /measurable/)
  app.startup.fail(new Error('Toolbar destination cannot be measured'))
  assert.equal(app.overlay.dataset.phase, 'error')
  assert.equal(app.flight(), undefined)
  assertClean(app)
})
