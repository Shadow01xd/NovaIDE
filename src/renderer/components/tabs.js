// src/renderer/components/tabs.js
import { fileIcon } from '../utils/icons.js'
import { setSurfaceVisible, removeSurface } from '../utils/surface-motion.js'

function getBaseName(filePath) {
  return filePath?.replace(/\\/g, '/').split('/').pop() || 'Sin título'
}

export function createTabs(container, state) {
  container.setAttribute('role', 'tablist')
  container.setAttribute('aria-label', 'Archivos abiertos')
  function render() {
    const existing = new Map([...container.querySelectorAll('.tab')].map(el => [el.dataset.path, el]))
    container.querySelector('.tabs-empty')?.remove()
    state.openTabs.forEach(tab => {
      const previous = existing.get(tab.path)
      if (previous && previous._tabData === tab) {
        existing.delete(tab.path)
        previous.className = `tab${tab.path === state.currentFile ? ' active' : ''}${tab.saved ? '' : ' dirty'}`
        previous.setAttribute('aria-selected', String(tab.path === state.currentFile))
        previous.setAttribute('aria-label', `${getBaseName(tab.path)}${tab.saved ? '' : ', sin guardar'}`)
        previous.tabIndex = tab.path === state.currentFile ? 0 : -1
        setSurfaceVisible(previous, true, { display: 'flex', distance: 5 })
        return
      }
      const el = document.createElement('div')
      el._tabData = tab
      el.className = `tab${tab.path === state.currentFile ? ' active' : ''}${tab.saved ? '' : ' dirty'}`
      el.dataset.path = tab.path
      el.setAttribute('role', 'tab')
      el.setAttribute('aria-selected', String(tab.path === state.currentFile))
      el.setAttribute('aria-label', `${getBaseName(tab.path)}${tab.saved ? '' : ', sin guardar'}`)
      el.tabIndex = tab.path === state.currentFile ? 0 : -1
      el.title = tab.path

      const icon = document.createElement('span')
      icon.className = 'tab-icon'
      icon.innerHTML = fileIcon(tab.path)

      const name = document.createElement('span')
      name.className = 'tab-name'
      name.textContent = getBaseName(tab.path)

      const dot = document.createElement('span')
      dot.className = 'tab-dirty-dot'
      dot.setAttribute('aria-hidden', 'true')

      const close = document.createElement('button')
      close.className = 'tab-close'
      close.innerHTML = '<svg class="ui-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>'
      close.title = 'Cerrar'
      close.setAttribute('aria-label', `Cerrar ${getBaseName(tab.path)}`)
      close.type = 'button'

      el.append(icon, name, dot, close)

      el.addEventListener('click', async (e) => {
        if (e.target === close || close.contains(e.target)) return
        if (tab.path === state.currentFile) return
        // Cargar contenido si no está en memoria
        if (!tab.content) {
          tab.content = await window.api.readFile(tab.path)
        }
        state.openFile(tab.path, tab.content)
      })

      close.addEventListener('click', async (e) => {
        e.stopPropagation()
        if (!tab.saved) {
          const ok = confirm(`¿Cerrar "${getBaseName(tab.path)}" sin guardar?`)
          if (!ok) return
        }
        state.closeTab(tab.path)
      })

      el.addEventListener('keydown', async (e) => {
        if (e.target !== el) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          el.click()
        } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
          e.preventDefault()
          const current = state.openTabs.findIndex(t => t.path === tab.path)
          const index = e.key === 'Home' ? 0 : e.key === 'End' ? state.openTabs.length - 1 : (current + (e.key === 'ArrowLeft' ? -1 : 1) + state.openTabs.length) % state.openTabs.length
          const next = state.openTabs[index]
          if (!next.content) next.content = await window.api.readFile(next.path)
          state.openFile(next.path, next.content)
          container.querySelector('[aria-selected="true"]')?.focus()
        }
      })

      // Ctrl+W para cerrar tab activo
      container.appendChild(el)
      setSurfaceVisible(el, true, { display: 'flex', distance: 5 })
    })

    for (const old of existing.values()) removeSurface(old, { distance: 5 })

    if (state.openTabs.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'tabs-empty'
      empty.textContent = 'Inicio'
      container.appendChild(empty)
      setSurfaceVisible(empty, true, { display: 'flex', distance: 5 })
    }
  }

  state.on('tabsChanged', render)

  // Ctrl+W
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'w') {
      e.preventDefault()
      if (state.currentFile) state.closeTab(state.currentFile)
    }
    // Ctrl+Tab — siguiente tab
    if ((e.ctrlKey || e.metaKey) && e.key === 'Tab') {
      e.preventDefault()
      const idx = state.openTabs.findIndex(t => t.path === state.currentFile)
      const next = state.openTabs[(idx + (e.shiftKey ? -1 : 1) + state.openTabs.length) % state.openTabs.length]
      if (next) state.openFile(next.path, next.content)
    }
  })

  render()
}
