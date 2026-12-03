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
const flush = async () => { for (let index = 0; index < 20; index++) await Promise.resolve() }
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nvcode-agent-workflow-'))
  const workspace = path.join(base, 'project'), other = path.join(base, 'other-project')
  fs.mkdirSync(workspace)
  fs.mkdirSync(other)
  t.after(() => {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('nvcode-agent-workflow-'))
    fs.rmSync(base, { recursive: true, force: true })
  })
  const put = (name, content) => {
    const file = path.join(workspace, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
  }
  const historyDirectory = path.join(base, 'user-data')
  async function agentRuntime(responses = []) {
    const handlers = new Map(), trace = [], contents = { mainFrame: {} }, events = new EventEmitter()
    const guard = createWorkspaceGuard()
    registerAgentWorkspaceIpc({
      ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
      app: { getPath: () => historyDirectory }, workspaceGuard: guard,
      getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
    })
    handlers.set('agent:runCommandLive', async () => ({ success: true, stdout: 'actual command result', stderr: '', exitCode: 0 }))
    handlers.set('agent:runCommand', async () => ({ success: true, stdout: 'actual command result', stderr: '', exitCode: 0 }))
    const ipc = new EventEmitter()
    ipc.invoke = (channel, ...args) => Promise.resolve().then(async () => {
      trace.push({ channel, args })
      const callback = handlers.get(channel)
      if (!callback) throw new Error('Missing workflow IPC channel: ' + channel)
      return callback({ sender: contents, senderFrame: contents.mainFrame }, ...args)
    })
    let api
    vm.runInNewContext(read('src/main/preload.js'), {
      require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (_name, value) => { api = value } } }),
    })
    const frames = new Map()
    let nextFrame = 0
    const context = {
      window: { api, requestAnimationFrame: callback => { const id = ++nextFrame; frames.set(id, callback); return id }, cancelAnimationFrame: id => frames.delete(id) },
      localStorage: { getItem: () => null, setItem() {} },
      AbortController, setTimeout, clearTimeout, console,
      escapeHtml: value => String(value), renderMarkdown: value => '<p>' + value + '</p>',
      estimateTokens: () => 0, icon: () => '<svg></svg>',
      MemoryManager: { read: async () => ({ success: true, content: '' }), write: async () => ({ success: true }) },
    }
    vm.runInNewContext(read('src/renderer/utils/frame-batcher.js').replace(/^export /gm, ''), context)
    vm.runInNewContext(read('src/renderer/utils/checkpoint-manager.js').replace(/^export /gm, ''), context)
    vm.runInNewContext(read('src/renderer/utils/agent-tool-protocol.js').replace(/^export /gm, ''), context)
    vm.runInNewContext(read('src/renderer/utils/edit-evidence.js').replace(/^export /gm, ''), context)
    vm.runInNewContext(read('src/renderer/utils/agent-task-state.js').replace(/^export /gm, ''), context)
    const source = read('src/renderer/components/ai-agent.js').replace(/^import .*?;\r?\n/gm, '').replace(/^export /gm, '')
    vm.runInNewContext(source + '\nthis.Agent = AIAgent;this.checkpoints = checkpointManager', context)
    const input = { value: '', style: {} }, historyList = { innerHTML: '' }, messagesNode = { innerHTML: '' }
    const container = {
      querySelector: selector => ({ '#ai-input': input, '#ai-history-list': historyList, '#ai-messages': messagesNode })[selector] || null,
      querySelectorAll: () => [],
    }
    const state = {
      settings: { maxIterations: 8 }, currentFolder: workspace, aiModel: 'deterministic-provider', openTabs: [],
      emit: (name, ...args) => events.emit(name, ...args),
      on(name, callback) { events.on(name, callback); return () => events.removeListener(name, callback) },
      getTab(file) { return this.openTabs.find(tab => tab.path === file) },
      openFile(file, content) { let tab = this.getTab(file); if (!tab) this.openTabs.push(tab = { path: file, saved: true }); tab.content = content },
    }
    const agent = new context.Agent({ container, state }), steps = [], notes = [], statuses = [], providerCalls = []
    Object.assign(agent, {
      buildSystemPrompt: () => 'Use the existing project and actual tool results.',
      buildUserMessage: value => value,
      updateUIState() {}, updateContextDisplay() {}, updateBadge() {}, renderMessages() {}, switchTab() {},
      updateStreamingMessage() {}, finalizeMessage() {}, renderFileDiff() {}, showEditorDiff() {}, highlightDiff() {},
      attachRollbackActionToUserMessage() {}, scrollToBottom() {},
      showStatus: (...args) => statuses.push(args), appendSystemNote: text => notes.push(text),
      syncEditorIfOpen(file, content) { const tab = state.getTab(file); if (tab) tab.content = content },
      closeTabIfOpen(file) { state.openTabs = state.openTabs.filter(tab => tab.path !== file) },
      appendMessage(messageOrRole, text = '') {
        const content = { textContent: typeof messageOrRole === 'object' ? messageOrRole.displayContent || messageOrRole.content : text,
          innerHTML: '', classList: { remove() {} } }
        return { isConnected: true, querySelector: () => content }
      },
      addToolStep(_parent, status, tool) { const step = { status, tool, changes: [status] }; steps.push(step); return step },
      updateToolStep(step, status) { step.status = status; step.changes.push(status) },
      requestConfirmation: async () => true,
    })
    let responseIndex = 0
    agent.streamWithRecovery = async (messages, onToken, signal) => {
      providerCalls.push(JSON.parse(JSON.stringify(messages)))
      const response = responses[responseIndex++]
      if (typeof response === 'function') return response({ messages, onToken, signal, agent })
      if (response === undefined) throw new Error('Mock provider requested an unexpected extra turn')
      onToken(response)
    }
    await agent.loadSession()
    return { agent, api, state, checkpoints: context.checkpoints, trace, handlers, steps, notes, statuses, input, providerCalls,
      async send(text = 'Improve my existing project') { input.value = text; await agent.handleSend(); await agent._conversationSaveQueue },
      async tool(tool, params) {
        if (!agent.abortController) agent.abortController = new AbortController()
        if (!agent._activeTurn) {
          const user = { id: 'direct-tool-turn', role: 'user', content: 'Tool test', displayContent: 'Tool test', status: 'running' }
          agent.messages.push(user)
          agent.activeConversation = 'direct-tool-chat'
          agent._activeTurn = { userMessageId: user.id, workspace }
        }
        return agent.runToolCall({ tool, params }, {}, agent.abortController.signal)
      },
    }
  }
  return { workspace, other, put, agentRuntime }
}

test('cloud native requests complete a read edit create delete cycle with paired IDs and durable restoration', async t => {
  const app = fixture(t)
  const existing = app.put('nested/current.txt', 'Original project\n')
  const obsolete = app.put('obsolete.txt', 'old')
  const calls = [
    { id: 'read-original', type: 'function', function: { name: 'read_file', arguments: '{"path":"nested/current.txt"}' } },
    { id: 'edit-current', type: 'function', function: { name: 'search_replace', arguments: '{"path":"nested/current.txt","search":"Original","replace":"Updated"}' } },
    { id: 'create-new', type: 'function', function: { name: 'create_file', arguments: '{"path":"src/new.js","content":"export const value = 1;"}' } },
    { id: 'delete-old', type: 'function', function: { name: 'delete_file', arguments: '{"path":"obsolete.txt"}' } },
  ]
  const run = await app.agentRuntime([
    ({ onToken }) => {
      for (const call of calls) onToken(JSON.stringify({ tool: call.function.name, params: JSON.parse(call.function.arguments) }))
      return { message: { role: 'assistant', content: '', tool_calls: calls }, metadata: { finishReason: 'tool_calls' } }
    },
    ({ messages, onToken }) => {
      const request = messages.find(message => message.tool_calls?.length === 4)
      assert.ok(request)
      for (const call of calls) assert.ok(messages.some(message => message.role === 'tool' && message.tool_call_id === call.id))
      onToken('Read the existing file, updated it, created the module and removed the obsolete file.')
    },
  ])
  run.agent.provider = 'deepseek'
  await run.send('Lee el archivo existente, actualízalo, crea el módulo y elimina obsolete.txt.')
  assert.equal(fs.readFileSync(existing, 'utf8'), 'Updated project\n')
  assert.equal(fs.readFileSync(path.join(app.workspace, 'src/new.js'), 'utf8'), 'export const value = 1;')
  assert.equal(fs.existsSync(obsolete), false)
  const count = run.agent.messages.length
  const restored = await run.agent.rollbackToUserMessage(run.agent.messages.find(message => message.role === 'user').id)
  assert.equal(restored.success, true)
  assert.equal(fs.readFileSync(existing, 'utf8'), 'Original project\n')
  assert.equal(fs.readFileSync(obsolete, 'utf8'), 'old')
  assert.equal(fs.existsSync(path.join(app.workspace, 'src/new.js')), false)
  assert.equal(run.agent.messages.length, count)
})

test('captured Qwen selection-call arguments cannot report success or wipe a file', async t => {
  const app = fixture(t)
  const file = app.put('index.html', '<title>GPU</title>')
  const run = await app.agentRuntime()
  run.state.currentFile = file
  const result = await run.tool('replace_selection', { path: 'index.html', search: '<title>GPU</title>', replace: '<title>GPU Pro</title>' })
  assert.equal(result, false)
  assert.equal(fs.readFileSync(file, 'utf8'), '<title>GPU</title>')
  assert.equal(run.checkpoints.getAll().length, 0)
  assert.ok(run.agent.messages.some(message => message.role === 'tool' && message.content.includes('newText')))
  assert.equal(run.steps.at(-1).status, 'error')
  assert.equal(await run.tool('write_file', { path: 'index.html' }), false)
  assert.equal(fs.readFileSync(file, 'utf8'), '<title>GPU</title>')
  assert.equal(run.checkpoints.getAll().length, 0)
})

test('a whole provider turn reads and edits existing nested content, creates a file, persists and rolls back after restart', async t => {
  const app = fixture(t)
  const file = app.put('.config/nested/component.vue', '<template>Existing page</template>\r\n')
  app.put('src/keep.js', 'untouched')
  const calls = [
    { tool: 'read_file', params: { path: '.config/nested/component.vue' } },
    { tool: 'search_replace', params: { path: '.config/nested/component.vue', search: 'Existing page', replace: 'Updated page' } },
    { tool: 'create_file', params: { path: 'docs/changes.md', content: 'Updated the existing component.' } },
  ]
  const running = await app.agentRuntime([calls.map(call => JSON.stringify(call)).join('\n'), 'Updated your existing component and added a note.'])
  await running.send()
  assert.match(fs.readFileSync(file, 'utf8'), /Updated page/)
  assert.equal(fs.readFileSync(path.join(app.workspace, 'src/keep.js'), 'utf8'), 'untouched')
  assert.equal(fs.existsSync(path.join(app.workspace, 'docs/changes.md')), true)
  assert.ok(running.agent.messages.some(message => message.role === 'tool' && message.content.includes('Existing page')))
  assert.equal(running.steps.filter(step => step.status === 'done').length, 3)
  const user = running.agent.messages.find(message => message.role === 'user')
  assert.ok(user.checkpointId)
  const id = running.agent.activeConversation, messages = JSON.parse(JSON.stringify(running.agent.messages))
  const restarted = await app.agentRuntime()
  assert.equal(restarted.agent.activeConversation, id)
  assert.deepEqual(JSON.parse(JSON.stringify(restarted.agent.messages)), messages)
  const rollback = await restarted.agent.rollbackToUserMessage(user.id)
  assert.equal(rollback.success, true, JSON.stringify(rollback))
  assert.equal(fs.readFileSync(file, 'utf8'), '<template>Existing page</template>\r\n')
  assert.equal(fs.existsSync(path.join(app.workspace, 'docs/changes.md')), false)
  assert.equal(restarted.agent.messages.length, messages.length)
  assert.equal(restarted.agent.messages.find(message => message.id === user.id).checkpointId, user.checkpointId)
  assert.equal(restarted.agent.messages.find(message => message.id === user.id).rollbackStatus, 'restored')
  const saved = (await restarted.api.agentHistoryLoad(app.workspace)).conversations[0]
  assert.equal(saved.messages.length, messages.length)
  assert.equal(saved.messages.find(message => message.id === user.id).rollbackStatus, 'restored')
})

test('writes to an existing file require a successful current-turn full read and cannot turn a read error into replacement', async t => {
  const app = fixture(t)
  const file = app.put('existing.txt', 'original')
  const run = await app.agentRuntime()
  assert.equal(await run.tool('write_file', { path: 'existing.txt', content: 'erase' }), false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'original')
  assert.ok(run.steps.at(-1).changes.includes('error'))
  assert.equal(run.steps.at(-1).changes.includes('done'), false)
  assert.equal(await run.tool('read_file', { path: 'existing.txt' }), true)
  assert.equal(await run.tool('write_file', { path: 'existing.txt', content: 'updated' }), true)
  assert.equal(fs.readFileSync(file, 'utf8'), 'updated')
  app.put('binary.dat', Buffer.from([0, 255, 1]))
  assert.equal(await run.tool('read_file', { path: 'binary.dat' }), false)
  assert.equal(await run.tool('write_file', { path: 'binary.dat', content: 'replacement' }), false)
  assert.deepEqual(fs.readFileSync(path.join(app.workspace, 'binary.dat')), Buffer.from([0, 255, 1]))
})

test('failed durable capture blocks the mutation and a failed tool is never presented as done', async t => {
  const app = fixture(t)
  const file = app.put('existing.txt', 'before')
  const run = await app.agentRuntime()
  assert.equal(await run.tool('read_file', { path: 'existing.txt' }), true)
  run.api.agentCheckpointCreate = async () => { throw new Error('Disk full while recording checkpoint') }
  assert.equal(await run.tool('write_file', { path: 'existing.txt', content: 'after' }), false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'before')
  assert.equal(run.steps.at(-1).status, 'error')
  assert.equal(run.steps.at(-1).changes.includes('done'), false)
  assert.equal(run.trace.some(call => call.channel === 'agent:writeFile'), false)
})

test('ordered tool batches wait for an earlier read before editing and then create dependent files', { timeout: 10000 }, async t => {
  const app = fixture(t)
  const file = app.put('current.txt', 'before')
  const run = await app.agentRuntime(), reading = deferred(), release = deferred()
  await run.tool('list_files', { path: '.' })
  const originalRead = run.api.agentReadFile
  let first = true
  run.api.agentReadFile = async (...args) => {
    if (args[0] === file && first) { first = false; reading.resolve(); await release.promise }
    return originalRead(...args)
  }
  const calls = [
    { tool: 'read_file', params: { path: 'current.txt' } },
    { tool: 'write_file', params: { path: 'current.txt', content: 'after' } },
    { tool: 'create_file', params: { path: 'new.txt', content: 'created after the edit' } },
  ]
  const batch = run.agent.runToolCallsInParallel(calls, {}, run.agent.abortController.signal)
  await reading.promise
  assert.equal(fs.readFileSync(file, 'utf8'), 'before')
  assert.equal(run.trace.some(call => call.channel === 'agent:writeFile' || call.channel === 'agent:createFile'), false)
  assert.equal(run.steps.some(step => step.tool === 'write_file'), false)
  release.resolve()
  await batch
  assert.equal(fs.readFileSync(file, 'utf8'), 'after')
  assert.equal(fs.readFileSync(path.join(app.workspace, 'new.txt'), 'utf8'), 'created after the edit')
  assert.ok(run.steps.filter(step => ['read_file', 'write_file', 'create_file'].includes(step.tool)).every(step => step.status === 'done'))
})

test('partial reads and manual changes cannot authorize overwriting a whole existing file', async t => {
  const app = fixture(t)
  const file = app.put('current.txt', 'first\nsecond\nthird')
  const run = await app.agentRuntime()
  assert.equal(await run.tool('read_file', { path: 'current.txt', start_line: 1, end_line: 1 }), true)
  assert.equal(await run.tool('write_file', { path: 'current.txt', content: 'replace everything' }), false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'first\nsecond\nthird')
  assert.equal(await run.tool('read_file', { path: 'current.txt' }), true)
  fs.writeFileSync(file, 'manual content after read')
  assert.equal(await run.tool('write_file', { path: 'current.txt', content: 'stale replacement' }), false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'manual content after read')
  assert.equal(run.steps.at(-1).changes.includes('done'), false)
})

test('a failed search replacement reports an error and preserves all existing bytes', async t => {
  const app = fixture(t)
  const file = app.put('current.txt', 'source that must remain')
  const run = await app.agentRuntime()
  await run.tool('read_file', { path: 'current.txt' })
  assert.equal(await run.tool('search_replace', { path: 'current.txt', search: 'invented source', replace: 'new text' }), false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'source that must remain')
  assert.equal(run.steps.at(-1).status, 'error')
  assert.equal(run.steps.at(-1).changes.includes('done'), false)
  assert.ok(run.agent.messages.some(message => message.role === 'tool' && /Error|FALLÓ|fall/i.test(message.content)))
})

test('a command tool waits for real completion and records actual output and exit failure', { timeout: 10000 }, async t => {
  const app = fixture(t)
  app.put('code.js', 'existing')
  const run = await app.agentRuntime(), output = deferred(), started = deferred()
  run.api.agentRunCommandLive = () => { started.resolve(); return output.promise }
  run.api.agentRunCommand = () => { started.resolve(); return output.promise }
  const tool = run.tool('run_command', { command: 'npm test' })
  await started.promise
  assert.equal(run.steps.some(step => step.status === 'done'), false)
  output.resolve({ success: false, stdout: 'real stdout', stderr: 'test failed on line 4', exitCode: 1 })
  assert.equal(await tool, false)
  assert.equal(run.steps.at(-1).status, 'error')
  assert.ok(run.agent.messages.some(message => message.role === 'tool' && /test failed on line 4|real stdout/.test(message.content)))
})

test('manual edits after an agent turn make rollback fail without erasing the chat or overwriting user work', async t => {
  const app = fixture(t)
  const file = app.put('current.txt', 'before')
  const run = await app.agentRuntime([
    JSON.stringify({ tool: 'read_file', params: { path: 'current.txt' } }) + '\n' + JSON.stringify({ tool: 'search_replace', params: { path: 'current.txt', search: 'before', replace: 'agent version' } }),
    'The file is updated.',
  ])
  await run.send()
  const messages = JSON.parse(JSON.stringify(run.agent.messages)), user = run.agent.messages.find(message => message.role === 'user')
  fs.writeFileSync(file, 'newer manual work')
  const rollback = await run.agent.rollbackToUserMessage(user.id)
  assert.equal(rollback.success, false)
  assert.ok(rollback.conflicts.length > 0)
  assert.equal(fs.readFileSync(file, 'utf8'), 'newer manual work')
  assert.deepEqual(JSON.parse(JSON.stringify(run.agent.messages)), messages)
  assert.ok(run.checkpoints.getById(user.checkpointId))
  assert.ok(run.statuses.some(([message, type]) => type === 'error' && /no.*restaur|conflict/i.test(message)))
})

test('one turn checkpoints directory creation, append, move, file deletion and directory deletion before exact rollback', async t => {
  const app = fixture(t)
  const source = app.put('src/current.txt', 'original\n')
  const obsolete = app.put('obsolete.txt', 'restore this deletion')
  fs.mkdirSync(path.join(app.workspace, 'old-empty'))
  const calls = [
    { tool: 'read_file', params: { path: 'src/current.txt' } },
    { tool: 'append_to_file', params: { path: 'src/current.txt', content: 'appended' } },
    { tool: 'create_directory', params: { path: 'generated/nested' } },
    { tool: 'move_file', params: { source: 'src/current.txt', destination: 'generated/nested/moved.txt' } },
    { tool: 'delete_file', params: { path: 'obsolete.txt' } },
    { tool: 'delete_directory', params: { path: 'old-empty' } },
  ]
  const run = await app.agentRuntime([calls.map(call => JSON.stringify(call)).join('\n'), 'Applied the requested filesystem changes.'])
  await run.send('Reorganize existing files with a recoverable checkpoint')
  assert.equal(run.steps.filter(step => step.status === 'done').length, calls.length)
  assert.equal(fs.readFileSync(path.join(app.workspace, 'generated/nested/moved.txt'), 'utf8'), 'original\nappended')
  assert.equal(fs.existsSync(source), false)
  assert.equal(fs.existsSync(obsolete), false)
  assert.equal(fs.existsSync(path.join(app.workspace, 'old-empty')), false)
  const user = run.agent.messages.find(message => message.role === 'user')
  const result = await run.agent.rollbackToUserMessage(user.id)
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(fs.readFileSync(source, 'utf8'), 'original\n')
  assert.equal(fs.readFileSync(obsolete, 'utf8'), 'restore this deletion')
  assert.equal(fs.statSync(path.join(app.workspace, 'old-empty')).isDirectory(), true)
  assert.equal(fs.existsSync(path.join(app.workspace, 'generated')), false)
  assert.ok(run.agent.messages.some(message => message.role === 'assistant' && message.content.includes('Applied the requested filesystem changes.')))
})

test('a project switch drains an already-started old edit and its after-checkpoint before selecting the next workspace', { timeout: 10000 }, async t => {
  const app = fixture(t)
  const file = app.put('current.txt', 'before')
  const run = await app.agentRuntime(), started = deferred(), released = deferred()
  await run.tool('read_file', { path: 'current.txt' })
  const write = run.api.agentWriteFile
  run.api.agentWriteFile = async (...args) => { started.resolve(); await released.promise; return write(...args) }
  const edit = run.tool('write_file', { path: 'current.txt', content: 'edit already in flight' })
  await started.promise
  const checkpointId = run.agent._currentCheckpointId
  assert.ok(checkpointId)
  run.state.currentFolder = app.other
  let switched = false
  const change = run.agent.changeWorkspace().then(() => { switched = true })
  await flush()
  assert.equal(switched, false)
  released.resolve()
  assert.equal(await edit, false, 'Canceled old tool must not report success in the new UI')
  await change
  assert.equal(fs.readFileSync(file, 'utf8'), 'edit already in flight')
  assert.equal(fs.existsSync(path.join(app.other, 'current.txt')), false)
  assert.equal(run.agent.messages.length, 0)
  await run.api.agentSetWorkspace(app.workspace)
  const loaded = await run.api.agentHistoryLoad(app.workspace)
  assert.equal(loaded.checkpoints.find(checkpoint => checkpoint.id === checkpointId).status, 'ready')
})

test('switching projects cancels a pending old provider and never saves its later text to the new project', { timeout: 10000 }, async t => {
  const app = fixture(t), pending = deferred(), started = deferred()
  const run = await app.agentRuntime([async ({ onToken }) => { onToken('Old project partial'); started.resolve(); await pending.promise; onToken('STALE LATE TEXT') }])
  const sending = run.send('Analyze the first project')
  await started.promise
  run.state.currentFolder = app.other
  await run.agent.changeWorkspace()
  pending.resolve()
  await sending
  assert.equal(run.agent.messages.some(message => message.content.includes('STALE LATE TEXT')), false)
  const stored = await run.api.agentHistoryLoad(app.other)
  assert.equal(stored.conversations.some(chat => chat.messages.some(message => message.content.includes('Old project partial'))), false)
})

const originalPage = '<!DOCTYPE html>\n<html><head><title>Original</title></head><body><h1>Existing page</h1></body></html>\n'
const updatedPage = '<!DOCTYPE html>\n<html><head><title>Updated</title></head><body><h1>Edited page</h1></body></html>\n'
const htmlResponse = page => '```html\n' + page + '```'

test('HTML-only active-file output saves directly through a checkpoint and restores the exact original after restart', async t => {
  const app = fixture(t), file = app.put('index.html', originalPage)
  const run = await app.agentRuntime([htmlResponse(updatedPage)])
  run.state.currentFile = file
  await run.send('Modifica directamente el HTML actual para aplicar el diseño nuevo.')
  assert.equal(fs.readFileSync(file, 'utf8'), updatedPage)
  assert.equal(run.providerCalls.length, 1)
  const readCall = run.trace.findIndex(call => call.channel === 'agent:readFile' && call.args[0] === file)
  const writeCall = run.trace.findIndex(call => call.channel === 'agent:writeFile' && call.args[0] === file)
  const captureCall = run.trace.findIndex(call => call.channel === 'agent-history:checkpointCreate')
  assert.ok(readCall >= 0 && readCall < captureCall && captureCall < writeCall)
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.ok(user.checkpointId)
  assert.ok(run.agent.messages.some(message => message.role === 'assistant' && /guardados/i.test(message.displayContent || '')))
  const restart = await app.agentRuntime()
  assert.equal(restart.agent.messages.find(message => message.id === user.id).checkpointId, user.checkpointId)
  const restored = await restart.agent.rollbackToUserMessage(user.id)
  assert.equal(restored.success, true, JSON.stringify(restored))
  assert.equal(fs.readFileSync(file, 'utf8'), originalPage)
  assert.ok(restart.agent.messages.some(message => message.role === 'assistant' && message.content.includes('Edited page')))
})

test('an explanation request containing a complete HTML example never modifies the active project', async t => {
  const app = fixture(t), file = app.put('index.html', originalPage)
  const run = await app.agentRuntime(['This example illustrates a page:\n' + htmlResponse(updatedPage)])
  run.state.currentFile = file
  await run.send('Explica cómo funciona este ejemplo de HTML; no modifiques los archivos.')
  assert.equal(fs.readFileSync(file, 'utf8'), originalPage)
  assert.equal(run.providerCalls.length, 1)
  assert.equal(run.trace.some(call => call.channel === 'agent:writeFile' || call.channel === 'agent-history:checkpointCreate'), false)
})

test('a file changed while the model generates HTML refuses the stale fallback and preserves the newer bytes', async t => {
  const app = fixture(t), file = app.put('index.html', originalPage), started = deferred(), response = deferred()
  const provider = async ({ onToken }) => { started.resolve(); await response.promise; onToken(htmlResponse(updatedPage)) }
  const run = await app.agentRuntime([provider, htmlResponse(updatedPage), htmlResponse(updatedPage)])
  run.state.currentFile = file
  const send = run.send('Modifica el HTML actual directamente.')
  await started.promise
  const manual = originalPage.replace('Existing page', 'Newer manual work')
  fs.writeFileSync(file, manual)
  response.resolve()
  await send
  assert.equal(fs.readFileSync(file, 'utf8'), manual)
  assert.equal(run.trace.some(call => call.channel === 'agent:writeFile'), false)
  assert.ok(run.steps.some(step => step.tool === 'write_file' && step.status === 'error'))
  assert.ok(run.agent.messages.some(message => message.role === 'tool' && /cambi[oó]|lectura|read_file/i.test(message.content)))
  assert.ok(run.providerCalls.length <= 3, 'Text-only recovery must remain bounded')
})

test('a code fragment never replaces the full active file and text-only recovery stops after two corrections', async t => {
  const app = fixture(t), file = app.put('index.html', originalPage)
  const fragment = '```html\n<h1>A fragment, not a complete page</h1>\n```'
  const run = await app.agentRuntime([fragment, fragment, fragment])
  run.state.currentFile = file
  await run.send('Cambia directamente el encabezado del HTML actual.')
  assert.equal(fs.readFileSync(file, 'utf8'), originalPage)
  assert.equal(run.trace.some(call => call.channel === 'agent:writeFile'), false)
  assert.equal(run.providerCalls.length, 3)
  assert.ok(run.providerCalls[1].some(message => /respuesta anterior no aplic[oó]|archivos reales|usar.*herramienta/i.test(message.content)))
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.equal(user.status, 'error')
  assert.ok(run.agent.messages.some(message => message.role === 'assistant' && message.status === 'error' && /No se modific[oó]/i.test(message.displayContent || '')))
})

test('explicit read and patch calls still edit the same file and do not trigger a second fenced-text write', async t => {
  const app = fixture(t), file = app.put('src/current.js', 'const keep = true;\nconst value = 1;\n')
  const patch = '--- a/src/current.js\n+++ b/src/current.js\n@@ -1,2 +1,2 @@\n const keep = true;\n-const value = 1;\n+const value = 2;\n'
  const calls = [
    { tool: 'read_file', params: { path: 'src/current.js' } },
    { tool: 'apply_diff', params: { path: 'src/current.js', diff: patch } },
  ]
  const run = await app.agentRuntime([calls.map(call => JSON.stringify(call)).join('\n'), 'Applied the actual patch.'])
  run.state.currentFile = file
  await run.send('Apply this change directly to the current module.')
  assert.equal(fs.readFileSync(file, 'utf8'), 'const keep = true;\nconst value = 2;\n')
  assert.equal(run.trace.filter(call => call.channel === 'agent:applyDiff').length, 1)
  assert.equal(run.trace.some(call => call.channel === 'agent:writeFile'), false)
  assert.equal(run.providerCalls.length, 2)
})

test('opening the currently streaming conversation retains the latest partial draft instead of loading an older saved copy', async t => {
  const app = fixture(t), started = deferred(), provider = deferred()
  const run = await app.agentRuntime([async ({ onToken }) => { onToken('Latest partial response'); started.resolve(); await provider.promise }])
  const sending = run.send('Explain the existing project')
  await started.promise
  const id = run.agent.activeConversation
  const loaded = run.agent.loadConversation(id)
  await loaded
  provider.resolve()
  await sending
  assert.ok(run.agent.messages.some(message => message.role === 'assistant' && message.content === 'Latest partial response'))
  await run.agent.saveConversation()
  const stored = await run.api.agentHistoryLoad(app.workspace)
  assert.ok(stored.conversations.find(chat => chat.id === id).messages.some(message => message.role === 'assistant' && message.content === 'Latest partial response'))
})

test('an older pending history selection cannot reopen a conversation after the user starts a new chat', async t => {
  const app = fixture(t), run = await app.agentRuntime(), started = deferred(), release = deferred()
  run.agent.messages = [{ id: 'current-user', role: 'user', content: 'Current conversation' }]
  run.agent.activeConversation = 'current'
  const old = { id: 'old', messages: [{ id: 'old-user', role: 'user', content: 'Older conversation' }] }
  await run.api.agentHistorySaveConversation(app.workspace, old)
  run.agent.conversations.push(old)
  const save = run.api.agentHistorySaveConversation
  let first = true
  run.api.agentHistorySaveConversation = async (...args) => {
    if (first) { first = false; started.resolve(); await release.promise }
    return save(...args)
  }
  const selection = run.agent.loadConversation('old')
  await started.promise
  run.agent.newConversation()
  release.resolve()
  await selection
  await run.agent._conversationSaveQueue
  assert.equal(run.agent.activeConversation, null)
  assert.equal(run.agent.messages.length, 0)
})

test('deleting a running conversation cancels its producer before storage deletion so a late autosave cannot recreate it', async t => {
  const app = fixture(t), started = deferred(), providerDone = deferred(), deleted = deferred(), finishDeletion = deferred()
  let provider
  const run = await app.agentRuntime([async value => { provider = value; value.onToken('Partial answer'); started.resolve(); await providerDone.promise }])
  const sending = run.send('Explain the existing project')
  await started.promise
  const id = run.agent.activeConversation, remove = run.api.agentHistoryDeleteConversation
  run.api.agentHistoryDeleteConversation = async (...args) => {
    const result = await remove(...args)
    deleted.resolve()
    await finishDeletion.promise
    return result
  }
  const deleting = run.agent.deleteConversation(id)
  await deleted.promise
  const abortedBeforeDeleteFinished = provider.signal.aborted
  // A provider's normal periodic autosave can race the deletion response. The
  // callback is valid only until the producer's abort signal has been canceled.
  if (!provider.signal.aborted) {
    provider.onToken(' late text')
    await run.agent.queueConversationSave()
  }
  finishDeletion.resolve()
  await deleting
  providerDone.resolve()
  await sending
  const stored = await run.api.agentHistoryLoad(app.workspace)
  assert.equal(abortedBeforeDeleteFinished, true)
  assert.equal(stored.conversations.some(chat => chat.id === id), false)
})

test('JSON samples inside a generated HTML file are saved as content and never executed as agent tools', async t => {
  const app = fixture(t), file = app.put('index.html', originalPage)
  const example = { tool: 'create_file', params: { path: 'unexpected.txt', content: 'not requested' } }
  const page = '<!DOCTYPE html>\n<html><head><title>Tool format</title></head><body><script>const sample = '
    + JSON.stringify(example) + ';</script><h1>Updated page</h1></body></html>\n'
  const run = await app.agentRuntime([htmlResponse(page), 'Updated the requested page.'])
  run.state.currentFile = file
  await run.send('Modifica directamente el HTML actual.')
  assert.equal(fs.readFileSync(file, 'utf8'), page)
  assert.equal(fs.existsSync(path.join(app.workspace, 'unexpected.txt')), false)
  assert.equal(run.trace.some(call => call.channel === 'agent:createFile'), false)
  assert.ok(run.agent.messages.find(message => message.role === 'user').checkpointId)
})

test('read_multiple_files observes dirty editor buffers just like read_file before a tracked edit', async t => {
  const app = fixture(t), file = app.put('current.js', 'old disk content')
  const run = await app.agentRuntime()
  run.state.currentFile = file
  run.state.openTabs = [{ path: file, content: 'unsaved user content', saved: false, model: { getValue: () => 'unsaved user content' } }]
  run.state.editorInstance = { getValue: () => 'unsaved user content' }
  assert.equal(await run.tool('read_multiple_files', { paths: ['current.js'] }), true)
  const result = run.agent.messages.filter(message => message.role === 'tool').at(-1).content
  assert.ok(result.includes('unsaved user content'))
  assert.equal(result.includes('old disk content'), false)
  assert.equal(await run.tool('write_file', { path: 'current.js', content: 'updated user content' }), true)
  assert.equal(fs.readFileSync(file, 'utf8'), 'updated user content')
})

test('a Windows path case variant edits the original open model without a duplicate stale tab', async t => {
  if (process.platform !== 'win32') return t.skip('Windows paths are case insensitive')
  const app = fixture(t), file = app.put('current.txt', 'before')
  const run = await app.agentRuntime()
  let value = 'before'
  const model = { getValue: () => value, setValue: content => { value = content }, isDisposed: () => false }
  run.state.currentFile = file
  run.state.openTabs = [{ path: file, content: 'before', saved: true, model }]
  run.state.editorInstance = { getValue: () => value, getModel: () => model }
  run.agent.syncEditorIfOpen = Object.getPrototypeOf(run.agent).syncEditorIfOpen
  assert.equal(await run.tool('read_file', { path: 'current.txt' }), true)
  assert.equal(await run.tool('write_file', { path: 'CURRENT.TXT', content: 'after' }), true)
  assert.equal(fs.readFileSync(file, 'utf8'), 'after')
  assert.equal(run.state.openTabs.length, 1)
  assert.equal(run.state.openTabs[0].path, file)
  assert.equal(run.state.openTabs[0].content, 'after')
  assert.equal(value, 'after')
})

test('the captured Qwen HTML form with an omitted optional html end tag is saved and remains restorable', async t => {
  const app = fixture(t)
  const before = '<!DOCTYPE html>\r\n<html><head><title>GPU</title></head><body><h1>Original GPU product</h1></body>\r\n'
  const after = '<!DOCTYPE html>\n<html><head><title>GPU</title><style>body{background:#061225;color:white}</style></head><body><h1>Original GPU product</h1><img src="gpu.svg" alt="GPU"></body>\n'
  const file = app.put('index.html', before)
  const run = await app.agentRuntime(['```html\n' + after + '```'])
  run.state.currentFile = file
  await run.send("mejora el disenio y mete img de las gpu's")
  assert.equal(fs.readFileSync(file, 'utf8'), after)
  assert.equal(run.providerCalls.length, 1)
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.ok(user.checkpointId)
  const restarted = await app.agentRuntime()
  assert.equal((await restarted.agent.rollbackToUserMessage(user.id)).success, true)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('a code-only unified patch with an absolute active path and spaces applies through the tracked disk tool', async t => {
  const app = fixture(t)
  const before = '<!DOCTYPE html>\n<html><body><h1>GPU product</h1></body></html>\n'
  const after = '<!DOCTYPE html>\n<html><body><h1>GPU product redesigned</h1><img src="gpu.svg" alt="GPU"></body></html>\n'
  const file = app.put('pages/GPU demo.html', before)
  const patch = '--- a/' + file + '\n+++ b/' + file + '\n@@ -1,2 +1,2 @@\n <!DOCTYPE html>\n-<html><body><h1>GPU product</h1></body></html>\n+<html><body><h1>GPU product redesigned</h1><img src="gpu.svg" alt="GPU"></body></html>\n'
  const run = await app.agentRuntime(['```\n' + patch + '```'])
  run.state.currentFile = file
  await run.send('Modifica el diseño del archivo actual y agrega una imagen.')
  assert.equal(fs.readFileSync(file, 'utf8'), after)
  assert.equal(run.providerCalls.length, 1)
  assert.ok(run.steps.some(step => step.tool === 'apply_diff' && step.status === 'done'))
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.ok(user.checkpointId)
  assert.equal((await run.agent.rollbackToUserMessage(user.id)).success, true)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('native Ollama tool results retain their assistant call and tool role before the next real provider request', async t => {
  const app = fixture(t), file = app.put('index.html', originalPage)
  const params = { path: 'index.html', search: 'Existing page', replace: 'Native updated page' }
  const native = { role: 'assistant', content: '', tool_calls: [{ type: 'function', function: { index: 0, name: 'search_replace', arguments: params } }] }
  const run = await app.agentRuntime([
    async ({ onToken }) => {
      onToken('\n' + JSON.stringify({ tool: 'search_replace', params }) + '\n')
      return { message: native, doneReason: 'stop', promptEvalCount: 150, evalCount: 30, contextLength: 16384 }
    },
    async ({ messages, onToken }) => {
      const assistant = messages.find(message => message.tool_calls?.[0]?.function?.name === 'search_replace')
      assert.ok(assistant, 'The next request must retain the structured native assistant call')
      assert.equal(assistant.tool_calls[0].function.arguments.replace, 'Native updated page')
      const result = messages.find(message => message.role === 'tool' && message.tool_name === 'search_replace')
      assert.ok(result, 'The real result must be sent with the matching native tool name')
      assert.match(result.content, /Reemplazo aplicado|correctamente|Resultado/)
      onToken('El cambio está guardado en index.html.')
      return { message: { role: 'assistant', content: 'El cambio está guardado en index.html.' }, doneReason: 'stop' }
    },
  ])
  run.state.currentFile = file
  await run.send('Modifica el título del archivo actual directamente.')
  assert.match(fs.readFileSync(file, 'utf8'), /Native updated page/)
  assert.equal(run.providerCalls.length, 2)
  assert.ok(run.agent.messages.some(message => message.nativeToolName === 'search_replace'))
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.ok(user.checkpointId)
  const restarted = await app.agentRuntime()
  assert.ok(restarted.agent.messages.some(message => message.ollamaMessage?.tool_calls?.length))
  assert.equal((await restarted.agent.rollbackToUserMessage(user.id)).success, true)
  assert.equal(fs.readFileSync(file, 'utf8'), originalPage)
})

test('cleanup-only writes cannot satisfy a redesign and image request, but a subsequent observed change can', async t => {
  const app = fixture(t)
  const page = '<!DOCTYPE html>\n<html><head><style>body{background:white}</style></head><body><h1>GPU product</h1><img src="old-gpu.jpg" alt="GPU"><button>Comprar</button></body></html>\n'
  const before = '<!DOCTYPE html><html><head></head><body></body></html>' + page
  const improved = page.replace('background:white', 'background:#071128;color:white').replace('<img src="old-gpu.jpg" alt="GPU">', '<img src="old-gpu.jpg" alt="GPU"><img src="new-gpu.jpg" alt="GPU en detalle">')
  const file = app.put('index.html', before)
  const call = content => JSON.stringify({ tool: 'write_file', params: { path: 'index.html', content } })
  const run = await app.agentRuntime([
    call(page),
    'Añadí nuevas imágenes y rediseñé todos los estilos.',
    async ({ messages, onToken }) => {
      const feedback = messages.filter(message => message.role === 'user').map(message => message.content).join('\n')
      assert.match(feedback, /Imágenes\/fuentes: sin cambios/)
      assert.match(feedback, /CSS\/estilos: sin cambios/)
      assert.match(feedback, /Continúa editando|Contin[uú]a|Pendiente/)
      onToken(call(improved))
    },
    'Ahora sí se guardaron estilos modificados y una nueva referencia de imagen.',
  ])
  run.state.currentFile = file
  await run.send("mejora el diseño y mete img de las gpu's")
  assert.equal(fs.readFileSync(file, 'utf8'), improved)
  assert.equal(run.providerCalls.length, 4)
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.equal(user.status, 'completed_unverified')
  assert.equal(user.task.verification.status, 'unavailable')
  assert.ok(user.checkpointId)
  assert.ok(run.agent.messages.some(message => /faltan cambios solicitados/.test(message.displayContent || '')))
  assert.equal((await run.agent.rollbackToUserMessage(user.id)).success, true)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('repeated false claims after cleanup finish as an incomplete task without discarding the restorable edits', async t => {
  const app = fixture(t)
  const page = '<!DOCTYPE html>\n<html><head><style>body{color:black}</style></head><body><h1>GPU product</h1><img src="existing.jpg" alt="GPU"></body></html>\n'
  const before = '<html><body></body></html>' + page, file = app.put('index.html', before)
  const claim = 'Listo, el diseño y las imágenes están actualizados.'
  const run = await app.agentRuntime([
    JSON.stringify({ tool: 'write_file', params: { path: 'index.html', content: page } }), claim, claim, claim,
  ])
  run.state.currentFile = file
  await run.send('Mejora el diseño y agrega imágenes nuevas.')
  assert.equal(run.providerCalls.length, 4, 'Recovery must stop after exactly two evidence-based corrections')
  assert.equal(fs.readFileSync(file, 'utf8'), page)
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.equal(user.status, 'error')
  assert.ok(user.checkpointId)
  assert.match(run.agent.messages.filter(message => message.role === 'assistant').at(-1).displayContent, /petición sigue incompleta/)
  assert.equal((await run.agent.rollbackToUserMessage(user.id)).success, true)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})
