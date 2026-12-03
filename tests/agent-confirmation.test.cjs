const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

class Element {
  constructor(className = '') {
    this.className = className
    this.children = []
    this.parentNode = null
    this.listeners = new Map()
    this.insertions = []
    this.classList = {
      contains: value => this.className.split(/\s+/).includes(value),
      add: value => { if (!this.classList.contains(value)) this.className += ' ' + value },
      remove: value => { this.className = this.className.split(/\s+/).filter(part => part !== value).join(' ') },
    }
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this)
    this.parentNode = null
  }
  querySelector(selector) {
    return this.children.find(child => child.classList.contains(selector.slice(1)))
      || this.children.map(child => child.querySelector(selector)).find(Boolean) || null
  }
  get lastElementChild() { return this.children.at(-1) }
  set innerHTML(value) {
    this.html = value
    this.children = []
    for (const match of value.matchAll(/<[^>]+\bclass="([^"]+)"[^>]*>/g)) this.appendChild(new Element(match[1]))
  }
  get innerHTML() { return this.html || '' }
  insertAdjacentHTML(_position, html) { this.insertions.push(html) }
  addEventListener(type, callback, options) {
    const list = this.listeners.get(type) || []
    list.push({ callback, once: options?.once })
    this.listeners.set(type, list)
  }
  removeEventListener(type, callback) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item.callback !== callback))
  }
  click() {
    for (const item of [...(this.listeners.get('click') || [])]) {
      if (item.once) this.removeEventListener('click', item.callback)
      item.callback()
    }
  }
}

function runtime({ signal, withMessages = true } = {}) {
  const messages = new Element(), host = new Element(), status = new Element()
  const container = new Element()
  container.querySelector = selector => ({ '#ai-messages': withMessages ? messages : null, '.ai-content-area': host, '#ai-status': status })[selector] || null
  const context = { document: { createElement: () => new Element() },
    AbortController, setTimeout, clearTimeout, console, icon: () => '<svg></svg>', escapeHtml: value => String(value),
  }
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/components/ai-agent.js'), 'utf8')
    .replace(/^import .*?;\r?\n/gm, '').replace(/^export /gm, '')
  vm.runInNewContext(source + '\nthis.Agent = AIAgent', context)
  const controller = signal ? null : new AbortController()
  const agent = Object.create(context.Agent.prototype)
  Object.assign(agent, { container, isStreaming: true, abortController: { signal: signal || controller.signal },
    confirmDelete: true, shouldConfirmToolCall: () => false,
  })
  return { agent, controller, signal: signal || controller.signal, messages, host, status,
    ask() { return agent.requestConfirmation('delete_file', { path: '/project/file.txt' }, 'Eliminar el archivo') },
    card() { return host.querySelector('.ai-confirm-overlay-card') },
  }
}

const resolvesSoon = promise => Promise.race([promise, new Promise((_resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Pending confirmation did not settle after cancellation')), 100)
  timer.unref?.()
})])

test('aborting a pending permission resolves false and removes its overlay', async () => {
  const f = runtime()
  const pending = f.ask()
  assert.ok(f.card())
  assert.match(f.status.innerHTML, /Confirma/)
  f.controller.abort()
  assert.equal(await resolvesSoon(pending), false)
  assert.equal(f.card(), null)
  const ghost = f.messages.children[0]
  assert.ok(ghost.classList.contains('ai-confirm-resolved'))
  assert.match(ghost.querySelector('.ai-confirm-message').insertions.join(''), /Cancelado/)
  assert.doesNotMatch(f.status.innerHTML, /Agente trabajando/)
})

test('a stale allow callback after abort cannot resume work or resolve the same ghost twice', async () => {
  const f = runtime()
  const pending = f.ask(), card = f.card()
  const allow = card.querySelector('.ai-confirm-allow')
  const lateClick = allow.listeners.get('click')[0].callback
  f.controller.abort()
  assert.equal(await resolvesSoon(pending), false)
  const statusAfterAbort = f.status.innerHTML
  lateClick(); lateClick(); allow.click()
  assert.equal(f.status.innerHTML, statusAfterAbort)
  assert.doesNotMatch(f.status.innerHTML, /Agente trabajando/)
  const insertions = f.messages.children[0].querySelector('.ai-confirm-message').insertions
  assert.equal(insertions.length, 1)
  assert.match(insertions[0], /Cancelado/)
  assert.equal(f.card(), null)
})

test('an already aborted turn creates no confirmation UI or waiting status', async () => {
  const controller = new AbortController()
  controller.abort()
  const f = runtime({ signal: controller.signal })
  f.status.innerHTML = 'unchanged'
  assert.equal(await resolvesSoon(f.ask()), false)
  assert.equal(f.host.children.length, 0)
  assert.equal(f.messages.children.length, 0)
  assert.equal(f.status.innerHTML, 'unchanged')
})

test('normal allowance resolves true, cleans up and remains settled after a later abort', async () => {
  const f = runtime()
  const pending = f.ask()
  f.card().querySelector('.ai-confirm-allow').click()
  assert.equal(await resolvesSoon(pending), true)
  assert.equal(f.card(), null)
  const message = f.messages.children[0].querySelector('.ai-confirm-message')
  assert.equal(message.insertions.length, 1)
  assert.match(message.insertions[0], /Permitido/)
  const afterAllow = f.status.innerHTML
  f.controller.abort()
  assert.equal(message.insertions.length, 1)
  assert.equal(f.status.innerHTML, afterAllow)
})

test('normal rejection resolves false and removes the overlay even without a chat ghost', async () => {
  const f = runtime({ withMessages: false })
  const pending = f.ask()
  f.card().querySelector('.ai-confirm-deny').click()
  assert.equal(await resolvesSoon(pending), false)
  assert.equal(f.card(), null)
  f.controller.abort()
  assert.equal(f.card(), null)
})

test('a cancelled delete drains the tracked tool without executing the filesystem mutation', async () => {
  const f = runtime()
  let executed = false
  f.agent.executeTool = async () => { executed = true }
  const tool = f.agent.runToolCall({ tool: 'delete_file', params: { path: '/project/file.txt' } }, {})
  assert.equal(f.agent._inFlightTools.size, 1)
  assert.ok(f.card())
  f.controller.abort()
  assert.equal(await resolvesSoon(tool), false)
  assert.equal(executed, false)
  assert.equal(f.agent._inFlightTools.size, 0)
  assert.equal(f.card(), null)
})
