import { icon } from '../utils/icons.js'
import { setSurfaceVisible, removeSurface, finishSurfaceMotion } from '../utils/surface-motion.js'

const menus = {
  file: [
    ['openFolder', 'Abrir carpeta…', 'Ctrl+Shift+O'],
    ['newFile', 'Nuevo archivo', 'Ctrl+N'],
    null,
    ['save', 'Guardar', 'Ctrl+S'],
    ['saveAs', 'Guardar como…', 'Ctrl+Shift+S'],
    null,
    ['quit', 'Salir', 'Alt+F4'],
  ],
  edit: [
    ['undo', 'Deshacer', 'Ctrl+Z'], ['redo', 'Rehacer', 'Ctrl+Shift+Z'],
    null,
    ['cut', 'Cortar', 'Ctrl+X'], ['copy', 'Copiar', 'Ctrl+C'], ['paste', 'Pegar', 'Ctrl+V'],
    null,
    ['selectAll', 'Seleccionar todo', 'Ctrl+A'],
  ],
  view: [
    ['toggleExplorer', 'Explorador', 'Ctrl+B'],
    ['closeExplorer', 'Cerrar explorador', 'Ctrl+Shift+B'],
    ['toggleTerminal', 'Terminal', 'Ctrl+`'],
    ['toggleAI', 'Agente IA', 'Ctrl+Shift+L'],
    ['toggleExtensions', 'Extensiones', 'Ctrl+Shift+X'],
    ['toggleSearch', 'Buscar', 'Ctrl+Shift+F'],
    null,
    ['reload', 'Recargar ventana', 'Ctrl+R'],
    ['devTools', 'Herramientas de desarrollo', 'Ctrl+Shift+I'],
  ],
}
const menuNames = { file: 'Archivo', edit: 'Editar', view: 'Ver' }
const windowActions = new Set(['minimize', 'toggleMaximize', 'close'])
const commands = new Set(Object.values(menus).flat().filter(Boolean).map(item => item[0]))

export function createWindowChrome(toolbar) {
  if (!toolbar) return () => {}
  const api = window.api || {}
  const menubar = toolbar.querySelector('.workbench-menubar')
  const triggers = [...toolbar.querySelectorAll('[data-app-menu]')].filter(button => menus[button.dataset.appMenu])
  const controls = [...toolbar.querySelectorAll('[data-window-action]')]
  const surfaces = new Set()
  const listeners = []
  let popup = null, activeMenu = null, menuMode = false, disposed = false
  let priorFocus = null, priorSelection = null, stateVersion = 0, popupSequence = 0
  let windowPending = false, commandPending = false
  const initialDisabled = new Map(controls.map(button => [button, button.disabled]))

  function listen(target, type, handler, options) {
    target?.addEventListener(type, handler, options)
    listeners.push(() => target?.removeEventListener(type, handler, options))
  }
  function isMenuTarget(element) {
    return Boolean(element && (menubar?.contains(element) || popup?.contains(element)))
  }
  function rememberFocus(element = document.activeElement) {
    if (!element?.focus || isMenuTarget(element) || element === document.body || element.closest?.('[data-window-action]')) return
    priorFocus = element
    priorSelection = null
    if (typeof element.selectionStart === 'number') {
      priorSelection = [element.selectionStart, element.selectionEnd, element.selectionDirection]
    }
  }
  function restoreFocus() {
    if (!priorFocus?.isConnected) return
    const target = priorFocus, selection = priorSelection
    target.focus({ preventScroll: true })
    if (selection && target.setSelectionRange) {
      target.setSelectionRange(...selection)
    }
  }
  function selectTrigger(button) {
    for (const trigger of triggers) trigger.tabIndex = trigger === button ? 0 : -1
  }
  function focusItem(index) {
    const items = [...popup?.querySelectorAll('[role="menuitem"]') || []].filter(item => !item.disabled)
    if (!items.length) return
    const selected = items[(index + items.length) % items.length]
    for (const item of items) item.tabIndex = item === selected ? 0 : -1
    selected.focus({ preventScroll: true })
  }
  function positionPopup() {
    if (!popup || !activeMenu) return
    const trigger = triggers.find(button => button.dataset.appMenu === activeMenu)
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const measured = popup.getBoundingClientRect()
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight
    const top = rect.bottom + 5
    popup.style.left = `${Math.max(8, Math.min(rect.left, viewportWidth - measured.width - 8))}px`
    popup.style.top = `${top}px`
    popup.style.maxHeight = `${Math.max(80, viewportHeight - top - 8)}px`
  }
  function closeMenu(restore = false) {
    const outgoing = popup
    popup = null
    activeMenu = null
    menuMode = false
    for (const trigger of triggers) {
      trigger.setAttribute('aria-expanded', 'false')
      trigger.removeAttribute('aria-controls')
    }
    if (outgoing) {
      void removeSurface(outgoing, { duration: 120, distance: 4 }).then(() => surfaces.delete(outgoing))
    }
    if (restore) restoreFocus()
  }
  function openMenu(name, edge = 0) {
    if (disposed || !menus[name]) return
    if (!activeMenu) rememberFocus()
    closeMenu()
    activeMenu = name
    menuMode = true
    const trigger = triggers.find(button => button.dataset.appMenu === name)
    selectTrigger(trigger)
    trigger?.setAttribute('aria-expanded', 'true')
    const element = document.createElement('div')
    element.className = 'workbench-menu-popup'
    element.id = `workbench-menu-${name}-${++popupSequence}`
    element.setAttribute('role', 'menu')
    element.setAttribute('aria-label', menuNames[name])
    element.style.position = 'fixed'
    element.style.display = 'none'
    trigger?.setAttribute('aria-controls', element.id)
    for (const entry of menus[name]) {
      if (!entry) {
        const separator = document.createElement('div')
        separator.className = 'workbench-menu-separator'
        separator.setAttribute('role', 'separator')
        element.append(separator)
        continue
      }
      const [command, label, shortcut] = entry
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'workbench-menu-item'
      item.dataset.menuCommand = command
      item.setAttribute('role', 'menuitem')
      item.tabIndex = -1
      const text = document.createElement('span')
      text.className = 'workbench-menu-label'
      text.textContent = label
      item.append(text)
      if (shortcut) {
        const hint = document.createElement('kbd')
        hint.className = 'workbench-menu-shortcut'
        hint.textContent = shortcut
        item.append(hint)
      }
      element.append(item)
    }
    popup = element
    surfaces.add(element)
    document.body.append(element)
    void setSurfaceVisible(element, true, { display: 'flex', duration: 160, distance: 5 })
    positionPopup()
    focusItem(edge)
  }
  function stepMenu(direction, open = true) {
    const index = triggers.findIndex(button => button.dataset.appMenu === activeMenu || button === document.activeElement)
    const button = triggers[(Math.max(0, index) + direction + triggers.length) % triggers.length]
    if (!button) return
    selectTrigger(button)
    if (open) openMenu(button.dataset.appMenu)
    else button.focus({ preventScroll: true })
  }
  async function executeCommand(command) {
    if (disposed || commandPending || !commands.has(command)) return
    commandPending = true
    // Native edit roles and Monaco handlers must receive the original editor
    // focus and text selection, before the IPC command is sent.
    closeMenu(true)
    try { await api.appMenuCommand?.(command) }
    catch (error) { console.error('[Window chrome] Menu command failed:', error) }
    finally { commandPending = false }
  }
  function updateState(state) {
    if (disposed || !state || typeof state !== 'object') return
    toolbar.dataset.windowFocused = String(state.focused !== false)
    toolbar.dataset.windowMaximized = String(Boolean(state.maximized))
    toolbar.dataset.windowFullscreen = String(Boolean(state.fullscreen))
    if (state.platform) toolbar.dataset.platform = state.platform
    const maximize = controls.find(button => button.dataset.windowAction === 'toggleMaximize')
    if (maximize) {
      const label = state.maximized ? 'Restaurar' : 'Maximizar'
      maximize.innerHTML = icon(state.maximized ? 'windowRestore' : 'windowMaximize', 15)
      maximize.title = label
      maximize.setAttribute('aria-label', label)
      maximize.setAttribute('aria-pressed', String(Boolean(state.maximized)))
    }
  }
  async function executeWindowAction(action) {
    if (disposed || windowPending || !windowActions.has(action) || !api.windowAction) return
    closeMenu()
    windowPending = true
    const version = stateVersion
    toolbar.dataset.windowPending = 'true'
    delete toolbar.dataset.windowActionError
    for (const button of controls) button.disabled = true
    try {
      const state = await api.windowAction(action)
      if (version === stateVersion) updateState(state)
    } catch (error) {
      if (!disposed) toolbar.dataset.windowActionError = 'true'
      console.error('[Window chrome] Window action failed:', error)
    } finally {
      windowPending = false
      if (!disposed) {
        delete toolbar.dataset.windowPending
        for (const button of controls) button.disabled = initialDisabled.get(button) || !api.windowAction
      }
    }
  }
  function onToolbarClick(event) {
    const trigger = event.target.closest?.('[data-app-menu]')
    if (trigger && menubar?.contains(trigger)) {
      if (activeMenu === trigger.dataset.appMenu) closeMenu(true)
      else openMenu(trigger.dataset.appMenu)
      return
    }
    const control = event.target.closest?.('[data-window-action]')
    if (control && toolbar.contains(control) && !control.disabled) void executeWindowAction(control.dataset.windowAction)
  }
  function onPointerDown(event) {
    const trigger = event.target.closest?.('[data-app-menu]')
    if (trigger && menubar?.contains(trigger)) {
      if (!activeMenu) rememberFocus()
      event.preventDefault()
    } else if (popup && !popup.contains(event.target)) closeMenu()
  }
  function onKeyDown(event) {
    if (event.defaultPrevented || event.isComposing || toolbar.closest?.('[inert]')) return
    const access = { a: 'file', e: 'edit', v: 'view' }[event.key.toLowerCase()]
    if (event.altKey && !event.ctrlKey && !event.metaKey && access) {
      event.preventDefault()
      if (!event.repeat) openMenu(access)
      return
    }
    if (event.key === 'F10' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault()
      if (menuMode) closeMenu(true)
      else {
        rememberFocus()
        menuMode = true
        selectTrigger(triggers[0])
        triggers[0]?.focus({ preventScroll: true })
      }
      return
    }
    const inMenu = isMenuTarget(document.activeElement)
    if (!menuMode && !inMenu) return
    const focusedTrigger = triggers.find(button => button === document.activeElement)
    if (event.key === 'Escape') {
      event.preventDefault()
      closeMenu(true)
    } else if (event.key === 'Tab') {
      const trigger = triggers.find(button => button.dataset.appMenu === activeMenu)
      closeMenu()
      trigger?.focus({ preventScroll: true })
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      stepMenu(event.key === 'ArrowLeft' ? -1 : 1, Boolean(popup))
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (focusedTrigger) openMenu(focusedTrigger.dataset.appMenu, event.key === 'ArrowUp' ? -1 : 0)
      else {
        const items = [...popup?.querySelectorAll('[role="menuitem"]') || []].filter(item => !item.disabled)
        focusItem(items.indexOf(document.activeElement) + (event.key === 'ArrowUp' ? -1 : 1))
      }
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      if (popup) focusItem(event.key === 'Home' ? 0 : -1)
      else {
        const trigger = event.key === 'Home' ? triggers[0] : triggers.at(-1)
        selectTrigger(trigger)
        trigger?.focus({ preventScroll: true })
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (event.repeat) return
      if (focusedTrigger) {
        if (activeMenu === focusedTrigger.dataset.appMenu) closeMenu(true)
        else openMenu(focusedTrigger.dataset.appMenu)
      } else {
        const command = document.activeElement?.dataset.menuCommand
        if (command) void executeCommand(command)
      }
    }
  }
  function dispose() {
    if (disposed) return
    disposed = true
    for (const remove of listeners) remove()
    unsubscribe?.()
    for (const surface of surfaces) {
      finishSurfaceMotion(surface)
      surface.remove()
    }
    surfaces.clear()
    popup = null
    activeMenu = null
    for (const trigger of triggers) {
      trigger.setAttribute('aria-expanded', 'false')
      trigger.removeAttribute('aria-controls')
    }
  }

  rememberFocus()
  menubar?.setAttribute('role', 'menubar')
  if (menubar && !menubar.getAttribute('aria-label')) menubar.setAttribute('aria-label', 'Menú principal')
  for (const trigger of triggers) {
    trigger.setAttribute('role', 'menuitem')
    trigger.setAttribute('aria-haspopup', 'menu')
    trigger.setAttribute('aria-expanded', 'false')
    trigger.setAttribute('aria-keyshortcuts', `Alt+${{ file: 'A', edit: 'E', view: 'V' }[trigger.dataset.appMenu]}`)
  }
  selectTrigger(triggers[0])
  for (const button of controls) button.disabled = initialDisabled.get(button) || !api.windowAction
  listen(toolbar, 'click', onToolbarClick)
  listen(toolbar, 'pointerover', event => {
    const trigger = event.target.closest?.('[data-app-menu]')
    if (popup && trigger && menubar?.contains(trigger) && trigger.dataset.appMenu !== activeMenu) openMenu(trigger.dataset.appMenu)
  })
  listen(document, 'pointerdown', onPointerDown, true)
  listen(document, 'click', event => {
    const item = event.target.closest?.('[data-menu-command]')
    if (item && popup?.contains(item)) void executeCommand(item.dataset.menuCommand)
  })
  listen(document, 'pointerover', event => {
    const item = event.target.closest?.('[data-menu-command]')
    if (item && popup?.contains(item) && !item.disabled) {
      focusItem([...popup.querySelectorAll('[role="menuitem"]')].indexOf(item))
    }
  })
  listen(document, 'focusin', event => {
    if (isMenuTarget(event.target)) return
    rememberFocus(event.target)
    if (popup) closeMenu()
    else menuMode = false
  })
  listen(document, 'keydown', onKeyDown)
  listen(window, 'resize', positionPopup)
  listen(window, 'blur', () => closeMenu())
  listen(window, 'beforeunload', dispose, { once: true })
  const unsubscribe = api.onWindowState?.(state => {
    stateVersion++
    updateState(state)
  })
  const initialVersion = stateVersion
  Promise.resolve().then(() => !disposed && api.getWindowState?.()).then(state => {
    if (stateVersion === initialVersion) updateState(state)
  }).catch(error => console.error('[Window chrome] Could not read window state:', error))
  return dispose
}
