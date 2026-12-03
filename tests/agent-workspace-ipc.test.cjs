const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { createWorkspaceGuard } = require('../src/main/security/workspace-guard')
const { registerAgentWorkspaceIpc } = require('../src/main/agent-workspace-ipc.cjs')

function loadPreload(ipc) {
  let api
  const source = fs.readFileSync(path.join(__dirname, '../src/main/preload.js'), 'utf8')
  vm.runInNewContext(source, {
    require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (_name, value) => { api = value } } }),
  })
  return api
}

function bridge(workspace, userData) {
  const handlers = new Map(), changes = [], contents = new EventEmitter(), frame = {}
  let destroyed = false
  contents.mainFrame = frame
  const window = new EventEmitter()
  window.isDestroyed = () => destroyed
  Object.defineProperty(window, 'webContents', { get() { if (destroyed) throw new Error('Object has been destroyed'); return contents } })
  const guard = createWorkspaceGuard()
  const registered = registerAgentWorkspaceIpc({
    ipcMain: { handle(channel, fn) { assert.equal(handlers.has(channel), false, channel); handlers.set(channel, fn) } },
    app: { getPath(name) { assert.equal(name, 'userData'); return userData } },
    workspaceGuard: guard, getMainWindow: () => window,
    onWorkspaceChanged: root => changes.push(root),
  })
  const event = { sender: contents, senderFrame: frame }
  const invoke = (channel, args = [], senderEvent = event) => Promise.resolve().then(() => {
    assert.equal(handlers.has(channel), true, `Registered IPC channel ${channel}`)
    return handlers.get(channel)(senderEvent, ...args)
  })
  const ipc = new EventEmitter()
  ipc.invoke = (channel, ...args) => invoke(channel, args)
  const api = loadPreload(ipc)
  return { api, guard, handlers, changes, registered, contents, window, event, invoke, close: () => { destroyed = true } }
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nvcode-workspace-ipc-'))
  const workspace = path.join(base, 'project'), userData = path.join(base, 'user-data'), other = path.join(base, 'other-project')
  fs.mkdirSync(workspace)
  fs.mkdirSync(other)
  t.after(() => {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('nvcode-workspace-ipc-'))
    fs.rmSync(base, { recursive: true, force: true })
  })
  return { ...bridge(workspace, userData), workspace, other, userData, restart: () => bridge(workspace, userData) }
}

test('the real preload and registered IPC read existing hidden project files and persist a restorable edit across restart', async t => {
  const app = fixture(t)
  const file = path.join(app.workspace, '.config', 'nested', 'existing.vue')
  const original = '<template>Existing UI</template>\r\n<script>const keep = true</script>\r\n'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)
  const selected = await app.api.agentSetWorkspace(app.workspace)
  assert.equal(selected.success, true)
  assert.equal(selected.root, fs.realpathSync.native(app.workspace))
  assert.deepEqual(app.changes, [selected.root])
  const read = await app.api.agentReadFile('.config/nested/existing.vue')
  assert.equal(read.success, true)
  assert.equal(read.content, original)
  assert.equal(read.path, file)
  const found = await app.api.agentSearch('Existing UI', '.')
  assert.equal(found.results[0].path, file)

  const cp = await app.api.agentCheckpointCreate(selected.root, {
    label: 'Modify existing UI', paths: [file], meta: { conversationId: 'conversation-1', messageId: 'user-1' },
  })
  assert.ok(cp.id)
  const updated = original.replace('Existing UI', 'Updated UI')
  assert.equal((await app.api.agentWriteFile('.config/nested/existing.vue', updated)).success, true)
  await app.api.agentCheckpointFinalize(selected.root, cp.id, [file])
  await app.api.agentCheckpointStats(selected.root, cp.id, file, 1, 1)
  await app.api.agentCheckpointMeta(selected.root, cp.id, { completed: true })
  const conversation = {
    id: 'conversation-1', title: 'Improve existing project', provider: 'ollama', model: 'local-code', status: 'complete',
    messages: [
      { id: 'user-1', role: 'user', content: 'Update my existing component', checkpointId: cp.id },
      { id: 'assistant-1', role: 'assistant', content: 'Updated the existing component.', status: 'complete',
        toolResults: [{ tool: 'write_file', path: file, status: 'done' }] },
    ],
  }
  await app.api.agentHistorySaveConversation(selected.root, conversation)

  const restarted = app.restart()
  await restarted.api.agentSetWorkspace(app.workspace)
  const loaded = await restarted.api.agentHistoryLoad(app.workspace)
  assert.deepEqual(loaded.conversations[0].messages, conversation.messages)
  assert.equal(loaded.conversations[0].model, 'local-code')
  assert.equal(loaded.checkpoints[0].id, cp.id)
  assert.equal(loaded.checkpoints[0].status, 'ready')
  assert.equal(loaded.checkpoints[0].meta.completed, true)
  const restored = await restarted.api.agentCheckpointRestore(app.workspace, [cp.id])
  assert.equal(restored.success, true, JSON.stringify(restored))
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  const after = await restarted.api.agentHistoryLoad(app.workspace)
  assert.equal(after.checkpoints[0].status, 'restored')
  assert.deepEqual(after.conversations[0].messages, conversation.messages)
  assert.equal(fs.existsSync(path.join(app.workspace, '.ai_checkpoints.json')), false)
  assert.equal(fs.existsSync(path.join(app.userData, 'agent-history')), true)
})

test('all filesystem routes resolve relative paths consistently and create_file cannot replace an existing file', async t => {
  const app = fixture(t)
  await app.api.agentSetWorkspace(app.workspace)
  assert.equal((await app.api.agentCreateDir('src/hidden/.docs')).success, true)
  assert.equal((await app.api.agentCreateFile('src/current.txt', 'first\nold\nlast\n')).success, true)
  const existing = await app.api.agentCreateFile('src/current.txt', 'overwrite')
  assert.equal(existing.success, false)
  assert.equal(existing.code, 'EEXIST')
  assert.equal((await app.api.agentSearchReplace('src/current.txt', 'old', 'new')).success, true)
  const diff = '--- current.txt\n+++ current.txt\n@@ -1,3 +1,3 @@\n first\n-new\n+patched\n last\n'
  assert.equal((await app.api.agentApplyDiff('src/current.txt', diff)).success, true)
  assert.equal((await app.api.agentReadFile('src/current.txt', { startLine: 2, endLine: 2 })).content, 'patched')
  assert.equal((await app.api.agentListFiles('src')).files.some(file => file.name === 'hidden'), true)
  assert.equal((await app.api.agentGetProjectStructure('.', 8)).success, true)
  assert.equal((await app.api.agentReadDirRecursive('.')).entries.some(entry => entry.path.endsWith('current.txt')), true)
  assert.equal((await app.api.agentMoveFile('src/current.txt', 'docs/moved.txt')).success, true)
  assert.equal((await app.api.agentDeleteFile('docs/moved.txt')).success, true)
  assert.equal((await app.api.agentDeleteDirectory('src/hidden')).success, true)
  assert.equal((await app.api.agentReadFile('docs/moved.txt')).code, 'ENOENT')
})

test('every agent filesystem, workspace and history IPC rejects preview windows, subframes and closed windows', async t => {
  const app = fixture(t)
  await app.api.agentSetWorkspace(app.workspace)
  const preview = { sender: new EventEmitter(), senderFrame: {} }
  const iframe = { sender: app.contents, senderFrame: {} }
  for (const channel of app.handlers.keys()) {
    assert.ok(channel.startsWith('agent:') || channel.startsWith('agent-history:'))
    await assert.rejects(app.invoke(channel, [], preview), /proyecto principal/, channel)
    await assert.rejects(app.invoke(channel, [], iframe), /proyecto principal/, channel)
  }
  app.close()
  for (const channel of app.handlers.keys()) await assert.rejects(app.invoke(channel), /ventana.*cerrada/, channel)
})

test('project selection is acknowledged before tools, and switching projects isolates history and denies old paths', async t => {
  const app = fixture(t)
  assert.equal((await app.api.agentReadFile('file.txt')).success, false)
  await assert.rejects(app.api.agentSetWorkspace('relative-project'), /carpeta.*válida/)
  await app.api.agentSetWorkspace(app.workspace)
  await app.api.agentCreateFile('file.txt', 'project one')
  await app.api.agentHistorySaveConversation(app.workspace, { id: 'first-project', messages: [{ role: 'user', content: 'First' }] })
  const selected = await app.api.agentSetWorkspace(app.other)
  assert.equal(selected.root, fs.realpathSync.native(app.other))
  assert.deepEqual((await app.api.agentHistoryLoad(app.other)).conversations, [])
  assert.equal((await app.api.agentReadFile(path.join(app.workspace, 'file.txt'))).success, false)
  await assert.rejects(app.api.agentHistoryLoad(app.workspace), /proyecto seleccionado/)
  const cleared = await app.api.agentSetWorkspace(null)
  assert.deepEqual(cleared, { success: true, root: null })
  assert.equal((await app.api.agentReadFile('.')).success, false)
  assert.equal(app.changes.at(-1), null)
})

test('checkpoint route arguments preserve added paths, metadata, stats and exact restore behavior', async t => {
  const app = fixture(t)
  await app.api.agentSetWorkspace(app.workspace)
  const file = path.join(app.workspace, 'existing.txt'), added = path.join(app.workspace, 'new.txt')
  fs.writeFileSync(file, 'before')
  const checkpoint = await app.api.agentCheckpointCreate(app.workspace, { paths: [file], label: 'Before turn' })
  await app.api.agentCheckpointAddPaths(app.workspace, checkpoint.id, [added])
  await app.api.agentWriteFile(file, 'after')
  await app.api.agentCreateFile(added, 'created')
  await app.api.agentCheckpointFinalize(app.workspace, checkpoint.id)
  await app.api.agentCheckpointStats(app.workspace, checkpoint.id, file, 2, 1)
  const meta = await app.api.agentCheckpointMeta(app.workspace, checkpoint.id, { conversationId: 'chat', messageId: 'turn' })
  assert.equal(meta.meta.messageId, 'turn')
  assert.deepEqual(meta.entries.find(entry => entry.path === file).stats, { added: 2, removed: 1 })
  const restored = await app.api.agentCheckpointRestore(app.workspace, [checkpoint.id])
  assert.equal(restored.success, true)
  assert.equal(fs.readFileSync(file, 'utf8'), 'before')
  assert.equal(fs.existsSync(added), false)
  await app.api.agentCheckpointRemove(app.workspace, [checkpoint.id])
  assert.deepEqual((await app.api.agentHistoryLoad(app.workspace)).checkpoints, [])
  const second = await app.api.agentCheckpointCreate(app.workspace, { paths: [file] })
  assert.ok(second.id)
  await app.api.agentCheckpointClear(app.workspace)
  await app.api.agentHistorySaveConversation(app.workspace, { id: 'chat', messages: [] })
  assert.equal(await app.api.agentHistoryDeleteConversation(app.workspace, 'chat'), true)
  const loaded = await app.api.agentHistoryLoad(app.workspace)
  assert.deepEqual(loaded.checkpoints, [])
  assert.deepEqual(loaded.conversations, [])
})

test('all twelve new preload APIs forward their exact registered channel and positional arguments', async () => {
  const ipc = new EventEmitter(), calls = []
  ipc.invoke = (...args) => { calls.push(args); return Promise.resolve('reply') }
  const api = loadPreload(ipc), root = 'C:\\project', options = { paths: ['src/file.js'] }, conversation = { id: 'chat', messages: [] }
  const cases = [
    ['agentSetWorkspace', 'agent:setWorkspace', [root]],
    ['agentHistoryLoad', 'agent-history:load', [root]],
    ['agentHistorySaveConversation', 'agent-history:saveConversation', [root, conversation]],
    ['agentHistoryDeleteConversation', 'agent-history:deleteConversation', [root, 'chat']],
    ['agentCheckpointCreate', 'agent-history:checkpointCreate', [root, options]],
    ['agentCheckpointAddPaths', 'agent-history:checkpointAddPaths', [root, 'cp', ['file']]],
    ['agentCheckpointFinalize', 'agent-history:checkpointFinalize', [root, 'cp', ['file']]],
    ['agentCheckpointMeta', 'agent-history:checkpointMeta', [root, 'cp', { messageId: 'turn' }]],
    ['agentCheckpointStats', 'agent-history:checkpointStats', [root, 'cp', 'file', 3, 2]],
    ['agentCheckpointRestore', 'agent-history:checkpointRestore', [root, ['cp']]],
    ['agentCheckpointRemove', 'agent-history:checkpointRemove', [root, ['cp']]],
    ['agentCheckpointClear', 'agent-history:checkpointClear', [root]],
  ]
  for (const [method, channel, args] of cases) {
    assert.equal(await api[method](...args), 'reply')
    assert.deepEqual(calls.at(-1), [channel, ...args])
  }
})
