import { createPlanetLightRenderer } from './planet-light-renderer.js'

const PRESENTATION_SEGMENTS = 2
const FLIGHT_DURATION = 1000
const EASING = 'cubic-bezier(.22, .8, .2, 1)'

export function flightTransform(first, last) {
  if (![first.width, first.height, last.width, last.height].every(value => value > 0 && Number.isFinite(value))) {
    throw new Error('The startup logo needs measurable source and destination rectangles.')
  }
  return `translate3d(${last.left}px, ${last.top}px, 0) scale(${last.width / first.width})`
}

export function createStartup() {
  const root = document.documentElement
  const overlay = document.getElementById('startup')
  const app = document.getElementById('app')
  const mark = document.getElementById('startup-mark')
  const scene = overlay.querySelector('.startup-scene')
  const planet = overlay.querySelector('.startup-planet')
  const reflection = overlay.querySelector('.startup-reflection')
  const preference = matchMedia('(prefers-reduced-motion: reduce)')
  const animations = new Set()
  let phase = 'loading', flight = null, first = null, target = null
  let resizeObserver = null, disposed = false, revealPromise = null
  let resolveVisibility = null, destination = '', flightDuration = FLIGHT_DURATION
  overlay.dataset.phase = phase

  const renderer = createPlanetLightRenderer({
    canvas: mark,
    reflectionCanvas: reflection.querySelector('canvas'),
    host: planet,
    reducedMotion: () => preference.matches,
    isPresented: () => scene.style.opacity === '1',
    onError: fail,
    onFirstFrame() {
      if (disposed || phase !== 'loading') return
      const arrival = animate(scene, [{ opacity: 0 }, { opacity: 1 }], {
        duration: preference.matches ? 120 : 300, easing: EASING,
      })
      arrival.finished.then(() => {
        if (disposed || phase !== 'loading') return
        scene.style.opacity = '1'
        arrival.cancel()
        animations.delete(arrival)
      }).catch(() => {})
    },
  })

  function animate(element, frames, options) {
    const animation = element.animate(frames, { fill: 'both', ...options })
    animations.add(animation)
    animation.finished.catch(() => {})
    return animation
  }
  function clearResources() {
    renderer.dispose()
    resizeObserver?.disconnect()
    resizeObserver = null
    window.removeEventListener('resize', retarget)
    window.removeEventListener('pagehide', dispose)
    document.removeEventListener('visibilitychange', onVisibility)
    for (const animation of animations) animation.cancel()
    animations.clear()
    for (const animation of overlay.getAnimations({ subtree: true })) animation.cancel()
  }
  function finish() {
    if (disposed || phase !== 'revealing') return
    phase = 'complete'
    const last = target.getBoundingClientRect()
    // This is the same canvas that rendered both planets and travelled over the
    // workbench. Flatten it once into its permanent, small static backing store.
    renderer.finishStatic(last.width, last.height)
    const placeholder = target.querySelector('.workbench-brand-mark')
    mark.removeAttribute('id')
    mark.className = 'workbench-brand-mark'
    mark.removeAttribute('style')
    if (placeholder) placeholder.replaceWith(mark)
    else target.append(mark)
    root.removeAttribute('data-startup')
    app.inert = false
    app.removeAttribute('aria-hidden')
    clearResources()
    overlay.remove()
    document.dispatchEvent(new CustomEvent('nvcode:ready'))
  }
  function retarget() {
    if (phase !== 'revealing' || !flight || disposed) return
    const last = target.getBoundingClientRect()
    if (!last.width || !last.height) return
    const next = flightTransform(first, last)
    if (next === destination) return
    destination = next
    const transform = getComputedStyle(planet).transform
    // Use animation time, so a minimized window cannot consume the remaining
    // visible journey or force the logo to jump when a resize happens.
    flightDuration = Math.max(1, flightDuration - Number(flight.currentTime || 0))
    flight.effect.setKeyframes([{ transform }, { transform: destination }])
    flight.effect.updateTiming({ duration: flightDuration, easing: EASING })
    flight.currentTime = 0
  }
  function onVisibility() {
    for (const animation of overlay.getAnimations({ subtree: true })) {
      if (document.hidden) animation.pause()
      else animation.play()
    }
    if (document.hidden) renderer.pause()
    else {
      renderer.resume()
      resolveVisibility?.()
      resolveVisibility = null
    }
  }
  function dispose() {
    if (disposed) return
    disposed = true
    clearResources()
    resolveVisibility?.()
    resolveVisibility = null
  }
  async function reveal() {
    if (revealPromise) return revealPromise
    revealPromise = performReveal()
    return revealPromise
  }
  async function performReveal() {
    if (disposed || phase !== 'loading') return
    target = document.getElementById('workbench-brand-slot')
    if (!target) throw new Error('The toolbar logo destination is missing.')
    await renderer.ready
    if (disposed || phase !== 'loading') return
    // Run the authored five-second lighting sequence only while it is visible.
    // Internal IDE initialization has already been running independently.
    const completed = await renderer.waitForCycles(PRESENTATION_SEGMENTS)
    if (!completed || disposed || phase !== 'loading') return
    if (document.hidden) await new Promise(resolve => { resolveVisibility = resolve })
    if (disposed || phase !== 'loading') return
    // Enter from fully lit planets, including a slow initialization that ends
    // during a later breathing valley. Never start the flight with lights off.
    const illuminated = await renderer.stabilize(240)
    if (!illuminated || disposed || phase !== 'loading') return
    first = mark.getBoundingClientRect()
    destination = flightTransform(first, target.getBoundingClientRect())
    phase = 'revealing'
    overlay.dataset.phase = phase
    root.dataset.startup = 'revealing'
    planet.classList.add('startup-flight')
    Object.assign(planet.style, {
      inset: 'auto', top: '0px', left: '0px',
      width: first.width + 'px', height: first.height + 'px',
      transform: 'translate3d(' + first.left + 'px, ' + first.top + 'px, 0)',
    })
    overlay.append(planet)
    // The same lit canvas travels. Reduced motion still retains the explicitly
    // requested light sequence and continuity, with no atmospheric expansion.
    flight = animate(planet, [
      { transform: 'translate3d(' + first.left + 'px, ' + first.top + 'px, 0) scale(1)' },
      { transform: destination },
    ], { duration: FLIGHT_DURATION, easing: EASING })
    animate(reflection, [{ opacity: getComputedStyle(reflection).opacity }, { opacity: 0 }], { duration: 260, easing: 'ease-out' })
    animate(overlay.querySelector('.startup-backdrop'), [{ opacity: 1 }, { opacity: 0 }], { duration: FLIGHT_DURATION - 160, easing: EASING })
    const wordmark = document.querySelector('.workbench-wordmark')
    if (wordmark) {
      wordmark.style.visibility = 'visible'
      animate(wordmark, [{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: FLIGHT_DURATION - 220, easing: 'ease-out' })
    }
    window.addEventListener('resize', retarget)
    resizeObserver = new ResizeObserver(retarget)
    resizeObserver.observe(target)
    await flight.finished.catch(() => {})
    finish()
    wordmark?.style.removeProperty('visibility')
  }
  function fail(error) {
    if (disposed || phase === 'complete' || phase === 'error') return
    phase = 'error'
    overlay.dataset.phase = phase
    mark.className = 'startup-mark'
    mark.removeAttribute('style')
    planet.classList.remove('startup-flight')
    planet.removeAttribute('style')
    scene.prepend(planet)
    scene.style.opacity = '1'
    const recovery = document.createElement('div')
    recovery.className = 'startup-error'
    recovery.setAttribute('role', 'alert')
    recovery.innerHTML = '<h1>No se pudo abrir el editor</h1><p>Comprueba tu conexión y vuelve a intentarlo.</p><button type="button">Reintentar</button>'
    recovery.querySelector('button').addEventListener('click', () => location.reload(), { once: true })
    overlay.append(recovery)
    recovery.querySelector('button').focus()
    console.error('[Startup] Essential initialization:', error)
    resolveVisibility?.()
    resolveVisibility = null
    clearResources()
  }
  window.addEventListener('pagehide', dispose, { once: true })
  document.addEventListener('visibilitychange', onVisibility)
  return { ready: renderer.ready, reveal, fail, dispose }
}
