'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const sourceFile = path.join(__dirname, '../src/renderer/components/ai-agent.js')
const flush = async () => { for (let index = 0; index < 12; index++) await Promise.resolve() }
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

class Element {
  constructor(className = '') {
    this.className = className
    this.children = []
    this.parentNode = null
    this.dataset = {}
    this.style = {}
    this.attributes = new Map()
    this.textContent = ''
    this.classList = { add() {}, remove() {}, contains() { return false } }
  }
  append(...children) { for (const child of children) { child.remove(); child.parentNode = this; this.children.push(child) } }
  appendChild(child) { this.append(child); return child }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null }
  setAttribute(key, value) { this.attributes.set(key, String(value)) }
  getAttribute(key) { return this.attributes.get(key) ?? null }
  removeAttribute(key) { this.attributes.delete(key) }
  addEventListener(type, callback) { this['on' + type] = callback }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(selector.startsWith('.') && child.className.split(/\s+/).includes(selector.slice(1)) ? [child] : []),
      ...child.querySelectorAll(selector),
    ])
  }
  set innerHTML(value) {
    this.html = value
    this.children = []
    for (const match of value.matchAll(/<button\b[^>]*class="([^"]+)"[^>]*>/g)) this.append(new Element(match[1]))
  }
  get innerHTML() { return this.html || '' }
}

function runtime({ result = { success: true, restored: ['/project/a.js'], deleted: [], errors: [], conflicts: [] }, reads = {} } = {}) {
  const calls = [], statuses = [], events = [], removed = []
  const checkpoints = [
    { id: 'cp-1', entries: [{ path: '/project/a.js' }], meta: { conversationId: 'chat-1', messageId: 'user-1', editorState: { currentFile: '/project/a.js', openTabs: [] } } },
    { id: 'cp-2', entries: [{ path: '/project/b.js' }], meta: { conversationId: 'chat-1', messageId: 'user-2' } },
  ]
  const checkpointManager = {
    getById: id => checkpoints.find(checkpoint => checkpoint.id === id) || null,
    getAll: () => [...checkpoints],
    async setWorkspace() {},
    async restoreMany(ids) { calls.push(['restoreMany', [...ids]]); return result },
    async removeMany(ids) { removed.push(...ids) },
    async remove(id) { removed.push(id) },
  }
  const wrap = new Element('editor-wrap')
  const context = {
    window: { api: {
      async agentReadFile(filename) {
        calls.push(['read', filename])
        const value = reads[filename]
        if (value instanceof Error) throw value
        return value || { success: true, content: 'disk:' + filename }
      },
      async agentWriteFile(...args) { calls.push(['write', ...args]); return { success: true } },
    } },
    document: { getElementById: id => id === 'editor-wrap' ? wrap : null, createElement: () => new Element() },
    localStorage: { getItem: () => null, setItem() {} },
    checkpointManager, AbortController, setTimeout, clearTimeout,
    console: { warn() {}, error() {}, log() {} },
    escapeHtml: value => String(value), renderMarkdown: value => String(value), estimateTokens: () => 0,
    icon: () => '<svg></svg>',
    setSurfaceVisible: () => Promise.resolve(true),
    removeSurface: element => { element?.remove(); return Promise.resolve(true) },
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/utils/agent-task-state.js'), 'utf8').replace(/^export /gm, ''), context)
  const source = fs.readFileSync(sourceFile, 'utf8').replace(/^import .*?;\r?\n/gm, '').replace(/^export /gm, '')
  vm.runInNewContext(source + '\nthis.Agent = AIAgent', context)
  const agent = Object.create(context.Agent.prototype)
  const state = {
    currentFolder: '/project', currentFile: '/project/a.js', openTabs: [], editorInstance: null,
    getTab(filename) { return this.openTabs.find(tab => tab.path === filename) },
    emit(name, value) { events.push([name, value]) },
    markDirty(filename) { const value = this.getTab(filename); if (value) value.saved = false },
    markSaved(filename, content) { const value = this.getTab(filename); if (value) { value.content = content; value.saved = true } },
    closeTab(filename) { this.openTabs = this.openTabs.filter(tab => tab.path !== filename); calls.push(['closeTab', filename]) },
    openFile(filename, content) {
      if (!this.getTab(filename)) this.openTabs.push({ path: filename, content, saved: true, model: null })
      this.currentFile = filename
      events.push(['fileOpened', { filePath: filename, content }])
    },
  }
  Object.assign(agent, {
    state, activeConversation: 'chat-1', _workspaceGeneration: 1, isStreaming: false, _inFlightTools: new Set(),
    _currentCheckpointId: 'cp-2', _activeTurn: null,
    messages: [
      { id: 'old-user', role: 'user', content: 'Earlier unaffected prompt' },
      { id: 'user-1', role: 'user', content: 'First prompt', checkpointId: 'cp-1' },
      { id: 'reply-1', role: 'assistant', content: 'First response' },
      { id: 'user-2', role: 'user', content: 'Later prompt', checkpointId: 'cp-2' },
      { id: 'reply-2', role: 'assistant', content: 'Later response' },
    ],
    stopGeneration() { calls.push(['stopGeneration']); this.isStreaming = false },
    async ensureCheckpointStoreReady() { calls.push(['ensureWorkspace']) },
    renderMessages() { calls.push(['renderMessages']) },
    showStatus(message, type) { statuses.push([message, type]) },
    appendSystemNote(message) { statuses.push([message, 'note']) },
    queueConversationSave() { calls.push(['save']); return Promise.resolve() },
    async saveConversation() { calls.push(['save']); return true },
    _clearEditorDiff() { calls.push(['clearDiff']) },
    _removeDiffBar() { this._diffBar?.remove(); this._diffBar = null },
    updateUIState() {},
    attachRollbackActionToUserMessage() {},
  })
  return { agent, state, calls, statuses, events, removed, checkpoints, checkpointManager, context, wrap }
}

function tab(filename, content, saved = true) {
  const model = { value: content, getValue() { return this.value }, setValue(value) { this.value = value }, isDisposed: () => false }
  return { path: filename, content, saved, model }
}

test('a conflicting atomic restore preserves every prompt, response, and checkpoint', async () => {
  const failure = { success: false, restored: [], deleted: [], errors: ['Later edit conflicts'], conflicts: [{ path: '/project/b.js' }] }
  const f = runtime({ result: failure })
  const original = JSON.stringify(f.agent.messages)
  const result = await f.agent.rollbackToUserMessage('user-1')

  assert.equal(result.success, false)
  assert.equal(JSON.stringify(f.agent.messages), original)
  assert.deepEqual(f.removed, [], 'Failure cannot erase rollback history')
  const restore = f.calls.find(call => call[0] === 'restoreMany')
  assert.deepEqual(restore[1], ['cp-2', 'cp-1'], 'One atomic request must include all affected turns')
  assert.equal(f.calls.some(call => call[0] === 'read'), false, 'Editor models must not be reset after a failed disk restore')
  assert.ok(f.statuses.some(([message]) => /conflict|posterior|restore|restaur/i.test(message)), 'The user needs a concrete failed restore status')
})

test('an unsaved inactive tab blocks rollback before any restore IPC', async () => {
  const f = runtime()
  f.state.openTabs = [tab('/project/a.js', 'active saved'), tab('/project/unrelated.js', 'unsaved manual changes', false)]
  const original = JSON.stringify(f.agent.messages)
  const result = await f.agent.rollbackToUserMessage('user-1')

  assert.equal(result.success, false)
  assert.equal(f.calls.some(call => call[0] === 'restoreMany'), false)
  assert.equal(f.state.openTabs[1].model.getValue(), 'unsaved manual changes')
  assert.equal(JSON.stringify(f.agent.messages), original)
  assert.ok(f.statuses.some(([message]) => /guard|unsaved/i.test(message)))
})

test('rollback stops generation and waits for an in-flight file tool to finalize before restoring', async () => {
  const f = runtime(), tool = deferred()
  f.agent.isStreaming = true
  f.agent._inFlightTools.add(tool.promise)
  tool.promise.finally(() => f.agent._inFlightTools.delete(tool.promise))
  const pending = f.agent.rollbackToUserMessage('user-1')
  await flush()
  assert.equal(f.calls[0][0], 'stopGeneration')
  assert.equal(f.calls.some(call => call[0] === 'restoreMany'), false)
  assert.equal(f.calls.some(call => call[0] === 'ensureWorkspace'), false)

  tool.resolve()
  await pending
  assert.ok(f.calls.findIndex(call => call[0] === 'ensureWorkspace') < f.calls.findIndex(call => call[0] === 'restoreMany'))
})

test('successful restore retains the chat and marks affected user turns with durable restore notes', async () => {
  const f = runtime()
  const ids = f.agent.messages.map(message => message.id)
  const result = await f.agent.rollbackToUserMessage('user-1')

  assert.equal(result.success, true)
  assert.deepEqual(f.agent.messages.map(message => message.id), ids)
  assert.deepEqual(f.removed, [])
  for (const id of ['user-1', 'user-2']) {
    const message = f.agent.messages.find(item => item.id === id)
    assert.equal(message.rollbackStatus, 'restored')
    assert.ok(message.restoredAt)
    assert.ok(typeof message.rollbackNote === 'string' && message.rollbackNote.length > 0)
  }
  assert.equal(f.agent.messages[0].rollbackStatus, undefined)
  assert.equal(f.agent.messages.find(message => message.id === 'reply-1').content, 'First response')
  assert.ok(f.calls.some(call => call[0] === 'save'))
  assert.ok(f.calls.some(call => call[0] === 'renderMessages'))
  assert.ok(f.events.some(([event]) => event === 'refreshTree'))
})

for (const change of ['workspace', 'conversation']) {
  test(`changing ${change} while restore is pending prevents stale UI updates`, async () => {
    const f = runtime(), restore = deferred()
    f.checkpointManager.restoreMany = async ids => { f.calls.push(['restoreMany', [...ids]]); return restore.promise }
    const pending = f.agent.rollbackToUserMessage('user-1')
    await flush()
    assert.equal(f.calls.filter(call => call[0] === 'restoreMany').length, 1)
    if (change === 'workspace') {
      f.state.currentFolder = '/other-project'
      f.agent._workspaceGeneration++
    } else f.agent.activeConversation = 'chat-2'
    const replacement = [{ id: 'new-message', role: 'user', content: 'New session stays intact' }]
    f.agent.messages = replacement
    restore.resolve({ success: true, restored: ['/project/a.js'], deleted: [], errors: [], conflicts: [] })
    await pending

    assert.equal(f.agent.messages, replacement)
    assert.equal(replacement[0].rollbackStatus, undefined)
    assert.equal(f.calls.some(call => call[0] === 'renderMessages'), false)
    assert.equal(f.calls.some(call => call[0] === 'save'), false)
    assert.equal(f.calls.some(call => call[0] === 'read'), false)
    assert.equal(f.events.some(([event]) => event === 'refreshTree'), false)
  })
}

test('editor restoration updates every existing model and closes only files confirmed missing', async () => {
  const f = runtime({ reads: {
    '/project/a.js': { success: true, content: 'restored active' },
    '/project/b.js': { success: true, content: 'restored inactive' },
    '/project/manual.js': { success: true, content: 'still open manual file' },
    '/project/deleted.js': { success: false, code: 'ENOENT', error: 'No such file' },
    '/project/locked.js': { success: false, code: 'EACCES', error: 'Access denied' },
    '/project/offline.js': new Error('Disk temporarily offline'),
    '/project/directory': { success: false, code: 'EISDIR', error: 'Is a directory' },
  } })
  const active = tab('/project/a.js', 'stale active'), inactive = tab('/project/b.js', 'stale inactive')
  const manual = tab('/project/manual.js', 'stale manual'), locked = tab('/project/locked.js', 'last known locked'), offline = tab('/project/offline.js', 'last known offline')
  f.state.openTabs = [active, inactive, manual, tab('/project/deleted.js', 'deleted data'), locked, offline]
  const result = await f.agent.restoreEditorState({ currentFile: '/project/a.js', openTabs: [] }, {
    changedPaths: ['/project/a.js', '/project/b.js', '/project/deleted.js', '/project/directory'],
    isCurrent: () => true,
  })

  assert.equal(active.model.getValue(), 'restored active')
  assert.equal(inactive.model.getValue(), 'restored inactive', 'Inactive Monaco models must not keep stale code')
  assert.equal(manual.model.getValue(), 'still open manual file')
  assert.ok(f.state.openTabs.includes(manual), 'A rollback must retain tabs opened after the checkpoint')
  assert.equal(f.state.getTab('/project/deleted.js'), undefined)
  assert.ok(f.state.openTabs.includes(locked))
  assert.equal(locked.model.getValue(), 'last known locked')
  assert.ok(f.state.openTabs.includes(offline))
  assert.equal(offline.model.getValue(), 'last known offline')
  assert.ok(result.errors.some(error => /denied|locked|locked\.js|permiso/i.test(String(error))))
  assert.ok(result.errors.some(error => /offline/i.test(String(error))))
  assert.equal(result.errors.some(error => String(error).startsWith('/project/directory:')), false, 'A changed directory that is not an editor tab is not a failed editor refresh')
  assert.equal(f.calls.some(call => call[0] === 'write'), false)
  assert.deepEqual(f.calls.filter(call => call[0] === 'closeTab').map(call => call[1]), ['/project/deleted.js'])
})

test('originally unsaved tab content is reopened in memory without overwriting restored disk files', async () => {
  const f = runtime()
  const manual = tab('/project/manual.js', 'manual model remains')
  f.state.openTabs = [manual]
  const result = await f.agent.restoreEditorState({
    currentFile: '/project/original-unsaved.js',
    openTabs: [{ path: '/project/original-unsaved.js', content: 'unsaved pre-turn buffer', saved: false }],
  }, { changedPaths: ['/project/a.js'], isCurrent: () => true })

  assert.equal(result.errors.length, 0)
  const recovered = f.state.getTab('/project/original-unsaved.js')
  assert.ok(recovered)
  assert.equal(recovered.content, 'unsaved pre-turn buffer')
  assert.equal(recovered.saved, false)
  assert.ok(f.state.openTabs.includes(manual))
  assert.equal(f.calls.some(call => call[0] === 'write'), false, 'A recovered unsaved buffer must never be written to disk')
})

test('a stale editor reload cannot update models after workspace ownership changes', async () => {
  const f = runtime(), read = deferred()
  const original = tab('/project/a.js', 'current editor buffer')
  f.state.openTabs = [original]
  let current = true
  f.context.window.api.agentReadFile = async filename => { f.calls.push(['read', filename]); return read.promise }
  const pending = f.agent.restoreEditorState({ currentFile: '/project/a.js', openTabs: [] }, { changedPaths: ['/project/a.js'], isCurrent: () => current })
  await flush()
  current = false
  read.resolve({ success: true, content: 'old workspace disk contents' })
  await pending
  assert.equal(original.model.getValue(), 'current editor buffer')
  assert.equal(original.content, 'current editor buffer')
})

test('Reject uses the checkpoint owner captured when its diff bar was created instead of writing old content directly', async () => {
  const f = runtime()
  f.agent._currentCheckpointId = 'cp-1'
  f.agent._activeTurn = { userMessageId: 'user-1', checkpointId: 'cp-1' }
  f.agent._showDiffBar('/project/a.js', 'obsolete text snapshot', 3, 2)
  const reject = f.wrap.querySelector('.editor-diff-btn--reject')
  assert.ok(reject)
  const rollbacks = []
  f.agent.rollbackToUserMessage = async id => { rollbacks.push(id); return { success: true } }
  f.agent._currentCheckpointId = 'cp-2'
  f.agent._activeTurn = { userMessageId: 'user-2', checkpointId: 'cp-2' }
  await reject.onclick()

  assert.deepEqual(rollbacks, ['user-1'])
  assert.equal(f.calls.some(call => call[0] === 'write'), false)
})

test('a restore IPC error preserves history and reports failure without refreshing editors', async () => {
  const f = runtime()
  const original = JSON.stringify(f.agent.messages)
  f.checkpointManager.restoreMany = async () => { throw new Error('Disk restore could not complete') }
  const result = await f.agent.rollbackToUserMessage('user-1')

  assert.equal(result.success, false)
  assert.equal(JSON.stringify(f.agent.messages), original)
  assert.deepEqual(f.removed, [])
  assert.equal(f.calls.some(call => call[0] === 'read'), false)
  assert.ok(f.statuses.some(([message]) => /Disk restore could not complete/.test(message)))
})

test('typing while a restored file is being read keeps the newer unsaved model', async () => {
  const f = runtime(), read = deferred()
  const original = tab('/project/a.js', 'initial saved buffer')
  f.state.openTabs = [original]
  f.context.window.api.agentReadFile = async () => read.promise
  const pending = f.agent.restoreEditorState(null, { changedPaths: ['/project/a.js'], isCurrent: () => true })
  await flush()
  original.saved = false
  original.content = 'new user typing'
  original.model.setValue('new user typing')
  read.resolve({ success: true, content: 'restored disk contents' })
  const result = await pending

  assert.equal(original.content, 'new user typing')
  assert.equal(original.model.getValue(), 'new user typing')
  assert.equal(original.saved, false)
  assert.ok(result.errors.some(error => /sin guardar|unsaved/i.test(String(error))))
})

test('workspace changes while a tool finishes prevent rollback from starting against the new project', async () => {
  const f = runtime(), tool = deferred()
  f.agent._inFlightTools.add(tool.promise)
  tool.promise.finally(() => f.agent._inFlightTools.delete(tool.promise))
  const pending = f.agent.rollbackToUserMessage('user-1')
  await flush()
  f.state.currentFolder = '/other-project'
  f.agent._workspaceGeneration++
  tool.resolve()
  const result = await pending

  assert.equal(result.success, false)
  assert.equal(f.calls.some(call => call[0] === 'restoreMany'), false)
  assert.equal(f.calls.some(call => call[0] === 'ensureWorkspace'), false)
})
