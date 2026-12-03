const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { createWorkspaceGuard } = require('../src/main/security/workspace-guard')
const { registerAgentWorkspaceIpc } = require('../src/main/agent-workspace-ipc.cjs')

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')

async function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nvcode-agent-file-ops-'))
  const workspace = path.join(base, 'project')
  fs.mkdirSync(workspace)
  t.after(() => {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('nvcode-agent-file-ops-'))
    fs.rmSync(base, { recursive: true, force: true })
  })
  const put = (relative, content) => {
    const file = path.join(workspace, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
  }
  const handlers = new Map(), contents = { mainFrame: {} }, ipc = new EventEmitter()
  registerAgentWorkspaceIpc({ ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    app: { getPath: () => path.join(base, 'user-data') }, workspaceGuard: createWorkspaceGuard(),
    getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }) })
  ipc.invoke = (channel, ...args) => Promise.resolve().then(() => {
    const callback = handlers.get(channel)
    if (!callback) throw new Error('Unexpected IPC: ' + channel)
    return callback({ sender: contents, senderFrame: contents.mainFrame }, ...args)
  })
  let api
  vm.runInNewContext(read('src/main/preload.js'), {
    require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (_name, value) => { api = value } } }),
  })
  const context = { window: { api }, localStorage: { getItem: () => null, setItem() {} },
    AbortController, setTimeout, clearTimeout, console,
    escapeHtml: value => String(value), renderMarkdown: value => String(value), estimateTokens: () => 0, icon: () => '',
    MemoryManager: { read: async () => ({ success: true, content: '' }) },
  }
  for (const file of ['utils/checkpoint-manager.js', 'utils/agent-tool-protocol.js', 'utils/edit-evidence.js', 'utils/agent-task-state.js']) {
    vm.runInNewContext(read('src/renderer/' + file).replace(/^export /gm, ''), context)
  }
  vm.runInNewContext(read('src/renderer/state.js').replace(/^export /gm, '') + '\nthis.stateValue = state', context)
  vm.runInNewContext(read('src/renderer/components/ai-agent.js').replace(/^import .*?;\r?\n/gm, '').replace(/^export /gm, '') + '\nthis.Agent = AIAgent;this.checkpoints = checkpointManager', context)
  const state = context.stateValue
  state.currentFolder = workspace
  const models = new Map(), events = [], disposed = []
  const uriFor = file => 'inmemory:///' + file.replace(/\\/g, '/')
  let activeModel = null
  const monaco = {
    Uri: { parse: value => value },
    editor: {
      getModel: uri => models.get(String(uri)),
      createModel(content, language, uri) {
        const model = {
          uri: String(uri), content, language, disposed: false,
          getValue() { return this.content }, getLanguageId() { return this.language }, isDisposed() { return this.disposed },
          setValue(value) { this.content = value; if (activeModel === this && state.currentFile) state.markDirty(state.currentFile) },
          dispose() { this.disposed = true; models.delete(this.uri); disposed.push(this.uri) },
        }
        models.set(String(uri), model)
        return model
      },
    },
  }
  state.monacoRef = monaco
  state.editorInstance = { getValue: () => activeModel?.getValue() || '', getModel: () => activeModel }
  state.on('fileOpened', ({ filePath, content }) => {
    events.push(['fileOpened', filePath])
    let model = models.get(uriFor(filePath))
    if (!model) model = monaco.editor.createModel(content, 'plaintext', uriFor(filePath))
    else if (model.getValue() !== content) model.setValue(content)
    activeModel = model
    // Mirrors the real editor: tab.model remains null, model lives in Monaco.
  })
  state.on('editorClear', () => { activeModel = null })
  const node = { innerHTML: '' }
  const container = { querySelector: () => node, querySelectorAll: () => [] }
  const agent = new context.Agent({ container, state })
  Object.assign(agent, { confirmDelete: false, confirmCommands: false,
    updateUIState() {}, updateContextDisplay() {}, renderMessages() {}, updateBadge() {}, switchTab() {},
    appendSystemNote() {}, showStatus() {}, attachRollbackActionToUserMessage() {},
    showEditorDiff() {}, renderFileDiff() {}, _clearEditorDiff() {},
    addToolStep: () => ({}), updateToolStep() {},
  })
  await agent.loadSession()
  const begin = () => {
    const user = { id: 'user-' + agent.messages.length, role: 'user', content: 'Actualiza los archivos del proyecto', status: 'running' }
    agent.messages.push(user)
    agent.activeConversation ||= 'file-operation-chat'
    agent.abortController = new AbortController()
    agent._activeTurn = { userMessageId: user.id, workspace, userRequest: user.content }
    agent._currentCheckpointId = null
    return user
  }
  return { base, workspace, put, agent, state, models, disposed, events, api, checkpoints: context.checkpoints, begin,
    async tool(tool, params) { return agent.runToolCall({ tool, params }, {}, agent.abortController.signal) },
    open(file) { state.openFile(file, fs.readFileSync(file, 'utf8')) },
    type(content) { activeModel.setValue(content) },
    model(file) { return models.get(uriFor(file)) },
  }
}

test('directory deletion closes descendants, keeps sibling-prefix buffers and restores inactive dirty text', async t => {
  const f = await fixture(t)
  const keep = f.put('folder-copy/keep.txt', 'keep on disk')
  const first = f.put('folder/first.txt', 'first on disk')
  const nested = f.put('folder/nested/second.txt', 'second on disk')
  f.open(keep); f.type('keep unsaved')
  f.open(nested); f.type('second unsaved')
  f.open(first)
  assert.equal(f.state.getTab(nested).model, null)
  const user = f.begin()
  assert.equal(await f.tool('delete_directory', { path: 'folder' }), true)
  assert.equal(fs.existsSync(path.join(f.workspace, 'folder')), false)
  assert.deepEqual([...f.state.openTabs].map(tab => tab.path), [keep])
  assert.equal(f.agent.getOpenTabContent(keep), 'keep unsaved')
  assert.equal(f.state.getTab(keep).saved, false)
  assert.equal(f.model(nested), undefined)
  const checkpoint = f.checkpoints.getById(user.checkpointId)
  assert.equal(checkpoint.meta.editorState.openTabs.find(tab => tab.path === nested).content, 'second unsaved')
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep on disk')
  // The user closes the unrelated dirty buffer before requesting restoration.
  f.state.closeTab(keep)
  const restore = await f.agent.rollbackToUserMessage(user.id)
  assert.equal(restore.success, true, JSON.stringify(restore))
  assert.equal(fs.readFileSync(nested, 'utf8'), 'second on disk')
  assert.equal(f.agent.getOpenTabContent(nested), 'second unsaved')
  assert.equal(f.state.getTab(nested).saved, false)
  assert.ok(f.agent.messages.some(message => message.id === user.id))
})

test('moving a folder carries all live buffers, retargets Monaco URIs and restores original disk plus unsaved text', async t => {
  const f = await fixture(t)
  const first = f.put('source/first.txt', 'first on disk')
  const nested = f.put('source/nested/second.txt', 'second on disk')
  const binary = Buffer.from([0, 255, 128, 42])
  f.put('source/.cache/bytes.bin', binary)
  const keep = f.put('source-copy/keep.txt', 'keep')
  f.open(first); f.type('first unsaved')
  f.open(nested); f.type('second unsaved')
  const oldFirstModel = f.model(first), oldNestedModel = f.model(nested)
  const user = f.begin()
  assert.equal(await f.tool('move_file', { source: 'source', destination: 'renamed' }), true)
  const movedFirst = path.join(f.workspace, 'renamed/first.txt')
  const movedNested = path.join(f.workspace, 'renamed/nested/second.txt')
  assert.equal(fs.existsSync(path.join(f.workspace, 'source')), false)
  assert.equal(fs.readFileSync(movedFirst, 'utf8'), 'first unsaved')
  assert.equal(fs.readFileSync(movedNested, 'utf8'), 'second unsaved')
  assert.deepEqual(fs.readFileSync(path.join(f.workspace, 'renamed/.cache/bytes.bin')), binary)
  assert.equal(f.state.currentFile, movedNested)
  assert.equal(f.state.editorInstance.getModel().uri, 'inmemory:///' + movedNested.replace(/\\/g, '/'))
  assert.equal(f.state.getTab(movedFirst).saved, true)
  assert.equal(f.state.getTab(movedNested).saved, true)
  assert.equal(oldFirstModel.disposed, true)
  assert.equal(oldNestedModel.disposed, true)
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep')
  const restore = await f.agent.rollbackToUserMessage(user.id)
  assert.equal(restore.success, true, JSON.stringify(restore))
  assert.equal(fs.existsSync(path.join(f.workspace, 'renamed')), false)
  assert.equal(fs.readFileSync(first, 'utf8'), 'first on disk')
  assert.equal(fs.readFileSync(nested, 'utf8'), 'second on disk')
  assert.equal(f.agent.getOpenTabContent(first), 'first unsaved')
  assert.equal(f.agent.getOpenTabContent(nested), 'second unsaved')
  assert.equal(f.state.getTab(first).saved, false)
  assert.equal(f.state.getTab(nested).saved, false)
  assert.deepEqual(fs.readFileSync(path.join(f.workspace, 'source/.cache/bytes.bin')), binary)
})

test('create and delete use canonical paths without closing sibling-prefix tabs', async t => {
  const f = await fixture(t)
  f.put('src/keep.txt', 'keep')
  const user = f.begin()
  assert.equal(await f.tool('create_file', { path: 'src/new.txt', content: 'created' }), true)
  const created = fs.realpathSync.native(path.join(f.workspace, 'src/new.txt'))
  assert.equal(f.state.currentFile, created)
  assert.equal(f.agent.getOpenTabContent(created), 'created')
  const keep = f.put('src/new.txt-copy', 'neighbour')
  f.open(keep)
  assert.equal(await f.tool('delete_file', { path: 'src/new.txt' }), true)
  assert.equal(fs.existsSync(created), false)
  assert.equal(f.state.getTab(created), undefined)
  assert.ok(f.state.getTab(keep))
  const restore = await f.agent.rollbackToUserMessage(user.id)
  assert.equal(restore.success, true, JSON.stringify(restore))
  assert.equal(fs.existsSync(created), false) // It did not exist before the turn.
  assert.equal(fs.readFileSync(keep, 'utf8'), 'neighbour')
})

test('a rejected move leaves dirty source files unsaved and creates no checkpoint or directories', async t => {
  const f = await fixture(t)
  const source = f.put('source.txt', 'disk source')
  const destination = f.put('taken.txt', 'keep destination')
  const nested = f.put('folder/child.txt', 'disk child')
  f.put('taken-folder/keep.txt', 'keep folder')
  f.open(source); f.type('unsaved source')
  f.open(nested); f.type('unsaved child')
  f.begin()
  assert.equal(await f.tool('move_file', { source: 'source.txt', destination: 'taken.txt' }), false)
  assert.equal(await f.tool('move_file', { source: 'folder', destination: 'taken-folder' }), false)
  assert.equal(fs.readFileSync(source, 'utf8'), 'disk source')
  assert.equal(fs.readFileSync(nested, 'utf8'), 'disk child')
  assert.equal(fs.readFileSync(destination, 'utf8'), 'keep destination')
  assert.equal(f.agent.getOpenTabContent(source), 'unsaved source')
  assert.equal(f.agent.getOpenTabContent(nested), 'unsaved child')
  assert.equal(f.state.getTab(source).saved, false)
  assert.equal(f.state.getTab(nested).saved, false)
  assert.equal(f.checkpoints.getAll().length, 0)
})
