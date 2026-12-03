const running = new WeakMap()
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function animateSurface(element, kind = 'view') {
  if (element?.dataset.surfaceState) return
  if (!element?.isConnected || !element.animate || document.hidden || reducedMotion()) return
  running.get(element)?.cancel()
  const from = kind === 'panel' ? { opacity: .55, transform: 'translateX(5px)' }
    : kind === 'message' ? { opacity: .45, transform: 'translateY(5px)' }
      : { opacity: .65, transform: 'translateY(3px)' }
  const animation = element.animate([from, { opacity: 1, transform: 'none' }], {
    duration: kind === 'panel' ? 220 : 170,
    easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
  })
  running.set(element, animation)
  animation.finished.then(() => {
    if (running.get(element) === animation) running.delete(element)
  }).catch(() => {})
  return animation
}

export function initializeWorkbenchMotion(state) {
  const observers = []
  const pending = new Map()
  const seenTabs = new Set()
  let frame = 0
  const queue = (element, kind = 'view') => {
    if (!element || document.hidden) return
    pending.set(element, kind)
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      const entries = [...pending]
      pending.clear()
      for (const [element, preset] of entries) animateSurface(element, preset)
    })
  }
  const watchChildren = (element, callback, subtree = false) => {
    if (!element) return
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) if (node.nodeType === 1) callback(node, record.target)
      }
    })
    observer.observe(element, { childList: true, subtree })
    observers.push(observer)
  }

  watchChildren(document.body, node => {
    if (node.matches('.fm-modal-overlay')) queue(node.querySelector('.fm-modal'), 'message')
    else if (node.matches('.context-menu,.fm-context-menu,.theme-selector-popup,.preview-url-popup,.fm-toast')) queue(node)
  })
  watchChildren(document.getElementById('tabs'), node => {
    if (node.matches('.tab') && !seenTabs.has(node.dataset.path)) {
      seenTabs.add(node.dataset.path)
      queue(node)
    }
  })
  watchChildren(document.getElementById('ai-messages'), node => {
    if (node.matches('.ai-msg,.ai-welcome,.ai-confirm-card')) queue(node, 'message')
  })
  watchChildren(document.getElementById('fm-tree-container'), node => queue(node))
  watchChildren(document.getElementById('ext-store-host'), (node, target) => {
    if (target.matches('.extensions-grid')) queue(target)
    else if (node.matches('.extension-store,.empty-state')) queue(node)
  }, true)

  // Observe only panel roots. Observing Monaco's subtree/styles would wake on every caret paint.
  const displays = new WeakMap()
  const panelObserver = new MutationObserver(records => {
    for (const { target } of records) {
      const display = target.style.display
      if (display === displays.get(target)) continue
      displays.set(target, display)
      if (display !== 'none' && !target.dataset.surfaceState) queue(target, target.matches('.ide-sidebar,.ide-ai,.ide-terminal') ? 'panel' : 'view')
    }
  })
  for (const element of document.querySelectorAll('.ide-sidebar,.ide-ai,.ide-terminal,.sidebar-panel,.ai-chat-view,.ai-history-view,.history-timeline')) {
    displays.set(element, element.style.display)
    panelObserver.observe(element, { attributes: true, attributeFilter: ['style'] })
  }
  observers.push(panelObserver)

  const updateTiming = timing => {
    const rate = Number(timing?.refreshRate)
    if (!Number.isFinite(rate) || rate <= 0) return
    state.displayTiming = timing
    document.documentElement.dataset.refreshRate = String(rate)
    document.documentElement.style.setProperty('--display-frame-ms', `${1000 / rate}ms`)
    state.emit('displayTimingChanged', timing)
  }
  const unsubscribe = window.api.onDisplayTiming?.(updateTiming)
  window.api.getDisplayTiming?.().then(updateTiming).catch(() => {})
  const clearPending = () => {
    document.documentElement.dataset.appHidden = String(document.hidden)
    if (!document.hidden) return
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    pending.clear()
  }
  document.addEventListener('visibilitychange', clearPending)
  clearPending()
  return () => {
    observers.forEach(observer => observer.disconnect())
    unsubscribe?.()
    document.removeEventListener('visibilitychange', clearPending)
    if (frame) cancelAnimationFrame(frame)
    pending.clear()
  }
}
