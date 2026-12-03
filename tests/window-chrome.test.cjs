const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createWindowChrome, MENU_COMMANDS, CHANNELS } = require('../src/main/window-chrome.cjs')

function windowDouble() {
  const window = new EventEmitter(), contents = new EventEmitter()
  const calls = [], sent = []
  let destroyed = false, maximized = false, fullscreen = false, focused = true
  contents.mainFrame = {}
  contents.isDestroyed = () => destroyed
  contents.send = (...args) => sent.push(args)
  for (const command of ['cut', 'copy', 'paste', 'selectAll', 'reload', 'toggleDevTools']) {
    contents[command] = () => calls.push(command)
  }
  // Electron's native BrowserWindow.webContents getter throws once the window
  // is destroyed, even though an earlier JS WebContents reference remains valid.
  Object.defineProperty(window, 'webContents', {
    get() {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return contents
    },
  })
  window.isDestroyed = () => destroyed
  window.isMaximized = () => maximized
  window.isFullScreen = () => fullscreen
  window.isFocused = () => focused
  window.maximize = () => { calls.push('maximize'); maximized = true; window.emit('maximize') }
  window.unmaximize = () => { calls.push('unmaximize'); maximized = false; window.emit('unmaximize') }
  window.minimize = () => { calls.push('minimize'); focused = false; window.emit('minimize') }
  window.close = () => { calls.push('close'); destroyed = true; window.emit('closed') }
  window.setAutoHideMenuBar = value => calls.push(['autoHide', value])
  window.setMenuBarVisibility = value => calls.push(['menuVisible', value])
  return {
    window, contents, calls, sent,
    state(values) {
      if ('maximized' in values) maximized = values.maximized
      if ('fullscreen' in values) fullscreen = values.fullscreen
      if ('focused' in values) focused = values.focused
    },
    event: () => ({ sender: contents, senderFrame: contents.mainFrame }),
  }
}

function runtime() {
  const main = windowDouble(), preview = windowDouble(), handlers = new Map(), calls = []
  let activeWindow = main.window, menu
  const ipcMain = {
    handle(channel, callback) { assert.equal(handlers.has(channel), false); handlers.set(channel, callback) },
    removeHandler: channel => handlers.delete(channel),
  }
  const Menu = {
    buildFromTemplate(template) { menu = template; return template },
    setApplicationMenu(value) { calls.push(['applicationMenu', value]) },
  }
  const service = createWindowChrome({
    app: { quit: () => calls.push('quit') }, ipcMain, Menu, platform: 'win32',
    BrowserWindow: { fromWebContents: contents => [main, preview].find(item => item.contents === contents)?.window },
    getMainWindow: () => activeWindow,
  })
  return {
    main, preview, calls, service, handlers,
    invoke: (channel, payload, event = main.event()) => handlers.get(channel)(event, payload),
    menu: () => menu,
    changeMain: window => { activeWindow = window },
  }
}

test('only the main window and its main frame may inspect or change window chrome', () => {
  const app = runtime()
  assert.deepEqual(app.invoke(CHANNELS.state), { maximized: false, fullscreen: false, focused: true, platform: 'win32' })
  for (const channel of [CHANNELS.state, CHANNELS.action, CHANNELS.menu]) {
    assert.throws(() => app.invoke(channel, 'close', app.preview.event()), /main NVCode window/)
    assert.throws(() => app.invoke(channel, 'close', { ...app.main.event(), senderFrame: {} }), /main NVCode frame/)
  }
  assert.deepEqual(app.main.calls, [])
  assert.deepEqual(app.preview.calls, [])
})

test('window actions minimize, toggle maximize and restore, and close the sender window only', () => {
  const app = runtime()
  assert.equal(app.invoke(CHANNELS.action, 'toggleMaximize').maximized, true)
  assert.equal(app.invoke(CHANNELS.action, 'toggleMaximize').maximized, false)
  assert.equal(app.invoke(CHANNELS.action, 'minimize').focused, false)
  assert.equal(app.invoke(CHANNELS.action, 'close'), null)
  assert.deepEqual(app.main.calls, ['maximize', 'unmaximize', 'minimize', 'close'])
  assert.deepEqual(app.preview.calls, [])
  assert.throws(() => app.invoke(CHANNELS.action, 'minimize'), /main NVCode window/)
})

test('unsupported or structured actions cannot call arbitrary window or webContents methods', () => {
  const app = runtime()
  for (const command of ['destroy', 'executeJavaScript', '__proto__', 'constructor', null, {}, ['close']]) {
    assert.throws(() => app.invoke(CHANNELS.action, command), /Unsupported window action/)
    assert.throws(() => app.invoke(CHANNELS.menu, command), /Unsupported application menu command/)
  }
  assert.deepEqual(app.main.calls, [])
  assert.deepEqual(app.main.sent, [])
})

test('custom menu commands reuse existing renderer channels and native editing operations', () => {
  const app = runtime()
  const rendererCommands = ['openFolder', 'newFile', 'save', 'saveAs', 'undo', 'redo', 'toggleExplorer', 'closeExplorer', 'toggleTerminal', 'toggleAI', 'toggleExtensions', 'toggleSearch']
  rendererCommands.forEach(command => assert.equal(app.invoke(CHANNELS.menu, command), true))
  assert.deepEqual(app.main.sent, rendererCommands.map(command => ['menu:' + command]))
  for (const command of ['cut', 'copy', 'paste', 'selectAll', 'reload', 'devTools', 'quit']) {
    assert.equal(app.invoke(CHANNELS.menu, command), true)
  }
  assert.deepEqual(app.main.calls, ['cut', 'copy', 'paste', 'selectAll', 'reload', 'toggleDevTools'])
  assert.deepEqual(app.calls, ['quit'])
  assert.deepEqual(new Set(MENU_COMMANDS), new Set([...rendererCommands, 'cut', 'copy', 'paste', 'selectAll', 'reload', 'devTools', 'quit']))
})

test('the native accelerator menu stays registered while auto-hide and native visibility are disabled', () => {
  const app = runtime()
  app.service.attachWindow(app.main.window)
  assert.equal(app.calls[0][0], 'applicationMenu')
  assert.deepEqual(app.main.calls, [['autoHide', false], ['menuVisible', false]])
  const items = app.menu().flatMap(group => group.submenu)
  assert.equal(items.find(item => item.id === 'openFolder').accelerator, 'CmdOrCtrl+Shift+O')
  assert.equal(items.find(item => item.id === 'toggleExplorer').accelerator, 'CmdOrCtrl+B')
  assert.equal(items.find(item => item.id === 'closeExplorer').accelerator, 'CmdOrCtrl+Shift+B')
  assert.equal(items.find(item => item.id === 'toggleAI-alternate').accelerator, 'CmdOrCtrl+Alt+I')
  assert.equal(items.find(item => item.id === 'copy').role, 'copy')
  assert.equal(items.find(item => item.id === 'devTools').role, 'toggleDevTools')
  assert.ok(items.every(item => item.visible !== false && item.registerAccelerator !== false))
  app.main.sent.length = 0
  items.find(item => item.id === 'save').click({}, app.main.window)
  assert.deepEqual(app.main.sent, [['menu:save']])
  items.find(item => item.id === 'save').click({}, app.preview.window)
  assert.deepEqual(app.main.sent, [['menu:save']])
})

test('native window events publish current maximize, fullscreen, and focus state; closing releases listeners', () => {
  const app = runtime()
  const cleanup = app.service.attachWindow(app.main.window)
  assert.equal(app.service.attachWindow(app.main.window), cleanup)
  app.main.sent.length = 0
  for (const [event, state] of [
    ['maximize', { maximized: true }], ['unmaximize', { maximized: false }],
    ['enter-full-screen', { fullscreen: true }], ['leave-full-screen', { fullscreen: false }],
    ['blur', { focused: false }], ['focus', { focused: true }], ['restore', {}],
  ]) {
    app.main.state(state)
    app.main.window.emit(event)
    const [channel, actual] = app.main.sent.at(-1)
    assert.equal(channel, CHANNELS.stateChanged)
    assert.deepEqual(actual, app.invoke(CHANNELS.state))
  }
  app.main.contents.emit('did-finish-load')
  assert.deepEqual(app.main.calls.slice(-2), [['autoHide', false], ['menuVisible', false]])
  const count = app.main.sent.length
  app.main.window.close()
  assert.equal(app.main.window.eventNames().length, 0)
  assert.equal(app.main.contents.listenerCount('did-finish-load'), 0)
  app.main.window.emit('focus')
  assert.equal(app.main.sent.length, count)
})

test('reattaching controls after window recreation follows the new main window and rejects stale senders', () => {
  const app = runtime()
  app.service.attachWindow(app.main.window)
  app.main.window.close()
  app.changeMain(app.preview.window)
  app.service.attachWindow(app.preview.window)
  assert.throws(() => app.invoke(CHANNELS.state), /main NVCode window/)
  assert.equal(app.invoke(CHANNELS.action, 'toggleMaximize', app.preview.event()).maximized, true)
  app.service.dispose()
  assert.equal(app.handlers.size, 0)
  assert.equal(app.preview.window.eventNames().length, 0)
  assert.equal(app.preview.contents.listenerCount('did-finish-load'), 0)
})

test('custom close cleans up using a retained WebContents reference after its native getter becomes invalid', () => {
  const app = runtime()
  const cleanup = app.service.attachWindow(app.main.window)
  const retainedContents = app.main.contents
  assert.equal(app.main.window.webContents, retainedContents)
  assert.doesNotThrow(() => assert.equal(app.invoke(CHANNELS.action, 'close'), null))
  assert.throws(() => app.main.window.webContents, /Object has been destroyed/)
  assert.equal(retainedContents.listenerCount('did-finish-load'), 0)
  assert.equal(app.main.window.eventNames().length, 0)
  assert.doesNotThrow(cleanup)
  assert.doesNotThrow(() => app.service.dispose())
  assert.doesNotThrow(() => app.service.dispose())
  assert.equal(app.handlers.size, 0)
})

test('native direct close and later service disposal never read the destroyed BrowserWindow getter', () => {
  const app = runtime()
  const cleanup = app.service.attachWindow(app.main.window)
  assert.doesNotThrow(() => app.main.window.close())
  assert.throws(() => app.main.window.webContents, /Object has been destroyed/)
  assert.doesNotThrow(cleanup)
  assert.doesNotThrow(() => app.service.dispose())
  assert.equal(app.main.window.eventNames().length, 0)
  assert.equal(app.main.contents.listenerCount('did-finish-load'), 0)
})

test('disposing chrome before native close remains safe when close arrives afterward', () => {
  const app = runtime()
  app.service.attachWindow(app.main.window)
  app.service.dispose()
  assert.doesNotThrow(() => app.main.window.close())
  assert.throws(() => app.main.window.webContents, /Object has been destroyed/)
  assert.equal(app.main.contents.listenerCount('did-finish-load'), 0)
  assert.equal(app.handlers.size, 0)
})

function preloadRuntime() {
  const ipc = new EventEmitter(), invocations = []
  ipc.invoke = (...args) => { invocations.push(args); return Promise.resolve() }
  let exposed
  const source = fs.readFileSync(path.join(__dirname, '../src/main/preload.js'), 'utf8')
  vm.runInNewContext(source, {
    require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (_name, api) => { exposed = api } } }),
  })
  return { api: exposed, ipc, invocations }
}

test('preload exposes narrow window APIs and a removable state listener without leaking the IPC event', () => {
  const app = preloadRuntime(), received = []
  app.api.windowAction('toggleMaximize')
  app.api.getWindowState()
  app.api.appMenuCommand('copy')
  assert.deepEqual(app.invocations, [['window:action', 'toggleMaximize'], ['window:getState'], ['app-menu:command', 'copy']])
  const unsubscribe = app.api.onWindowState((...args) => received.push(args))
  const state = { maximized: true, fullscreen: false, focused: true, platform: 'win32' }
  app.ipc.emit('window:state', { sender: 'privileged IPC event' }, state)
  assert.deepEqual(received, [[state]])
  unsubscribe()
  assert.equal(app.ipc.listenerCount('window:state'), 0)
})

test('preload forwards explorer menu commands and removes all menu listeners on unsubscribe', () => {
  const app = preloadRuntime(), received = []
  const unsubscribe = app.api.onMenu(command => received.push(command))
  app.ipc.emit('menu:toggleExplorer')
  app.ipc.emit('menu:closeExplorer')
  assert.deepEqual(received, ['toggleExplorer', 'closeExplorer'])
  unsubscribe()
  assert.equal(app.ipc.eventNames().length, 0)
})
