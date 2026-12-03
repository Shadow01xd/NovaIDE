const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

function runtime() {
  const environment = { reduced: false, hidden: false }
  const context = {
    window: { matchMedia: () => ({ matches: environment.reduced }) },
    document: { get hidden() { return environment.hidden } },
    getComputedStyle: element => ({ display: element.style.display || 'block', opacity: '1', transform: element.baseTransform || 'none' }),
  }
  const code = fs.readFileSync('src/renderer/utils/surface-motion.js', 'utf8').replace(/^export /gm, '')
  vm.runInNewContext(code + ';this.api={setSurfaceVisible,isSurfaceVisible,finishSurfaceMotion,removeSurface,transitionSurfaceGroup}', context)
  const element = (display = 'block') => {
    const attributes = new Map(), animations = []
    return {
      isConnected: true, hidden: false, inert: false, dataset: {}, style: { display }, animations,
      getAttribute: key => attributes.get(key) ?? null,
      setAttribute: (key, value) => attributes.set(key, value), removeAttribute: key => attributes.delete(key),
      remove() { this.isConnected = false },
      animate(frames, options) {
        let resolve, reject
        const finished = new Promise((a, b) => { resolve = a; reject = b })
        const animation = { frames, options, finished, finish: resolve, cancel: () => reject(new Error('cancelled')) }
        animations.push(animation)
        return animation
      },
    }
  }
  return { ...context.api, environment, element }
}

test('exit keeps layout until completion but logical visibility and accessibility close immediately', async () => {
  const api = runtime(), el = api.element()
  const exit = api.setSurfaceVisible(el, false)
  assert.equal(el.style.display, 'block')
  assert.equal(api.isSurfaceVisible(el), false)
  assert.equal(el.inert, true)
  assert.equal(el.getAttribute('aria-hidden'), 'true')
  assert.equal(el.dataset.motionPhase, 'exiting')
  el.animations.at(-1).finish()
  assert.equal(await exit, true)
  assert.equal(el.style.display, 'none')
  assert.equal(el.dataset.motionPhase, 'idle')
})

test('rapid close-open cancels stale exit and restores accessibility without delayed hiding', async () => {
  const api = runtime(), el = api.element()
  let hidden = 0
  const exit = api.setSurfaceVisible(el, false, { onHidden: () => hidden++ })
  const enter = api.setSurfaceVisible(el, true, { display: 'flex' })
  assert.equal(await exit, false)
  el.animations.at(-1).finish()
  assert.equal(await enter, true)
  assert.equal(el.style.display, 'flex')
  assert.equal(el.inert, false)
  assert.equal(el.getAttribute('aria-hidden'), null)
  assert.equal(hidden, 0)
})

test('reopening during removal retains the connected node and never runs stale removal callback', async () => {
  const api = runtime(), el = api.element()
  let removed = 0
  const removal = api.removeSurface(el, { onRemoved: () => removed++ })
  const reopen = api.setSurfaceVisible(el, true)
  el.animations.at(-1).finish()
  assert.equal(await removal, false)
  assert.equal(await reopen, true)
  assert.equal(el.isConnected, true)
  assert.equal(removed, 0)
})

test('unchanged targets deduplicate; immediate finish commits the winning request', async () => {
  const api = runtime(), el = api.element('none')
  const a = api.setSurfaceVisible(el, true, { display: 'flex' })
  assert.equal(api.setSurfaceVisible(el, true), a)
  assert.equal(el.animations.length, 1)
  api.finishSurfaceMotion(el)
  assert.equal(await a, true)
  assert.equal(el.style.display, 'flex')
})

test('reduced motion and hidden documents settle immediately without animations', async () => {
  const api = runtime(), el = api.element()
  api.environment.reduced = true
  assert.equal(await api.setSurfaceVisible(el, false), true)
  assert.equal(el.animations.length, 0)
  api.environment.reduced = false
  api.environment.hidden = true
  assert.equal(await api.setSurfaceVisible(el, true), true)
  assert.equal(el.style.display, 'block')
  assert.equal(el.animations.length, 0)
})

test('exit does not overwrite a baseline centering transform or opacity', async () => {
  const api = runtime(), el = api.element()
  el.baseTransform = 'matrix(1, 0, 0, 1, -200, 0)'
  const a = api.setSurfaceVisible(el, true)
  assert.equal(el.animations.at(-1).frames[1].transform, el.baseTransform)
  el.animations.at(-1).finish()
  await a
  assert.equal(el.style.transform, undefined)
  assert.equal(el.style.opacity, undefined)
})

test('rapid group switches cannot resurrect a stale internal view', async () => {
  const api = runtime(), owner = {}, a = api.element(), b = api.element('none'), c = api.element('none')
  const old = api.transitionSurfaceGroup(owner, [a,b,c], [b], { display: 'flex' })
  const latest = api.transitionSurfaceGroup(owner, [a,b,c], [c], { display: 'flex' })
  api.finishSurfaceMotion(a)
  await Promise.resolve(); await Promise.resolve()
  api.finishSurfaceMotion(c)
  assert.equal(await old, false)
  assert.equal(await latest, true)
  assert.equal(b.style.display, 'none')
  assert.equal(c.style.display, 'flex')
})
