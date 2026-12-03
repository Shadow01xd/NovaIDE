const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function canvas(name) {
  const frames = [], stack = []
  let scale = 1
  const context = {
    globalAlpha: 1, globalCompositeOperation: 'source-over', frames,
    setTransform() { scale = 1 },
    clearRect() { frames.push({ draws: [] }) },
    drawImage(image, ...rectangle) {
      if (this.failure) throw this.failure
      frames.at(-1).draws.push({ image, rectangle, alpha: this.globalAlpha, blend: this.globalCompositeOperation, scale })
    },
    save() { stack.push({ scale, alpha: this.globalAlpha, blend: this.globalCompositeOperation }) },
    restore() { const saved = stack.pop(); scale = saved.scale; this.globalAlpha = saved.alpha; this.globalCompositeOperation = saved.blend },
    translate() {}, scale(value) { scale *= value },
  }
  return { name, width: 1254, height: 1254, context, getContext: () => context }
}

function runtime({ hidden = false, presented = true, holdBitmaps = false, dpr = 3 } = {}) {
  let now = 0, nextId = 0, firstFrames = 0
  const frames = new Map(), timers = new Map(), listeners = new Map()
  const images = [], bitmaps = [], bitmapRequests = [], observers = [], errors = []
  const main = canvas('main'), reflection = canvas('reflection')
  const host = { bounds: { width: 400, height: 400 }, getBoundingClientRect() { return this.bounds } }
  const state = { presented, reduced: false }
  const document = {
    hidden,
    addEventListener(type, callback) { listeners.set(type, callback) },
    removeEventListener(type, callback) { if (listeners.get(type) === callback) listeners.delete(type) },
  }
  const context = {
    window: { devicePixelRatio: dpr }, document,
    Image: class {
      constructor() { this.decoded = deferred(); images.push(this) }
      decode() { return this.decoded.promise }
    },
    createImageBitmap(image) {
      const bitmap = { name: image.src.split('/').at(-1).replace('.png', ''), closed: 0, close() { this.closed++ } }
      bitmaps.push(bitmap)
      if (!holdBitmaps) return Promise.resolve(bitmap)
      const pending = deferred()
      bitmapRequests.push({ bitmap, pending })
      return pending.promise
    },
    requestAnimationFrame(callback) { const id = ++nextId; frames.set(id, callback); return id },
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout(callback, delay) { const id = ++nextId; timers.set(id, { at: now + delay, callback }); return id },
    clearTimeout: id => timers.delete(id),
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this) }
      observe(node) { this.node = node }
      disconnect() { this.disconnected = true }
    },
  }
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/planet-light-renderer.js'), 'utf8')
    .replace(/^export /gm, '').replace(/import\.meta\.env\.BASE_URL/g, "'./'")
  vm.runInNewContext(source + '\nthis.api = { lightingAt, createPlanetLightRenderer }', context)
  const renderer = context.api.createPlanetLightRenderer({
    canvas: main, reflectionCanvas: reflection, host,
    isPresented: () => state.presented,
    reducedMotion: () => state.reduced,
    onFirstFrame: () => { firstFrames++ },
    onError: error => errors.push(error),
  })
  const advance = ms => {
    const target = now + ms
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) break
      now = next[1].at
      timers.delete(next[0])
      next[1].callback()
    }
    now = target
  }
  const frame = (delta = 10) => {
    advance(delta)
    const callbacks = [...frames.values()]
    frames.clear()
    callbacks.forEach(callback => callback(now))
  }
  return {
    ...context.api, renderer, main, reflection, host, state, images, bitmaps, bitmapRequests, observers, errors,
    advance, frame,
    frames(count, delta = 10) { for (let index = 0; index < count; index++) frame(delta) },
    pendingFrames: () => frames.size,
    pendingTimers: () => timers.size,
    listenerCount: () => listeners.size,
    firstFrames: () => firstFrames,
    visibility(value) { document.hidden = value; listeners.get('visibilitychange')?.() },
    async decodeAll() { images.forEach(image => image.decoded.resolve()); await flush() },
    async start() { await this.decodeAll(); frame(0); frame(0) },
  }
}

function latestLights(app) {
  return app.main.context.frames.at(-1).draws.filter(draw => draw.image.name !== 'bodies')
}
function assertReleased(app) {
  assert.equal(app.pendingFrames(), 0)
  assert.equal(app.pendingTimers(), 0)
  assert.equal(app.listenerCount(), 0)
  assert.ok(app.observers.every(observer => observer.disconnected))
  assert.equal(app.reflection.width, 0)
  assert.equal(app.reflection.height, 0)
}

test('the authored five-second presentation starts dark, breathes twice, and hands off fully illuminated', () => {
  const app = runtime()
  for (const [time, expected] of [[0, 0], [625, .5], [1250, 1], [1875, .5], [2500, 0], [3125, .5], [3750, 1], [4375, 1], [5000, 1]]) {
    const light = app.lightingAt(time)
    for (const key of ['rimFirst', 'rimSecond', 'atmosphere', 'junction']) {
      assert.ok(Math.abs(light[key] - expected) < 1e-10, `${key} at ${time}ms`)
    }
  }
  assert.equal(app.lightingAt(5000).atmosphereScale, 1.035)
  assert.equal(app.lightingAt(5000, true).atmosphereScale, 1)
  assert.equal(app.lightingAt(1250, true).junction, 1)
  app.renderer.dispose()
})

test('a slow IDE keeps breathing after the five-second authored segment, starting from the lit phase', () => {
  const app = runtime()
  for (const [time, expected] of [[5000, 1], [5625, .5], [6250, 0], [6875, .5], [7500, 1]]) {
    assert.ok(Math.abs(app.lightingAt(time).junction - expected) < 1e-10)
  }
  app.renderer.dispose()
})

test('readiness and effective time wait for decoded textures and fully presented frames', async () => {
  const app = runtime({ presented: false })
  let ready = false
  app.renderer.ready.then(value => { ready = value })
  app.advance(10000)
  app.frames(10)
  assert.equal(app.main.context.frames.length, 0)
  await app.decodeAll()
  app.frame()
  assert.equal(app.firstFrames(), 1)
  assert.equal(ready, false)
  app.frames(100)
  await flush()
  assert.equal(ready, false)
  assert.ok(latestLights(app).every(draw => draw.alpha === 0))
  app.state.presented = true
  app.frame()
  await flush()
  assert.equal(ready, false)
  app.frame()
  assert.equal(await app.renderer.ready, true)
  assert.equal(app.firstFrames(), 1)
  app.renderer.dispose()
  assertReleased(app)
})

test('five effective seconds are required even when initialization is already ready', async () => {
  const app = runtime()
  const cycles = app.renderer.waitForCycles(2)
  let completed = false
  cycles.then(value => { completed = value })
  await app.start()
  app.frames(499)
  await flush()
  assert.equal(completed, false)
  app.frame()
  assert.equal(await cycles, true)
  assert.ok(latestLights(app).every(draw => draw.alpha === 1))
  assert.equal(app.pendingFrames(), 1)
  app.frames(125)
  assert.ok(latestLights(app).every(draw => draw.alpha === 0))
  app.renderer.dispose()
  assertReleased(app)
})

test('hidden time is excluded and resuming does not turn the hidden interval into a lighting jump', async () => {
  const app = runtime()
  const cycles = app.renderer.waitForCycles(2)
  let completed = false
  cycles.then(value => { completed = value })
  await app.start()
  app.frames(200)
  const before = latestLights(app).map(draw => draw.alpha)
  app.visibility(true)
  assert.equal(app.pendingFrames(), 0)
  app.advance(60000)
  await flush()
  assert.equal(completed, false)
  app.visibility(false)
  app.frame(0)
  assert.deepEqual(latestLights(app).map(draw => draw.alpha), before)
  app.frames(299)
  await flush()
  assert.equal(completed, false)
  app.frame()
  assert.equal(await cycles, true)
  app.renderer.dispose()
  assertReleased(app)
})

test('a long renderer stall cannot skip the required visible illumination sequence', async () => {
  const app = runtime()
  const cycles = app.renderer.waitForCycles(2)
  let completed = false
  cycles.then(value => { completed = value })
  await app.start()
  app.frame(10000)
  app.frames(493)
  await flush()
  assert.equal(completed, false)
  app.frame(6)
  assert.equal(await cycles, true)
  app.renderer.dispose()
  assertReleased(app)
})

test('initially hidden startup does not draw or consume any effective lighting time', async () => {
  const app = runtime({ hidden: true })
  await app.decodeAll()
  app.advance(60000)
  assert.equal(app.pendingFrames(), 0)
  assert.equal(app.main.context.frames.length, 0)
  app.visibility(false)
  app.frame(0)
  assert.ok(latestLights(app).every(draw => draw.alpha === 0))
  assert.equal(app.firstFrames(), 1)
  app.renderer.dispose()
  assertReleased(app)
})

test('bodies keep fixed alpha and geometry while independent additive layers and their reflection brighten', async () => {
  const app = runtime()
  await app.start()
  const dark = app.main.context.frames.at(-1)
  app.frames(125)
  const bright = app.main.context.frames.at(-1)
  assert.equal(app.main.width, 800)
  assert.equal(app.main.height, 800)
  assert.deepEqual(bright.draws.map(draw => draw.image.name), ['bodies', 'rim-first', 'rim-second', 'atmosphere', 'junction'])
  for (const body of [dark.draws[0], bright.draws[0]]) {
    assert.equal(body.alpha, 1)
    assert.equal(body.scale, 1)
    assert.equal(body.blend, 'source-over')
    assert.deepEqual(body.rectangle, [0, 0, 800, 800])
  }
  assert.ok(dark.draws.slice(1).every(draw => draw.alpha === 0))
  assert.ok(bright.draws.slice(1).every(draw => draw.alpha === 1 && draw.blend === 'lighter'))
  assert.equal(bright.draws.find(draw => draw.image.name === 'atmosphere').scale, 1.035)
  assert.equal(bright.draws.find(draw => draw.image.name === 'rim-first').scale, 1)
  assert.equal(app.reflection.context.frames.at(-1).draws[0].image, app.main)
  app.renderer.dispose()
  assertReleased(app)
})

test('stabilization ends fully illuminated, stops frames, and finalizes the original texture in the same canvas', async () => {
  const app = runtime()
  await app.start()
  app.frames(625)
  assert.ok(latestLights(app).every(draw => draw.alpha === 0))
  const stable = app.renderer.stabilize(240)
  await flush()
  app.frame(0)
  app.frames(24)
  assert.equal(await stable, true)
  assert.ok(latestLights(app).every(draw => draw.alpha === 1))
  assert.equal(app.main.context.frames.at(-1).draws.find(draw => draw.image.name === 'atmosphere').scale, 1)
  assert.equal(app.pendingFrames(), 0)
  const sharedCanvas = app.main
  assert.equal(app.renderer.finishStatic(32, 32), true)
  assert.equal(app.main, sharedCanvas)
  assert.equal(app.main.width, 96)
  assert.equal(app.main.height, 96)
  const final = app.main.context.frames.at(-1).draws
  assert.equal(final.length, 1)
  assert.equal(final[0].image.name, 'nvcode-mark')
  assert.equal(final[0].alpha, 1)
  assert.equal(final[0].blend, 'source-over')
  assert.ok(app.bitmaps.every(bitmap => bitmap.closed === 1))
  assertReleased(app)
  app.renderer.dispose()
  assert.equal(app.renderer.finishStatic(32, 32), false)
  assert.ok(app.bitmaps.every(bitmap => bitmap.closed === 1))
})

test('closing before decoding settles ready, cycles, and stabilization without keeping resources alive', async () => {
  const app = runtime()
  const cycles = app.renderer.waitForCycles(2)
  const stable = app.renderer.stabilize(240)
  const width = app.main.width, height = app.main.height
  app.renderer.dispose()
  assert.equal(await app.renderer.ready, false)
  assert.equal(await cycles, false)
  assert.equal(await stable, false)
  assert.equal(app.main.width, width)
  assert.equal(app.main.height, height)
  assertReleased(app)
})

test('disposal interrupts stabilization and releases all decoded bitmap and reflection memory', async () => {
  const app = runtime()
  await app.start()
  app.frame()
  await app.renderer.ready
  const stable = app.renderer.stabilize(240)
  await flush()
  app.frame(0)
  app.frames(10)
  app.renderer.dispose()
  assert.equal(await stable, false)
  assert.ok(app.bitmaps.every(bitmap => bitmap.closed === 1))
  assertReleased(app)
})

test('decode failure rejects readiness and closes an in-flight bitmap even when it arrives after cleanup', async () => {
  const app = runtime({ holdBitmaps: true })
  const cycles = app.renderer.waitForCycles(2)
  app.images[0].decoded.resolve()
  await flush()
  assert.equal(app.bitmapRequests.length, 1)
  app.images[1].decoded.reject(new Error('Damaged lighting texture'))
  await assert.rejects(app.renderer.ready, /Damaged lighting texture/)
  assert.equal(await cycles, false)
  const late = app.bitmapRequests[0]
  late.pending.resolve(late.bitmap)
  await flush()
  assert.equal(late.bitmap.closed, 1)
  assertReleased(app)
})

test('a stalled image decode fails within its deadline and releases every startup resource', async () => {
  const app = runtime()
  app.advance(15000)
  await assert.rejects(app.renderer.ready, /no respondió/)
  assertReleased(app)
})

test('a drawing failure after readiness notifies startup recovery exactly once and cleans up', async () => {
  const app = runtime()
  await app.start()
  app.frame()
  assert.equal(await app.renderer.ready, true)
  const cycles = app.renderer.waitForCycles(2)
  const error = new Error('Graphics context lost during initialization')
  app.main.context.failure = error
  app.frame()
  assert.equal(await cycles, false)
  assert.deepEqual(app.errors, [error])
  assert.ok(app.bitmaps.every(bitmap => bitmap.closed === 1))
  assertReleased(app)
  app.observers[0].callback()
  app.renderer.resume()
  app.frame()
  app.renderer.dispose()
  assert.deepEqual(app.errors, [error])
})
