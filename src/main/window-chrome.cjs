const RENDERER_COMMANDS = Object.freeze([
  'openFolder', 'newFile', 'save', 'saveAs', 'undo', 'redo',
  'toggleExplorer', 'closeExplorer', 'toggleTerminal', 'toggleAI',
  'toggleExtensions', 'toggleSearch',
])
const ROLE_COMMANDS = Object.freeze({
  quit: 'quit', cut: 'cut', copy: 'copy', paste: 'paste', selectAll: 'selectAll',
  reload: 'reload', devTools: 'toggleDevTools',
})
const MENU_COMMANDS = Object.freeze([...RENDERER_COMMANDS, ...Object.keys(ROLE_COMMANDS)])
const COMMAND_SET = new Set(MENU_COMMANDS)
const CHANNELS = Object.freeze({
  action: 'window:action', state: 'window:getState', stateChanged: 'window:state', menu: 'app-menu:command',
})

function createWindowChrome({ app, BrowserWindow, ipcMain, Menu, getMainWindow, platform = process.platform }) {
  const attached = new Map()
  let applicationMenu = null

  function isAvailable(window) {
    return Boolean(window && !window.isDestroyed() && !window.webContents.isDestroyed())
  }
  function windowState(window) {
    if (!isAvailable(window)) return null
    return {
      maximized: window.isMaximized(), fullscreen: window.isFullScreen(),
      focused: window.isFocused(), platform,
    }
  }
  function senderWindow(event) {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!isAvailable(window) || window !== getMainWindow() || window.webContents !== event.sender) {
      throw new Error('Window controls are only available to the main NVCode window.')
    }
    if (event.senderFrame && event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Window controls are only available to the main NVCode frame.')
    }
    return window
  }
  function executeMenuCommand(window, command) {
    if (typeof command !== 'string' || !COMMAND_SET.has(command)) {
      throw new Error('Unsupported application menu command.')
    }
    if (!isAvailable(window) || window !== getMainWindow()) return false
    if (RENDERER_COMMANDS.includes(command)) {
      window.webContents.send(`menu:${command}`)
      return true
    }
    // Keep native editing operations in Chromium, scoped to the invoking window.
    switch (command) {
      case 'quit': app.quit(); break
      case 'cut': window.webContents.cut(); break
      case 'copy': window.webContents.copy(); break
      case 'paste': window.webContents.paste(); break
      case 'selectAll': window.webContents.selectAll(); break
      case 'reload': window.webContents.reload(); break
      case 'devTools': window.webContents.toggleDevTools(); break
    }
    return true
  }

  function rendererItem(command, label, accelerator, id = command) {
    return {
      id, label, accelerator,
      click: (_item, window) => executeMenuCommand(window, command),
    }
  }
  function roleItem(command, label) {
    return { id: command, label, role: ROLE_COMMANDS[command] }
  }
  function buildMenu() {
    return Menu.buildFromTemplate([
      { label: 'Archivo', submenu: [
        rendererItem('openFolder', 'Abrir carpeta…', 'CmdOrCtrl+Shift+O'),
        rendererItem('newFile', 'Nuevo archivo', 'CmdOrCtrl+N'),
        rendererItem('save', 'Guardar', 'CmdOrCtrl+S'),
        rendererItem('saveAs', 'Guardar como…', 'CmdOrCtrl+Shift+S'),
        { type: 'separator' }, roleItem('quit', 'Salir'),
      ] },
      { label: 'Editar', submenu: [
        rendererItem('undo', 'Deshacer', 'CmdOrCtrl+Z'),
        rendererItem('redo', 'Rehacer', 'CmdOrCtrl+Shift+Z'),
        { type: 'separator' }, roleItem('cut', 'Cortar'), roleItem('copy', 'Copiar'),
        roleItem('paste', 'Pegar'), roleItem('selectAll', 'Seleccionar todo'),
      ] },
      { label: 'Ver', submenu: [
        rendererItem('toggleExplorer', 'Explorador', 'CmdOrCtrl+B'),
        rendererItem('closeExplorer', 'Cerrar Explorador', 'CmdOrCtrl+Shift+B'),
        rendererItem('toggleTerminal', 'Terminal', 'CmdOrCtrl+`'),
        rendererItem('toggleAI', 'Agente IA', 'CmdOrCtrl+Shift+L'),
        rendererItem('toggleAI', 'Mostrar u ocultar Agente IA', 'CmdOrCtrl+Alt+I', 'toggleAI-alternate'),
        rendererItem('toggleExtensions', 'Extensiones', 'CmdOrCtrl+Shift+X'),
        rendererItem('toggleSearch', 'Buscar', 'CmdOrCtrl+Shift+F'),
        { type: 'separator' }, roleItem('reload', 'Recargar'), roleItem('devTools', 'Herramientas de desarrollo'),
      ] },
    ])
  }

  function attachWindow(window) {
    if (attached.has(window)) return attached.get(window)
    if (!isAvailable(window) || window !== getMainWindow()) throw new Error('Cannot attach window controls to this window.')
    // BrowserWindow.webContents is a native getter: reading it after `closed`
    // throws even when we only want to remove a JavaScript event listener.
    const contents = window.webContents
    let cleaned = false
    if (!applicationMenu) applicationMenu = buildMenu()
    // Retain the native accelerator table. With auto-hide disabled, Alt cannot
    // reveal a second menu bar above the custom header.
    Menu.setApplicationMenu(applicationMenu)
    window.setAutoHideMenuBar(false)
    window.setMenuBarVisibility(false)
    const publishState = () => {
      const state = windowState(window)
      if (state && !contents.isDestroyed()) contents.send(CHANNELS.stateChanged, state)
    }
    const didFinishLoad = () => {
      if (!isAvailable(window)) return
      window.setAutoHideMenuBar(false)
      window.setMenuBarVisibility(false)
      publishState()
    }
    const events = ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore', 'minimize', 'focus', 'blur']
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      attached.delete(window)
      events.forEach(event => window.removeListener(event, publishState))
      contents.removeListener('did-finish-load', didFinishLoad)
      window.removeListener('closed', cleanup)
    }
    events.forEach(event => window.on(event, publishState))
    contents.on('did-finish-load', didFinishLoad)
    window.once('closed', cleanup)
    attached.set(window, cleanup)
    publishState()
    return cleanup
  }

  ipcMain.handle(CHANNELS.state, event => windowState(senderWindow(event)))
  ipcMain.handle(CHANNELS.action, (event, action) => {
    const window = senderWindow(event)
    switch (action) {
      case 'minimize': window.minimize(); break
      case 'toggleMaximize':
        if (window.isMaximized()) window.unmaximize()
        else window.maximize()
        break
      case 'close': window.close(); break
      default: throw new Error('Unsupported window action.')
    }
    return windowState(window)
  })
  ipcMain.handle(CHANNELS.menu, (event, command) => executeMenuCommand(senderWindow(event), command))

  function dispose() {
    for (const cleanup of [...attached.values()]) cleanup()
    for (const channel of [CHANNELS.state, CHANNELS.action, CHANNELS.menu]) ipcMain.removeHandler(channel)
  }
  return { attachWindow, dispose }
}

module.exports = { createWindowChrome, MENU_COMMANDS, CHANNELS }
