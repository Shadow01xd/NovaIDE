// Visibility is logical immediately; layout removal waits for the exit to finish.
// A later request cancels the old owner, so delayed callbacks cannot hide a reopened UI.
const surfaces = new WeakMap()
const layoutAnimations = new WeakMap()
const groups = new WeakMap()
const reduceMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
const canAnimate = element => element.isConnected && element.animate && !document.hidden && !reduceMotion()

export function isSurfaceVisible(element) {
  if (!element) return false
  return surfaces.get(element)?.visible ?? (!element.hidden && getComputedStyle(element).display !== 'none')
}

export function animateLayoutChange(container, mutate) {
  if (!container || !canAnimate(container)) return mutate()
  const before = new Map([...container.children].filter(el => el.getBoundingClientRect).map(el => [el, el.getBoundingClientRect()]))
  const result = mutate()
  for (const [element, rect] of before) {
    if (!element.isConnected || !element.animate || element.style.display === 'none') continue
    const next = element.getBoundingClientRect()
    const x = rect.x - next.x, y = rect.y - next.y
    if ((!x && !y) || !rect.width || !next.width) continue
    layoutAnimations.get(element)?.cancel()
    const base = getComputedStyle(element).transform
    const transform = base === 'none' ? '' : base
    const animation = element.animate([
      { transform: `translate(${x}px, ${y}px) ${transform}`.trim() },
      { transform: base },
    ], { duration: 200, easing: 'cubic-bezier(.16,1,.3,1)' })
    layoutAnimations.set(element, animation)
    animation.finished.then(() => { if (layoutAnimations.get(element) === animation) layoutAnimations.delete(element) }).catch(() => {})
  }
  return result
}

export function setSurfaceVisible(element, visible, options = {}) {
  if (!element) return Promise.resolve(false)
  visible = !!visible
  const previous = surfaces.get(element)
  if (previous?.visible === visible && !options.force) return previous.promise

  // Read the currently painted pose before cancelling an interrupted animation.
  const painted = getComputedStyle(element)
  const current = { opacity: painted.opacity, transform: painted.transform }
  previous?.animation?.cancel()
  previous?.resolve?.(false)
  let baseTransform = previous?.baseTransform ?? current.transform
  const baseOpacity = previous?.baseOpacity ?? (Number(current.opacity) || 1)
  const record = {
    visible, baseTransform, baseOpacity,
    originalInert: previous?.originalInert ?? !!element.inert,
    originalAria: previous ? previous.originalAria : element.getAttribute('aria-hidden'),
    animation: null, resolve: null, done: false,
  }
  record.promise = new Promise(resolve => { record.resolve = resolve })
  surfaces.set(element, record)
  element.dataset.surfaceState = visible ? 'open' : 'closed'
  element.dataset.motionPhase = visible ? 'entering' : 'exiting'
  // The underlying transform may change at a responsive breakpoint while closed.
  baseTransform = getComputedStyle(element).transform
  record.baseTransform = baseTransform
  const accessibility = () => {
    element.inert = visible ? record.originalInert : true
    if (!visible) element.setAttribute('aria-hidden', 'true')
    else if (record.originalAria === null) element.removeAttribute('aria-hidden')
    else element.setAttribute('aria-hidden', record.originalAria)
  }
  accessibility()
  const finish = () => {
    if (surfaces.get(element) !== record || record.done) return
    record.done = true
    if (!visible) element.style.display = 'none'
    element.dataset.motionPhase = 'idle'
    record.animation?.cancel()
    record.animation = null
    record.resolve(true)
    if (!visible) options.onHidden?.()
  }
  record.finish = finish
  const wasHidden = element.hidden || painted.display === 'none'
  if (visible) {
    element.hidden = false
    element.style.display = options.display || previous?.display || 'block'
  }
  record.display = options.display || previous?.display || element.style.display || 'block'
  if (!canAnimate(element) || (!visible && wasHidden)) { finish(); return record.promise }

  const axis = options.axis || 'y', distance = options.distance ?? 10
  const shift = (options.direction ?? 1) * distance
  const base = baseTransform === 'none' ? '' : baseTransform
  const displaced = `translate${axis.toUpperCase()}(${shift}px) ${base}`.trim()
  const from = previous?.animation && !wasHidden ? current
    : visible ? { opacity: 0, transform: displaced } : { opacity: baseOpacity, transform: baseTransform }
  const to = visible ? { opacity: baseOpacity, transform: baseTransform } : { opacity: 0, transform: displaced }
  const animation = element.animate([from, to], {
    duration: options.duration ?? (visible ? 220 : 150),
    easing: visible ? 'cubic-bezier(.16,1,.3,1)' : 'cubic-bezier(.4,0,1,1)',
    fill: 'forwards',
  })
  record.animation = animation
  animation.finished.then(finish).catch(() => {})
  return record.promise
}

export function finishSurfaceMotion(element) {
  surfaces.get(element)?.finish?.()
}

export function removeSurface(element, options = {}) {
  return setSurfaceVisible(element, false, options).then(completed => {
    if (!completed || isSurfaceVisible(element)) return false
    if (element.isConnected) { element.remove(); options.onRemoved?.() }
    return true
  })
}

export function animateSurfaceEntry(element, options = {}) {
  return setSurfaceVisible(element, true, { ...options, force: true })
}

export function transitionSurfaceGroup(owner, elements, visibleElements, options = {}) {
  const generation = (groups.get(owner) || 0) + 1
  groups.set(owner, generation)
  const selected = new Set(visibleElements)
  const exits = elements.filter(element => !selected.has(element)).map(element => setSurfaceVisible(element, false, options))
  return Promise.all(exits).then(() => {
    if (groups.get(owner) !== generation) return false
    return Promise.all(visibleElements.map(element => setSurfaceVisible(element, true, { ...options, display: options.displayFor?.(element) || options.display }))).then(() => groups.get(owner) === generation)
  })
}
