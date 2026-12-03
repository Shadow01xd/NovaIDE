const CYCLE_DURATION = 2500
const MAX_FRAME_DELTA = 64
const DECODE_TIMEOUT = 15000
const JUNCTION_X = 676.695 / 1254
const JUNCTION_Y = 554.238 / 1254
const LAYERS = ['bodies', 'rim-first', 'rim-second', 'atmosphere', 'junction']
const CANONICAL_LIGHT = Object.freeze({
  rimFirst: 1, rimSecond: 1, atmosphere: 1, junction: 1, atmosphereScale: 1,
})

export function lightingAt(elapsedMs, reduced = false) {
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
  // Authored presentation: off -> on -> off -> on, then stay illuminated for
  // the handoff at exactly five visible seconds. This is not a free-running
  // wave whose final phase depends on download speed or the Windows setting.
  const stops = [[0, 0], [1250, 1], [2500, 0], [3750, 1], [5000, 1]]
  let pulse = 1
  if (elapsed <= 5000) {
    const index = stops.findIndex(([time]) => time >= elapsed)
    const [end, to] = stops[Math.max(1, index)]
    const [start, from] = stops[Math.max(0, index - 1)]
    const progress = (elapsed - start) / (end - start)
    pulse = from + (to - from) * (1 - Math.cos(progress * Math.PI)) / 2
  } else {
    // If the IDE is still initializing, continue breathing from the lit state.
    pulse = (1 + Math.cos((elapsed - 5000) / CYCLE_DURATION * Math.PI * 2)) / 2
  }
  return {
    rimFirst: pulse,
    rimSecond: pulse,
    atmosphere: pulse,
    junction: pulse,
    // Reduced motion keeps the required luminous breathing, without expansion.
    atmosphereScale: reduced ? 1 : 1 + .035 * pulse,
  }
}

export function createPlanetLightRenderer({
  canvas, reflectionCanvas, host,
  isPresented = () => true,
  onFirstFrame = () => {},
  onError = () => {},
  reducedMotion = () => false,
}) {
  const context = canvas.getContext('2d', { alpha: true, desynchronized: true })
  const reflectionContext = reflectionCanvas.getContext('2d', { alpha: true, desynchronized: true })
  if (!context || !reflectionContext) throw new Error('No se pudo iniciar la iluminación del logotipo.')

  const assets = new Map(), pendingDecodes = new Set(), waiters = new Set()
  let frame = null, observer = null, lastTimestamp = null, effectiveMs = 0
  let disposed = false, failed = false, manuallyPaused = false, assetsLoaded = false
  let firstFrameNotified = false, readySettled = false, mode = 'breathing'
  let currentLight = lightingAt(0, reducedMotion()), stabilization = null
  let resolveReady, rejectReady
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  ready.catch(() => {})

  function decodeBitmap(url) {
    return new Promise((resolve, reject) => {
      const image = new Image()
      let settled = false, timeout = null
      const finish = (error, bitmap) => {
        if (settled) {
          bitmap?.close?.()
          return
        }
        settled = true
        clearTimeout(timeout)
        pendingDecodes.delete(cancel)
        image.onload = null
        image.onerror = null
        if (error) reject(error)
        else resolve(bitmap)
      }
      const cancel = () => finish(new Error(`Se canceló la textura ${url}.`))
      const decode = async () => {
        try {
          if (typeof image.decode === 'function') await image.decode()
          if (settled) return
          const bitmap = await createImageBitmap(image)
          finish(null, bitmap)
        } catch (error) { finish(error) }
      }
      pendingDecodes.add(cancel)
      image.decoding = 'async'
      image.onerror = () => finish(new Error(`No se pudo cargar la textura ${url}.`))
      if (typeof image.decode !== 'function') image.onload = decode
      timeout = setTimeout(() => finish(new Error(`La textura ${url} no respondió.`)), DECODE_TIMEOUT)
      image.src = url
      if (typeof image.decode === 'function') void decode()
    })
  }

  function settleWaiters(success) {
    for (const waiter of waiters) {
      if (!success || effectiveMs >= waiter.target) {
        waiters.delete(waiter)
        waiter.resolve(success)
      }
    }
  }
  function stopFrame() {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    lastTimestamp = null
  }
  function releaseResources() {
    stopFrame()
    observer?.disconnect()
    observer = null
    document.removeEventListener('visibilitychange', onVisibility)
    for (const cancel of [...pendingDecodes]) cancel()
    for (const bitmap of assets.values()) bitmap.close?.()
    assets.clear()
    reflectionCanvas.width = 0
    reflectionCanvas.height = 0
    settleWaiters(false)
    stabilization?.resolve(false)
    stabilization = null
  }
  function fail(error) {
    if (disposed || failed) return
    failed = true
    releaseResources()
    if (!readySettled) {
      readySettled = true
      rejectReady(error)
    }
    try { onError(error) } catch (handlerError) {
      console.error('[PlanetLight] Error handling renderer failure:', handlerError)
    }
  }

  function resize() {
    const bounds = host.getBoundingClientRect()
    if (!(bounds.width > 0 && bounds.height > 0)) return false
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1))
    const width = Math.max(1, Math.ceil(bounds.width * dpr))
    const height = Math.max(1, Math.ceil(bounds.height * dpr))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    if (reflectionCanvas.width !== width || reflectionCanvas.height !== height) {
      reflectionCanvas.width = width
      reflectionCanvas.height = height
    }
    return true
  }
  function draw(light) {
    const width = canvas.width, height = canvas.height
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.globalAlpha = 1
    context.globalCompositeOperation = 'source-over'
    context.clearRect(0, 0, width, height)
    // Bodies never change alpha, scale, position, or their texture geometry.
    context.drawImage(assets.get('bodies'), 0, 0, width, height)
    context.globalCompositeOperation = 'lighter'
    for (const [name, gain] of [
      ['rim-first', light.rimFirst], ['rim-second', light.rimSecond],
      ['atmosphere', light.atmosphere], ['junction', light.junction],
    ]) {
      context.globalAlpha = Math.max(0, Math.min(1, gain))
      if (name === 'atmosphere' && light.atmosphereScale !== 1) {
        context.save()
        context.translate(width * JUNCTION_X, height * JUNCTION_Y)
        context.scale(light.atmosphereScale, light.atmosphereScale)
        context.translate(-width * JUNCTION_X, -height * JUNCTION_Y)
        context.drawImage(assets.get(name), 0, 0, width, height)
        context.restore()
      } else context.drawImage(assets.get(name), 0, 0, width, height)
    }
    context.globalAlpha = 1
    context.globalCompositeOperation = 'source-over'
    reflectionContext.setTransform(1, 0, 0, 1, 0, 0)
    reflectionContext.globalAlpha = 1
    reflectionContext.globalCompositeOperation = 'source-over'
    reflectionContext.clearRect(0, 0, reflectionCanvas.width, reflectionCanvas.height)
    // CSS supplies the vertical inversion, compression, blur, and glass mask.
    reflectionContext.drawImage(canvas, 0, 0, reflectionCanvas.width, reflectionCanvas.height)
  }

  function scheduleFrame() {
    if (frame !== null || disposed || failed || manuallyPaused || document.hidden || !assetsLoaded || mode === 'stable') return
    frame = requestAnimationFrame(tick)
  }
  function tick(timestamp) {
    frame = null
    if (disposed || failed || manuallyPaused || document.hidden) {
      lastTimestamp = null
      return
    }
    try {
      if (!resize()) {
        lastTimestamp = null
        scheduleFrame()
        return
      }
      if (mode === 'stabilizing') {
        const delta = lastTimestamp === null ? 0 : Math.max(0, Math.min(MAX_FRAME_DELTA, timestamp - lastTimestamp))
        lastTimestamp = timestamp
        stabilization.elapsed += delta
        const progress = Math.min(1, stabilization.elapsed / stabilization.duration)
        const eased = progress * progress * (3 - 2 * progress)
        currentLight = Object.fromEntries(Object.keys(CANONICAL_LIGHT).map(key => [
          key, stabilization.start[key] + (CANONICAL_LIGHT[key] - stabilization.start[key]) * eased,
        ]))
        draw(currentLight)
        if (progress === 1) {
          mode = 'stable'
          const resolve = stabilization.resolve
          stabilization = null
          stopFrame()
          resolve(true)
          return
        }
      } else {
        const presented = firstFrameNotified && isPresented()
        if (!presented) {
          lastTimestamp = null
          currentLight = lightingAt(0, reducedMotion())
        } else if (lastTimestamp === null) {
          // Start from a real, fully visible composited frame. The next RAF
          // confirms this frame was presented before any cycle time accrues.
          lastTimestamp = timestamp
        } else {
          effectiveMs += Math.max(0, Math.min(MAX_FRAME_DELTA, timestamp - lastTimestamp))
          lastTimestamp = timestamp
          currentLight = lightingAt(effectiveMs, reducedMotion())
        }
        draw(currentLight)
        if (!firstFrameNotified) {
          firstFrameNotified = true
          const result = onFirstFrame()
          result?.catch?.(fail)
        } else if (presented && effectiveMs > 0) {
          if (!readySettled) {
            readySettled = true
            resolveReady(true)
          }
          settleWaiters(true)
        }
      }
      scheduleFrame()
    } catch (error) { fail(error) }
  }
  function onVisibility() {
    stopFrame()
    if (!document.hidden) scheduleFrame()
  }
  function pause() {
    manuallyPaused = true
    stopFrame()
  }
  function resume() {
    if (disposed || failed) return
    manuallyPaused = false
    lastTimestamp = null
    scheduleFrame()
  }
  function waitForCycles(count) {
    if (!Number.isFinite(count) || count < 0) return Promise.reject(new Error('El número de ciclos debe ser válido.'))
    if (disposed || failed || mode !== 'breathing') return Promise.resolve(false)
    const target = count * CYCLE_DURATION
    if (readySettled && effectiveMs >= target) return Promise.resolve(true)
    return new Promise(resolve => { waiters.add({ target, resolve }) })
  }
  async function stabilize(duration = 240) {
    if (disposed || failed) return false
    await ready
    if (disposed || failed) return false
    if (mode === 'stable') return true
    if (stabilization) return stabilization.promise
    settleWaiters(false)
    let resolve
    const promise = new Promise(done => { resolve = done })
    stabilization = {
      start: { ...currentLight }, duration: Math.max(1, duration), elapsed: 0, resolve, promise,
    }
    mode = 'stabilizing'
    lastTimestamp = null
    scheduleFrame()
    return promise
  }
  function dispose() {
    if (disposed) return
    disposed = true
    releaseResources()
    if (!readySettled) {
      readySettled = true
      resolveReady(false)
    }
  }
  function finishStatic(width, height) {
    if (disposed || failed) return false
    const original = assets.get('original')
    if (!original) throw new Error('El logotipo definitivo aún no está disponible.')
    if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) {
      throw new Error('El logotipo definitivo necesita dimensiones válidas.')
    }
    const dpr = Math.max(3, window.devicePixelRatio || 1)
    canvas.width = Math.max(1, Math.ceil(width * dpr))
    canvas.height = Math.max(1, Math.ceil(height * dpr))
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.globalAlpha = 1
    context.globalCompositeOperation = 'source-over'
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.drawImage(original, 0, 0, canvas.width, canvas.height)
    dispose()
    return true
  }

  document.addEventListener('visibilitychange', onVisibility)
  observer = new ResizeObserver(() => {
    if (disposed || failed || !assetsLoaded) return
    try { if (resize()) draw(currentLight) } catch (error) { fail(error) }
  })
  observer.observe(host)

  const base = `${import.meta.env.BASE_URL}branding/`
  const textures = [
    ...LAYERS.map(name => [name, `${base}layers/${name}.png`]),
    ['original', `${base}nvcode-mark.png`],
  ]
  Promise.all(textures.map(async ([name, url]) => {
    const bitmap = await decodeBitmap(url)
    if (disposed || failed) bitmap.close?.()
    else assets.set(name, bitmap)
  })).then(() => {
    if (disposed || failed) return
    assetsLoaded = true
    scheduleFrame()
  }, fail)

  return { ready, waitForCycles, stabilize, finishStatic, pause, resume, dispose }
}
