const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const flush = async () => { for (let index = 0; index < 10; index++) await Promise.resolve() }
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function runtime({ initialState } = {}) {
  let document, window, stateListener
  let unsubscribed = 0
  let actionResult = Promise.resolve({ maximized: false, fullscreen: false, focused: true, platform: 'win32' })
  const commands = [], actions = [], exits = [], surfaces = new WeakMap()

  class Events {
    constructor() { this.listeners = new Map() }
    addEventListener(type, callback, options = {}) {
      const entries = this.listeners.get(type) || []
      entries.push({ callback, capture: typeof options === 'boolean' ? options : !!options.capture, once: !!options.once })
      this.listeners.set(type, entries)
    }
    removeEventListener(type, callback, options = {}) {
      const capture = typeof options === 'boolean' ? options : !!options.capture
      this.listeners.set(type, (this.listeners.get(type) || []).filter(entry => entry.callback !== callback || entry.capture !== capture))
    }
    dispatchEvent(event) {
      event.target ||= this
      event.bubbles ??= true
      event.defaultPrevented ||= false
      event.preventDefault ||= function() { this.defaultPrevented = true }
      event.stopPropagation ||= function() { this.stopped = true }
      const route = []
      for (let current = this; current; current = current.parentNode) route.push(current)
      const invoke = (current, capture) => {
        event.currentTarget = current
        for (const entry of [...current.listeners.get(event.type) || []]) {
          if (entry.capture !== capture) continue
          if (entry.once) current.removeEventListener(event.type, entry.callback, { capture })
          entry.callback.call(current, event)
        }
      }
      for (const current of [...route].reverse()) { invoke(current, true); if (event.stopped) return }
      for (const current of route) { invoke(current, false); if (event.stopped || !event.bubbles) break }
    }
    listenerCount() { return [...this.listeners.values()].reduce((sum, entries) => sum + entries.length, 0) }
  }

  class Element extends Events {
    constructor(tag = 'div') {
      super()
      Object.assign(this, { tagName: tag.toUpperCase(), children: [], parentNode: null, style: {}, dataset: {}, attributes: new Map(), className: '', id: '', disabled: false, tabIndex: -1 })
      this.rect = { left: 70, top: 4, width: 60, height: 30, right: 130, bottom: 34 }
    }
    get isConnected() { return this.parentNode === document || !!this.parentNode?.isConnected }
    getAttribute(name) {
      if (name === 'class') return this.className || null
      if (name === 'id') return this.id || null
      if (name.startsWith('data-')) return this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] ?? null
      return this.attributes.get(name) ?? null
    }
    setAttribute(name, value) {
      value = String(value)
      if (name === 'class') this.className = value
      else if (name === 'id') this.id = value
      else if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value
      this.attributes.set(name, value)
    }
    removeAttribute(name) { this.attributes.delete(name) }
    matches(selector) {
      return selector.split(',').some(part => {
        part = part.trim()
        if (part.startsWith('.')) return this.className.split(/\s+/).includes(part.slice(1))
        if (part.startsWith('#')) return this.id === part.slice(1)
        const attribute = part.match(/^\[([\w-]+)(?:=["']?([^\]"']+)["']?)?\]$/)
        if (attribute) return this.getAttribute(attribute[1]) !== null && (attribute[2] === undefined || this.getAttribute(attribute[1]) === attribute[2])
        return this.tagName.toLowerCase() === part.toLowerCase()
      })
    }
    closest(selector) { for (let node = this; node instanceof Element; node = node.parentNode) if (node.matches(selector)) return node; return null }
    contains(node) { return node === this || this.children.some(child => child.contains(node)) }
    querySelectorAll(selector) { return this.children.flatMap(child => [...child.matches(selector) ? [child] : [], ...child.querySelectorAll(selector)]) }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
    append(...children) { for (const child of children) { child.remove(); child.parentNode = this; this.children.push(child) } }
    remove() { if (this.parentNode?.children) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null }
    getBoundingClientRect() { return { ...this.rect } }
    setSelectionRange(start, end, direction) { this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction }
    focus() {
      if (this.disabled) return
      document.activeElement = this
      this.dispatchEvent({ type: 'focusin' })
    }
    click() {
      if (this.disabled) return
      const event = { type: 'pointerdown', button: 0 }
      this.dispatchEvent(event)
      if (!event.defaultPrevented) this.focus()
      this.dispatchEvent({ type: 'click', button: 0, detail: 1 })
    }
    get textContent() { return (this._text || '') + this.children.map(child => child.textContent).join('') }
    set textContent(value) { this._text = String(value) }
    set innerHTML(value) { this.html = value }
    get innerHTML() { return this.html || '' }
  }

  document = new Events()
  window = new Events()
  document.parentNode = window
  document.documentElement = new Element('html')
  document.documentElement.parentNode = document
  document.body = new Element('body')
  document.documentElement.append(document.body)
  document.createElement = tag => new Element(tag)
  document.querySelectorAll = selector => document.documentElement.querySelectorAll(selector)
  document.querySelector = selector => document.documentElement.querySelector(selector)
  const toolbar = new Element('header'), menubar = new Element('nav')
  toolbar.className = 'workbench-toolbar'
  menubar.className = 'workbench-menubar'
  menubar.setAttribute('role', 'menubar')
  const menus = Object.fromEntries(['file', 'edit', 'view'].map((name, index) => {
    const button = new Element('button')
    button.dataset.appMenu = name
    button.textContent = ['Archivo', 'Editar', 'Ver'][index]
    button.rect.left += index * 65
    button.rect.right += index * 65
    menubar.append(button)
    return [name, button]
  }))
  const controls = Object.fromEntries(['minimize', 'toggleMaximize', 'close'].map(action => {
    const button = new Element('button')
    button.dataset.windowAction = action
    toolbar.append(button)
    return [action, button]
  }))
  toolbar.append(menubar)
  const editor = new Element('textarea'), outside = new Element('button')
  editor.setSelectionRange(2, 6, 'forward')
  document.body.append(toolbar, editor, outside)
  editor.focus()
  window.innerWidth = 1440
  window.innerHeight = 900
  window.api = {
    getWindowState: () => initialState || Promise.resolve({ maximized: false, fullscreen: false, focused: true, platform: 'win32' }),
    onWindowState(callback) { stateListener = callback; return () => { unsubscribed++; stateListener = null } },
    windowAction(action) { actions.push(action); return actionResult },
    appMenuCommand(command) { commands.push({ command, focus: document.activeElement }); return Promise.resolve() },
  }
  const context = {
    window, document, console: { error() {} },
    icon: name => `<svg data-icon="${name}"></svg>`,
    setSurfaceVisible(element, visible) {
      surfaces.get(element)?.resolve?.(false)
      surfaces.set(element, { visible })
      element.inert = !visible
      element.dataset.surfaceState = visible ? 'open' : 'closed'
      return Promise.resolve(true)
    },
    removeSurface(element) {
      const completion = deferred()
      surfaces.set(element, { visible: false, resolve: completion.resolve })
      element.inert = true
      element.dataset.surfaceState = 'closed'
      exits.push({ finish: () => completion.resolve(true) })
      return completion.promise.then(completed => {
        if (completed && !surfaces.get(element)?.visible) element.remove()
        return completed
      })
    },
    finishSurfaceMotion(element) { surfaces.get(element)?.resolve?.(true) },
  }
  const code = fs.readFileSync(path.join(__dirname, '../src/renderer/components/window-chrome.js'), 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '')
  vm.runInNewContext(code + '\nthis.createWindowChrome = createWindowChrome', context)
  const dispose = context.createWindowChrome(toolbar)
  return {
    toolbar, menubar, menus, controls, editor, outside, window, document, commands, actions, dispose,
    popup: () => document.querySelectorAll('.workbench-menu-popup').find(element => element.dataset.surfaceState !== 'closed'),
    items: () => document.querySelectorAll('.workbench-menu-popup').find(element => element.dataset.surfaceState !== 'closed')?.querySelectorAll('[data-menu-command]') || [],
    state: value => stateListener?.(value), actionResult: promise => { actionResult = promise }, unsubscribed: () => unsubscribed,
    key(key, modifiers = {}) { const event = { type: 'keydown', key, ...modifiers }; document.activeElement.dispatchEvent(event); return event },
    finishExits: async () => { for (const exit of exits) exit.finish(); await flush() },
  }
}

test('menus expose real commands, separators and accelerators without replacing editor shortcuts', async () => {
  const app = runtime()
  app.menus.file.click()
  await flush()
  assert.equal(app.menus.file.getAttribute('aria-expanded'), 'true')
  assert.equal(app.popup().getAttribute('role'), 'menu')
  assert.deepEqual(app.items().map(item => item.dataset.menuCommand), ['openFolder', 'newFile', 'save', 'saveAs', 'quit'])
  assert.ok(app.popup().querySelector('[role="separator"]'))
  assert.match(app.popup().textContent, /Ctrl\+S/)
  assert.equal(app.key('s', { ctrlKey: true }).defaultPrevented, false)
  app.dispose()
})

test('keyboard menu access, item navigation and Escape preserve the prior editor focus', async () => {
  const app = runtime()
  assert.equal(app.key('e', { altKey: true }).defaultPrevented, true)
  await flush()
  assert.equal(app.menus.edit.getAttribute('aria-expanded'), 'true')
  const items = app.items()
  assert.equal(app.document.activeElement, items[0])
  app.key('End')
  assert.equal(app.document.activeElement, items.at(-1))
  app.key('Home')
  assert.equal(app.document.activeElement, items[0])
  app.key('ArrowDown')
  assert.equal(app.document.activeElement, items[1])
  app.key('ArrowUp')
  assert.equal(app.document.activeElement, items[0])
  app.key('ArrowRight')
  assert.equal(app.menus.view.getAttribute('aria-expanded'), 'true')
  app.key('ArrowLeft')
  assert.equal(app.menus.edit.getAttribute('aria-expanded'), 'true')
  app.key('Escape')
  assert.equal(app.document.activeElement, app.editor)
  assert.equal(app.menus.edit.getAttribute('aria-expanded'), 'false')
  app.dispose()
})

test('editing actions restore the captured editor selection before IPC and outside clicks retain focus', async () => {
  const app = runtime()
  app.menus.edit.click()
  await flush()
  app.editor.setSelectionRange(0, 0)
  app.items().find(item => item.dataset.menuCommand === 'copy').click()
  await flush()
  assert.equal(app.commands.at(-1).command, 'copy')
  assert.equal(app.commands.at(-1).focus, app.editor)
  assert.equal(app.editor.selectionStart, 2)
  assert.equal(app.editor.selectionEnd, 6)
  app.menus.file.click()
  app.outside.click()
  await app.finishExits()
  assert.equal(app.document.activeElement, app.outside)
  assert.equal(app.popup(), undefined)
  app.dispose()
})

test('F10, Alt access and Tab close a menu without retaining a keyboard trap', async () => {
  const app = runtime()
  app.key('F10')
  assert.ok(app.menubar.contains(app.document.activeElement) || app.popup()?.contains(app.document.activeElement))
  app.key('ArrowDown')
  assert.equal(app.menus.file.getAttribute('aria-expanded'), 'true')
  app.key('Tab')
  assert.equal(app.menus.file.getAttribute('aria-expanded'), 'false')
  app.editor.focus()
  app.key('v', { altKey: true })
  assert.equal(app.menus.view.getAttribute('aria-expanded'), 'true')
  app.key('Escape')
  app.key('a', { altKey: true })
  assert.equal(app.menus.file.getAttribute('aria-expanded'), 'true')
  app.dispose()
})

test('hover switches an open menu and Enter dispatches the selected command to the prior focus', async () => {
  const app = runtime()
  app.menus.file.click()
  app.menus.view.dispatchEvent({ type: 'pointerover' })
  assert.equal(app.menus.view.getAttribute('aria-expanded'), 'true')
  assert.equal(app.document.activeElement, app.items()[0])
  app.key('ArrowDown')
  const selected = app.document.activeElement.dataset.menuCommand
  app.key('Enter')
  await flush()
  assert.equal(app.commands.at(-1).command, selected)
  assert.equal(app.commands.at(-1).focus, app.editor)
  assert.equal(app.popup(), undefined)
  app.dispose()
})

test('rapid menu changes preserve unique ARIA popup targets and cancel stale removals', async () => {
  const app = runtime()
  app.menus.file.click()
  app.menus.edit.click()
  app.menus.file.click()
  const connected = app.document.querySelectorAll('.workbench-menu-popup')
  assert.equal(new Set(connected.map(element => element.id)).size, connected.length)
  assert.equal(app.menus.file.getAttribute('aria-controls'), app.popup().id)
  await app.finishExits()
  assert.equal(app.popup()?.getAttribute('aria-label'), 'Archivo')
  assert.equal(app.popup()?.isConnected, true)
  app.dispose()
})

test('subscribed window state wins over stale initial state and rejected IPC restores controls', async () => {
  const initial = deferred(), app = runtime({ initialState: initial.promise })
  app.state({ maximized: true, fullscreen: false, focused: false, platform: 'win32' })
  initial.resolve({ maximized: false, fullscreen: false, focused: true, platform: 'win32' })
  await flush()
  assert.match(app.controls.toggleMaximize.getAttribute('aria-label'), /Restaurar/i)
  assert.match(app.controls.toggleMaximize.innerHTML, /windowRestore/)
  assert.equal(app.toolbar.dataset.windowFocused, 'false')
  assert.equal(app.toolbar.dataset.windowMaximized, 'true')
  const pending = deferred()
  app.actionResult(pending.promise)
  app.controls.toggleMaximize.click()
  assert.ok(Object.values(app.controls).every(button => button.disabled))
  app.controls.toggleMaximize.click()
  assert.equal(app.actions.filter(action => action === 'toggleMaximize').length, 1)
  pending.reject(new Error('Native window unavailable'))
  await flush()
  assert.ok(Object.values(app.controls).every(button => !button.disabled))
  app.state({ maximized: false, fullscreen: true, focused: true, platform: 'win32' })
  assert.match(app.controls.toggleMaximize.getAttribute('aria-label'), /Maximizar/i)
  assert.equal(app.toolbar.dataset.windowFullscreen, 'true')
  app.dispose()
  assert.equal(app.unsubscribed(), 1)
})

test('beforeunload removes pending surfaces and ignores late IPC without retaining handlers', async () => {
  const initial = deferred(), pending = deferred(), app = runtime({ initialState: initial.promise })
  app.menus.file.click()
  app.menus.edit.click()
  app.actionResult(pending.promise)
  app.controls.minimize.click()
  assert.equal(app.actions.length, 1)
  app.window.dispatchEvent({ type: 'beforeunload' })
  assert.equal(app.unsubscribed(), 1)
  assert.equal(app.window.listenerCount(), 0)
  assert.equal(app.document.listenerCount(), 0)
  assert.equal(app.toolbar.listenerCount(), 0)
  assert.equal(app.document.querySelectorAll('.workbench-menu-popup').length, 0)
  pending.resolve({ maximized: true, fullscreen: true, focused: false, platform: 'win32' })
  initial.resolve({ maximized: true, fullscreen: true, focused: false, platform: 'win32' })
  await app.finishExits()
  assert.equal(app.toolbar.dataset.windowMaximized, undefined)
  app.controls.close.click()
  assert.equal(app.actions.length, 1)
  app.dispose()
  assert.equal(app.unsubscribed(), 1)
})
