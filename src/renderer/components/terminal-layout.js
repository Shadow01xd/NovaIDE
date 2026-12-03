import { icon } from '../utils/icons.js'
import { animateLayoutChange } from '../utils/surface-motion.js'

// Keep a usable editor above the terminal without a fixed maximum pixel height.
export function getTerminalBounds(workbenchHeight, chromeHeight = 0, maximized = false) {
  const height = Number(workbenchHeight)
  const chrome = Number(chromeHeight)
  const available = Math.max(0, Math.floor(Number.isFinite(height) ? height : 0) - Math.max(0, Number.isFinite(chrome) ? chrome : 0))
  const min = Math.min(140, available)
  const editorReserve = Math.min(120, Math.max(0, available - min))
  return { min, max: Math.max(min, available - (maximized ? 0 : editorReserve)), available }
}

export function createTerminalLayout(container, workbench, state) {
  let normalHeight = Number(state.terminalHeight)
  if (!Number.isFinite(normalHeight) || normalHeight < 1) normalHeight = 220
  state.terminalHeight = normalHeight
  state.terminalMaximized = false
  container.classList.add('terminal-resizable')

  const handle = container.querySelector('#resize-terminal') || document.createElement('div')
  handle.id = 'resize-terminal'
  handle.className = 'resize-handle-vertical terminal-resize-handle'
  handle.tabIndex = 0
  handle.setAttribute('role', 'separator')
  handle.setAttribute('aria-orientation', 'horizontal')
  handle.setAttribute('aria-controls', container.id)
  handle.setAttribute('aria-label', 'Altura de la terminal')
  handle.title = 'Arrastra para ajustar · Flechas arriba/abajo · Doble clic para maximizar'
  handle.innerHTML = '<span class="terminal-resize-grip" aria-hidden="true"></span>'
  container.prepend(handle)

  let frame = 0
  let pendingHeight = null
  let drag = null
  let lastHeight = -1
  let lastMaximized = false
  let previousCursor = ''
  let previousUserSelect = ''

  const getLimits = (maximized = state.terminalMaximized) => {
    let chrome = 0
    for (const el of workbench.querySelectorAll(':scope > .ide-tabs, :scope > .editor-breadcrumb')) {
      if (!el.hidden) chrome += el.offsetHeight
    }
    return getTerminalBounds(workbench.clientHeight, chrome, maximized)
  }

  function update() {
    workbench.classList.toggle('terminal-maximized', container.style.display !== 'none' && state.terminalMaximized)
    const limits = getLimits()
    const height = state.terminalMaximized ? limits.max : Math.max(limits.min, Math.min(normalHeight, limits.max))
    container.style.height = height + 'px'
    handle.hidden = state.terminalMaximized
    handle.setAttribute('aria-valuemin', String(limits.min))
    handle.setAttribute('aria-valuemax', String(limits.max))
    handle.setAttribute('aria-valuenow', String(Math.round(height)))
    handle.setAttribute('aria-valuetext', `${Math.round(height)} píxeles`)

    const grow = container.querySelector('#btn-grow-term')
    const shrink = container.querySelector('#btn-shrink-term')
    const maximize = container.querySelector('#btn-maximize-term')
    if (grow) grow.disabled = state.terminalMaximized || height >= limits.max
    if (shrink) shrink.disabled = !state.terminalMaximized && height <= limits.min
    if (maximize) {
      const label = state.terminalMaximized ? 'Restaurar tamaño de terminal' : 'Maximizar terminal'
      maximize.title = label
      maximize.setAttribute('aria-label', label)
      maximize.setAttribute('aria-pressed', String(state.terminalMaximized))
      if (maximize.dataset.maximized !== String(state.terminalMaximized)) {
        maximize.innerHTML = icon(state.terminalMaximized ? 'restore' : 'maximize', 15)
        maximize.dataset.maximized = String(state.terminalMaximized)
      }
    }
    if (height !== lastHeight || state.terminalMaximized !== lastMaximized) {
      lastHeight = height
      lastMaximized = state.terminalMaximized
      state.emit('terminalLayoutChanged', { height, maximized: state.terminalMaximized, ...limits })
    }
  }

  function leaveMaximized() {
    state.terminalMaximized = false
    workbench.classList.remove('terminal-maximized')
  }

  function setHeight(height) {
    leaveMaximized()
    const limits = getLimits(false)
    normalHeight = Math.max(limits.min, Math.min(Number(height) || limits.min, limits.max))
    state.terminalHeight = normalHeight
    update()
  }

  function scheduleHeight(height) {
    pendingHeight = height
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      if (pendingHeight !== null) {
        const height = pendingHeight
        pendingHeight = null
        setHeight(height)
      }
    })
  }

  function finishDrag() {
    if (!drag) return
    const pointerId = drag.pointerId
    drag = null
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    if (pendingHeight !== null) {
      const height = pendingHeight
      pendingHeight = null
      setHeight(height)
    }
    if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId)
    document.body.classList.remove('is-resizing-terminal')
    document.body.style.cursor = previousCursor
    document.body.style.userSelect = previousUserSelect
  }

  function toggleMaximize() {
    finishDrag()
    animateLayoutChange(workbench, () => {
      state.terminalMaximized = !state.terminalMaximized
      workbench.classList.toggle('terminal-maximized', state.terminalMaximized)
      update()
    })
    if (state.terminalMaximized && document.activeElement === handle) container.querySelector('#btn-maximize-term')?.focus()
  }

  function adjust(delta) {
    if (state.terminalMaximized) {
      leaveMaximized()
      update()
    }
    setHeight(container.offsetHeight + delta)
  }

  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || state.terminalMaximized) return
    event.preventDefault()
    finishDrag()
    previousCursor = document.body.style.cursor
    previousUserSelect = document.body.style.userSelect
    drag = { pointerId: event.pointerId, y: event.clientY, height: container.offsetHeight }
    handle.setPointerCapture(event.pointerId)
    document.body.classList.add('is-resizing-terminal')
    document.body.style.cursor = 'ns-resize'
    document.body.style.userSelect = 'none'
    handle.focus({ preventScroll: true })
  })
  handle.addEventListener('pointermove', (event) => {
    if (drag && event.pointerId === drag.pointerId) scheduleHeight(drag.height + drag.y - event.clientY)
  })
  const finishPointerDrag = (event) => { if (drag?.pointerId === event.pointerId) finishDrag() }
  handle.addEventListener('pointerup', finishPointerDrag)
  handle.addEventListener('pointercancel', finishPointerDrag)
  handle.addEventListener('lostpointercapture', finishPointerDrag)
  handle.addEventListener('dblclick', toggleMaximize)
  handle.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 64 : 24
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      adjust(event.key === 'ArrowUp' ? step : -step)
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const limits = getLimits(false)
      setHeight(event.key === 'Home' ? limits.min : limits.max)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      toggleMaximize()
    } else if (event.key === 'Escape') {
      finishDrag()
    }
  })

  state.on('terminalResizeRequested', ({ action }) => {
    if (action === 'grow') adjust(64)
    if (action === 'shrink') adjust(-64)
    if (action === 'maximize') toggleMaximize()
  })
  state.on('terminalLayoutRefresh', update)
  const resizeObserver = new ResizeObserver(() => {
    // ResizeObserver callbacks can share a frame with pointer resizing.
    if (!drag) update()
  })
  resizeObserver.observe(workbench)
  window.addEventListener('blur', finishDrag)
  document.addEventListener('visibilitychange', () => { if (document.hidden) finishDrag() })
  update()
  return { handle, update, setHeight, adjust, toggleMaximize, cancelDrag: finishDrag, getLimits }
}
