const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { createWorkspaceGuard } = require('../src/main/security/workspace-guard')
const { registerAgentWorkspaceIpc } = require('../src/main/agent-workspace-ipc.cjs')

const root = path.resolve(__dirname, '..')
const read = name => fs.readFileSync(path.join(root, name), 'utf8')
const plain = value => value == null ? value : JSON.parse(JSON.stringify(value))

function project(t, { script = 'node --test tests/math.test.cjs', dependencies } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nvcode-agent-verification-'))
  const workspace = path.join(base, 'Existing project')
  fs.mkdirSync(path.join(workspace, 'tests'), { recursive: true })
  const original = 'exports.add = (a, b) => a - b;\n'
  const mathFile = path.join(workspace, 'math.cjs')
  fs.writeFileSync(mathFile, original)
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({
    name: 'existing-math-project', private: true, scripts: script ? { test: script } : {}, ...(dependencies ? { dependencies } : {}),
  }, null, 2))
  fs.writeFileSync(path.join(workspace, 'tests/math.test.cjs'), "const { test } = require('node:test');\nconst assert = require('node:assert/strict');\nconst { add } = require('../math.cjs');\ntest('addition preserves both operands', () => assert.equal(add(2, 3), 5));\n")
  fs.writeFileSync(path.join(workspace, 'keep.txt'), 'unrelated file\n')
  const originalFiles = Object.fromEntries(['math.cjs', 'package.json', 'tests/math.test.cjs', 'keep.txt'].map(file => [file, fs.readFileSync(path.join(workspace, file))]))
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('nvcode-agent-verification-'))
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  async function runtime(responses = []) {
    const handlers = new Map(), trace = [], events = new EventEmitter()
    const contents = Object.assign(new EventEmitter(), { mainFrame: {}, id: 1, isDestroyed: () => false })
    registerAgentWorkspaceIpc({
      ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
      app: { getPath: () => path.join(base, 'user-data') }, workspaceGuard: createWorkspaceGuard(),
      getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
    })
    const ipc = new EventEmitter()
    ipc.invoke = async (channel, ...args) => {
      const entry = { channel, args: plain(args) }; trace.push(entry)
      const callback = handlers.get(channel)
      if (!callback) throw new Error('Missing verification workflow IPC channel: ' + channel)
      const result = await callback({ sender: contents, senderFrame: contents.mainFrame }, ...args)
      entry.result = plain(result)
      return result
    }
    let api
    vm.runInNewContext(read('src/main/preload.js'), {
      require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (_key, exposed) => { api = exposed } } }),
    })
    const context = {
      window: { api, requestAnimationFrame: callback => setTimeout(callback, 1), cancelAnimationFrame: clearTimeout },
      localStorage: { getItem: () => null, setItem() {} }, AbortController, setTimeout, clearTimeout, console,
      escapeHtml: value => String(value), renderMarkdown: value => '<p>' + value + '</p>',
      estimateTokens: () => 0, icon: () => '<svg></svg>',
      MemoryManager: { read: async () => ({ success: true, content: '' }), write: async () => ({ success: true }) },
    }
    for (const name of ['frame-batcher', 'checkpoint-manager', 'agent-tool-protocol', 'edit-evidence', 'agent-task-state']) {
      vm.runInNewContext(read('src/renderer/utils/' + name + '.js').replace(/^export /gm, ''), context)
    }
    vm.runInNewContext(read('src/renderer/components/ai-agent.js').replace(/^import .*?;\r?\n/gm, '').replace(/^export /gm, '') + '\nthis.Agent = AIAgent;this.checkpoints = checkpointManager', context)
    const input = { value: '', style: {} }, nodes = { innerHTML: '' }
    const container = { querySelector: selector => selector === '#ai-input' ? input : ['#ai-history-list', '#ai-messages'].includes(selector) ? nodes : null, querySelectorAll: () => [] }
    let modelValue = fs.readFileSync(mathFile, 'utf8')
    const model = { getValue: () => modelValue, setValue: value => { modelValue = value }, getValueInRange: () => '', isDisposed: () => false, getLineCount: () => modelValue.split('\n').length }
    const state = {
      settings: { maxIterations: 12 }, currentFolder: workspace, currentFile: mathFile, aiModel: 'controlled-verification-provider',
      openTabs: [{ path: mathFile, content: modelValue, saved: true, model }],
      editorInstance: { getValue: () => modelValue, getModel: () => model, getSelection: () => null },
      emit: (name, data) => events.emit(name, data), on(name, callback) { events.on(name, callback); return () => events.off(name, callback) },
      getTab(file) { return this.openTabs.find(tab => tab.path === file) },
      markSaved(file, content) { const tab = this.getTab(file); if (tab) { tab.saved = true; tab.content = content } },
      markDirty(file) { const tab = this.getTab(file); if (tab) tab.saved = false },
      openFile(file, content) { let tab = this.getTab(file); if (!tab) this.openTabs.push(tab = { path: file, saved: true }); tab.content = content; this.currentFile = file; if (file === mathFile) modelValue = content },
      closeTab(file) { this.openTabs = this.openTabs.filter(tab => tab.path !== file) },
    }
    const agent = new context.Agent({ container, state }), notes = [], steps = [], providerCalls = [], confirmations = []
    Object.assign(agent, {
      updateUIState() {}, updateContextDisplay() {}, updateBadge() {}, renderMessages() {}, switchTab() {},
      updateStreamingMessage() {}, finalizeMessage() {}, renderFileDiff() {}, showEditorDiff() {}, highlightDiff() {},
      attachRollbackActionToUserMessage() {}, scrollToBottom() {}, showStatus() {}, _clearEditorDiff() {},
      appendSystemNote: message => notes.push(message),
      appendMessage(value, text = '') { const content = { textContent: typeof value === 'object' ? value.displayContent || value.content : text, innerHTML: '', classList: { remove() {} } }; return { isConnected: true, querySelector: () => content } },
      addToolStep(_parent, status, tool, detail) { const step = { status, tool, detail }; steps.push(step); return step },
      updateToolStep(step, status) { if (step) step.status = status },
      requestConfirmation: async (tool, params) => { confirmations.push({ tool, params: plain(params) }); return true },
    })
    let index = 0
    agent.streamWithRecovery = async (messages, onToken, signal) => {
      providerCalls.push(plain(messages))
      const response = responses[index++]
      if (typeof response === 'function') return response({ messages, onToken, signal, agent })
      if (response === undefined) throw new Error('Verification workflow requested an unexpected model turn')
      onToken(response)
    }
    await agent.loadSession()
    return { agent, api, input, trace, notes, steps, providerCalls, confirmations, getModel: () => modelValue,
      async send(text = 'Corrige la suma en math.cjs y comprueba que las pruebas pasan; conserva el resto del proyecto.') { input.value = text; await agent.handleSend(); await agent._conversationSaveQueue },
    }
  }
  return { workspace, mathFile, original, originalFiles, runtime }
}

const native = (...calls) => ({ onToken }) => {
  for (const call of calls) onToken('\n' + JSON.stringify(call) + '\n')
  return { message: { role: 'assistant', content: '', tool_calls: calls.map((call, index) => ({ id: 'fixture-call-' + index, type: 'function', function: { name: call.tool, arguments: call.params } })) }, doneReason: 'stop' }
}
const actualVerifications = trace => trace.map(entry => entry.result).filter(result => result?.checks?.some(check => typeof check.exitCode === 'number'))

async function waitUntil(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('The expected verification phase did not start')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test('real failing tests reach the agent, a repair invalidates prior verification, and passing checks persist with exact restore', async t => {
  const app = project(t)
  const run = await app.runtime([
    native({ tool: 'write_file', params: { path: 'math.cjs', content: 'exports.add = (a, b) => a * b;\n' } }),
    'La suma quedó corregida.',
    ({ messages, onToken }) => {
      assert.match(JSON.stringify(messages), /ERR_ASSERTION|Expected values|not ok/, 'The model must receive actual Node test failure output')
      return native({ tool: 'search_replace', params: { path: 'math.cjs', search: 'a * b', replace: 'a + b' } })({ onToken })
    },
    'Corregí la suma y las pruebas ahora pasan.',
  ])
  await run.send()
  assert.equal(fs.readFileSync(app.mathFile, 'utf8'), 'exports.add = (a, b) => a + b;\n')
  assert.equal(run.getModel(), fs.readFileSync(app.mathFile, 'utf8'))
  const verifications = actualVerifications(run.trace)
  assert.ok(verifications.some(result => result.status === 'failed' && result.checks.some(check => check.exitCode !== 0)), 'A real failed process must be recorded')
  assert.ok(verifications.some(result => result.status === 'passed' && result.checks.every(check => check.exitCode === 0)), 'The repaired project must be verified by real processes')
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.equal(user.task.verification.status, 'passed')
  assert.ok(user.task.revision >= 2, 'Verification must correspond to the repaired source revision')
  assert.equal(user.task.verification.revision, user.task.revision)
  assert.equal(user.task.recovery.verificationFailures, 1)
  assert.ok(user.task.plan.some(step => step.kind === 'verification' && step.status === 'completed'))
  assert.equal(user.status, 'completed')
  assert.ok(user.checkpointId)
  const stored = await run.api.agentHistoryLoad(app.workspace)
  const persisted = stored.conversations.find(conversation => conversation.id === run.agent.activeConversation)
  assert.equal(persisted.messages.find(message => message.id === user.id).task.verification.status, 'passed')
  const messages = plain(run.agent.messages)
  const result = await run.agent.rollbackToUserMessage(user.id)
  assert.equal(result.success, true)
  for (const [file, bytes] of Object.entries(app.originalFiles)) assert.deepEqual(fs.readFileSync(path.join(app.workspace, file)), bytes)
  for (const message of messages) assert.ok(run.agent.messages.some(current => current.id === message.id && current.content === message.content))
})

test('unavailable project dependencies are reported as unverified instead of fabricated success', async t => {
  const app = project(t, { dependencies: { 'not-installed-fixture-dependency': '1.0.0' } })
  const run = await app.runtime([
    native({ tool: 'search_replace', params: { path: 'math.cjs', search: 'a - b', replace: 'a + b' } }),
    'Corregí la suma.',
  ])
  await run.send()
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.notEqual(user.task.verification.status, 'passed')
  assert.ok(run.trace.some(entry => entry.result?.status === 'unavailable' || entry.result?.checks?.some(check => check.status === 'unavailable')))
  assert.equal(fs.readFileSync(app.mathFile, 'utf8'), 'exports.add = (a, b) => a + b;\n')
  assert.equal(fs.existsSync(path.join(app.workspace, 'node_modules')), false)
})

test('a custom plan must be completed truthfully without rerunning already current successful checks', async t => {
  const app = project(t)
  const steps = [
    { id: 'repair', title: 'Corregir la implementación de suma', status: 'in_progress', kind: 'work' },
    { id: 'review', title: 'Revisar los casos existentes sin modificar las pruebas', status: 'pending', kind: 'work' },
    { id: 'verify', title: 'Ejecutar las pruebas del proyecto', status: 'pending', kind: 'verification' },
  ]
  const run = await app.runtime([
    native(
      { tool: 'update_plan', params: { steps } },
      { tool: 'search_replace', params: { path: 'math.cjs', search: 'a - b', replace: 'a + b' } },
    ),
    'Implementé la suma y terminé.',
    ({ messages, onToken }) => {
      assert.match(JSON.stringify(messages), /pasos pendientes/)
      return native({ tool: 'update_plan', params: { steps: steps.map(step => ({ ...step, status: 'completed' })), explanation: 'Se revisaron los casos y las pruebas reales ya aprobaron.' } })({ onToken })
    },
    'La suma está corregida y verificada.',
  ])
  await run.send()
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.equal(user.status, 'completed')
  assert.equal(user.task.verification.status, 'passed')
  assert.ok(user.task.plan.every(step => step.status === 'completed'))
  assert.equal(actualVerifications(run.trace).length, 1, 'Plan bookkeeping alone does not require executing the same checks again')
  assert.equal(run.providerCalls.length, 4)
})

test('a later shell edit invalidates passed checks and requires checking the actual files again', async t => {
  const app = project(t)
  const steps = [
    { id: 'edit', title: 'Corregir suma', status: 'in_progress', kind: 'work' },
    { id: 'review', title: 'Revisar implementación', status: 'pending', kind: 'work' },
    { id: 'verify', title: 'Ejecutar pruebas', status: 'pending', kind: 'verification' },
  ]
  const run = await app.runtime([
    native({ tool: 'update_plan', params: { steps } }, { tool: 'search_replace', params: { path: 'math.cjs', search: 'a - b', replace: 'a + b' } }),
    'Cambio aplicado.',
    native({ tool: 'run_command', params: { command: 'fixture-edit-source', cwd: app.workspace } }, { tool: 'update_plan', params: { steps: steps.map(step => ({ ...step, status: step.kind === 'work' ? 'completed' : 'pending' })) } }),
    'Finalizado.',
    native({ tool: 'read_file', params: { path: 'math.cjs' } }, { tool: 'search_replace', params: { path: 'math.cjs', search: 'a * b', replace: 'a + b' } }),
    'Corregido después de las pruebas.',
  ])
  run.api.agentRunCommand = async () => {
    const changed = require('node:child_process').spawnSync(process.execPath, ['-e', "require('node:fs').writeFileSync('math.cjs','exports.add = (a, b) => a * b;\\n')"], { cwd: app.workspace, windowsHide: true, encoding: 'utf8' })
    return { success: changed.status === 0, exitCode: changed.status, stdout: changed.stdout, stderr: changed.stderr }
  }
  await run.send()
  assert.deepEqual(actualVerifications(run.trace).map(result => result.status), ['passed', 'failed', 'passed'])
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.equal(user.task.verification.status, 'passed')
  assert.equal(user.task.verification.revision, user.task.revision)
  assert.equal(user.task.recovery.verificationFailures, 1)
  assert.equal(user.status, 'completed')
})

test('repeated model completion claims cannot hide a failed real test or create an unbounded verification loop', async t => {
  const app = project(t)
  const run = await app.runtime([
    native({ tool: 'write_file', params: { path: 'math.cjs', content: 'exports.add = (a, b) => a * b;\n' } }),
    ...Array.from({ length: 10 }, () => 'Todo quedó bien; las pruebas pasan.'),
  ])
  await run.send()
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.notEqual(user.status, 'completed')
  assert.equal(user.task.verification.status, 'failed')
  assert.ok(run.providerCalls.length <= 5, 'A model that ignores failures must stop after the bounded repair budget')
  const verifications = actualVerifications(run.trace)
  assert.ok(verifications.length >= 1 && verifications.length <= 3)
  assert.ok(verifications.every(result => result.status === 'failed'))
  assert.equal(fs.readFileSync(app.mathFile, 'utf8'), 'exports.add = (a, b) => a * b;\n')
  const restored = await run.agent.rollbackToUserMessage(user.id)
  assert.equal(restored.success, true)
  assert.equal(fs.readFileSync(app.mathFile, 'utf8'), app.original)
})

test('changing the selected workspace cancels a real running verification and leaves neither a late write nor a stale success', async t => {
  const app = project(t, { script: 'node -e "setTimeout(()=>require(\'node:fs\').writeFileSync(\'late-verification.txt\',\'must not happen\'),10000)"' })
  const run = await app.runtime()
  const other = path.join(path.dirname(app.workspace), 'Other project')
  fs.mkdirSync(other)
  const inspection = await run.api.agentInspectVerification({ changedPaths: ['math.cjs'] })
  assert.ok(inspection.checks.some(check => check.id === 'script:test' && check.status === 'available'))
  const pending = run.api.agentVerifyWorkspace({ reqId: 'workspace_switch_verification', changedPaths: ['math.cjs'], checkIds: ['script:test'] })
  await waitUntil(() => run.trace.some(entry => entry.channel === 'agent:verifyWorkspace'))
  await new Promise(resolve => setTimeout(resolve, 120))
  await run.api.agentSetWorkspace(other)
  const result = await pending
  assert.equal(result.status, 'cancelled')
  assert.equal(result.success, false)
  assert.equal(result.checks[0].terminationConfirmed, true)
  assert.equal(fs.existsSync(path.join(app.workspace, 'late-verification.txt')), false)
  assert.equal(fs.existsSync(path.join(other, 'late-verification.txt')), false)
  assert.equal(fs.readFileSync(app.mathFile, 'utf8'), app.original)
})

test('stopping the agent during its real checks drains verification before rollback and never records a pass', async t => {
  const app = project(t, { script: 'node -e "setTimeout(()=>require(\'node:fs\').writeFileSync(\'late-verification.txt\',\'must not happen\'),10000)"' })
  const run = await app.runtime([
    native({ tool: 'search_replace', params: { path: 'math.cjs', search: 'a - b', replace: 'a + b' } }),
    'Corregí la suma.',
  ])
  const sending = run.send()
  await waitUntil(() => run.trace.some(entry => entry.channel === 'agent:verifyWorkspace'))
  run.agent.stopGeneration()
  await sending
  const result = run.trace.find(entry => entry.channel === 'agent:verifyWorkspace').result
  assert.equal(result.status, 'cancelled')
  assert.equal(result.success, false)
  const user = run.agent.messages.find(message => message.role === 'user')
  assert.equal(user.status, 'interrupted')
  assert.notEqual(user.task.verification.status, 'passed')
  assert.equal(run.agent._inFlightTools.size, 0)
  assert.equal(fs.existsSync(path.join(app.workspace, 'late-verification.txt')), false)
  const restored = await run.agent.rollbackToUserMessage(user.id)
  assert.equal(restored.success, true)
  assert.equal(fs.readFileSync(app.mathFile, 'utf8'), app.original)
})
