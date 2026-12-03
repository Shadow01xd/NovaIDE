const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const importSource = (file) => import('data:text/javascript;base64,' + Buffer.from(read(file)).toString('base64'));
const batcherModule = importSource('src/renderer/utils/frame-batcher.js');

function frameClock() {
  let nextId = 0;
  const queued = new Map();
  return {
    options: {
      requestFrame: (fn) => { const id = ++nextId; queued.set(id, fn); return id; },
      cancelFrame: (id) => queued.delete(id),
    },
    pending: () => queued.size,
    advance: (timestamp = 0) => {
      const current = [...queued.values()];
      queued.clear();
      current.forEach(fn => fn(timestamp));
    },
  };
}

async function agentClass(clock, api = {}) {
  const { createFrameBatcher } = await batcherModule;
  const context = {
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { api },
    checkpointManager: { async setWorkspace() {}, getAll: () => [] },
    AbortController, console, setTimeout, clearTimeout,
    escapeHtml: value => String(value),
    renderMarkdown: value => '<p>' + value + '</p>',
    estimateTokens: () => 0,
    icon: () => '<svg></svg>',
    createFrameBatcher: callback => createFrameBatcher(callback, clock.options),
    setSurfaceVisible: (element, visible, options = {}) => { if (element) element.style.display = visible ? options.display || 'block' : 'none'; return Promise.resolve(true); },
    isSurfaceVisible: element => element?.style.display !== 'none',
    transitionSurfaceGroup: (_owner, elements, selected, options = {}) => { elements.forEach(element => { if (element) element.style.display = selected.includes(element) ? options.display || 'block' : 'none'; }); return Promise.resolve(true); },
    removeSurface: element => { element?.remove?.(); return Promise.resolve(true); },
  };
  vm.runInNewContext(read('src/renderer/utils/agent-tool-protocol.js').replace(/^export /gm, ''), context);
  vm.runInNewContext(read('src/renderer/utils/edit-evidence.js').replace(/^export /gm, ''), context);
  vm.runInNewContext(read('src/renderer/utils/agent-task-state.js').replace(/^export /gm, ''), context);
  const source = read('src/renderer/components/ai-agent.js').replace(/^import .*?;\r?\n/gm, '').replace(/^export /gm, '');
  vm.runInNewContext(source + '\nthis.Agent = AIAgent;', context);
  return context.Agent;
}

test('provider IPC receives function schemas and cleans up when invocation rejects', async () => {
  let removed = 0, received;
  const api = {
    onAiToken: () => () => removed++,
    async aiStreamDeepSeek(...args) { received = args; throw new Error('IPC unavailable'); },
  };
  const Agent = await agentClass(frameClock(), api);
  const agent = Object.create(Agent.prototype);
  Object.assign(agent, { reqCounter: 19, activeModel: 'deepseek-chat', deepseekApiKey: 'fixture-key' });
  const controller = new AbortController();
  await assert.rejects(agent._streamViaIPC('deepseek', [{ role: 'user', content: 'edit' }], () => {}, controller.signal), /IPC unavailable/);
  assert.equal(received[3], 19);
  assert.equal(received[4].length, 21);
  assert.ok(received[4].some(tool => tool.function.name === 'search_replace'));
  assert.equal(received[4].some(tool => tool.function.name === 'replace_selection'), false);
  assert.equal(removed, 1);
  controller.abort();
  assert.equal(removed, 1);
});

test('provider tokens stay request-scoped and stop delivery after done', async () => {
  let handler, removed = 0;
  const tokens = [];
  const api = {
    onAiToken: callback => { handler = callback; return () => removed++; },
    async aiStreamGroq(_messages, _model, _key, reqId) {
      handler({ reqId: reqId + 1, token: 'wrong request' });
      handler({ reqId, token: 'actual response' });
      handler({ reqId, done: true });
    },
  };
  const Agent = await agentClass(frameClock(), api);
  const agent = Object.create(Agent.prototype);
  Object.assign(agent, { reqCounter: 20, activeModel: 'llama', groqApiKey: 'fixture-key' });
  await agent._streamViaIPC('groq', [], value => tokens.push(value));
  assert.deepEqual(tokens, ['actual response']);
  assert.equal(removed, 1);
});

test('cloud provider IPC returns the original native assistant message for subsequent tool results', async () => {
  let handler;
  const nativeMessage = { role: 'assistant', content: '', tool_calls: [{ id: 'call-create', type: 'function', function: { name: 'create_file', arguments: '{"path":"src/new.js","content":"export const value = 1"}' } }] };
  const api = {
    onAiToken: callback => { handler = callback; return () => {}; },
    async aiStreamDeepSeek(_messages, _model, _key, reqId) {
      handler({ reqId, nativeMessage, metadata: { finishReason: 'tool_calls' } });
      handler({ reqId, token: '\n{"tool":"create_file","params":{"path":"src/new.js","content":"export const value = 1"}}\n' });
      handler({ reqId, done: true });
    },
  };
  const Agent = await agentClass(frameClock(), api);
  const agent = Object.create(Agent.prototype);
  Object.assign(agent, { reqCounter: 26, activeModel: 'deepseek-chat', deepseekApiKey: 'fixture-key', provider: 'deepseek', messages: [] });
  const outcome = await agent._streamViaIPC('deepseek', [], () => {});
  assert.deepEqual(outcome.message, nativeMessage);
  agent.messages = [
    { id: 'assistant-create', role: 'assistant', content: '', providerMessage: { provider: 'deepseek', message: nativeMessage } },
    { role: 'tool', content: 'Created src/new.js', nativeParentId: 'assistant-create', nativeToolIndex: 0, nativeToolName: 'create_file', nativeToolCallId: 'call-create' },
  ];
  const messages = JSON.parse(JSON.stringify(agent.buildConversationWindow()));
  assert.deepEqual(messages, [nativeMessage, { role: 'tool', tool_call_id: 'call-create', content: 'Created src/new.js' }]);
  agent.provider = 'groq';
  assert.equal(agent.buildConversationWindow()[0].tool_calls, undefined); // Provider-specific reasoning is not forwarded to another API.
});

function streamAgent(Agent) {
  const content = { innerHTML: '', classList: { remove() {} } };
  const msgEl = { isConnected: true, querySelector: () => content };
  const agent = Object.create(Agent.prototype);
  Object.assign(agent, {
    state: { settings: {} }, activeTab: 'history', messages: [], reqCounter: 0,
    buildConversationWindow: () => [], buildSystemPrompt: () => 'agent prompt',
    async saveConversation() {}, async prepareProjectContext() {},
    appendMessage: () => msgEl, updateUIState() {},
    detectEarlyToolCalls() { this.detections = (this.detections || 0) + 1; },
    getStreamingDisplay: value => value, stripThoughts: value => value,
    stripToolCalls: value => value, parseToolCalls: () => [],
    updateStreamingMessage(_el, value) { this.paints = (this.paints || 0) + 1; this.visible = value; },
    finalizeMessage(_el, value) { this.final = value; },
  });
  return { agent, content };
}

test('local agent prompt fits the execution contract without embedding duplicate file contents or legacy JSON examples', async () => {
  const Agent = await agentClass(frameClock());
  const agent = Object.create(Agent.prototype);
  Object.assign(agent, { provider: 'ollama', mode: 'simple', state: { currentFolder: 'C:/project', currentFile: 'C:/project/index.html' }, _projectContext: 'index.html' });
  const prompt = agent.buildSystemPrompt();
  assert.ok(prompt.length < 2300);
  assert.match(prompt, /search_replace/);
  assert.match(prompt, /read_file/);
  assert.doesNotMatch(prompt, /"tool"\s*:/);
  const html = '<html><head><style>body{color:black}</style></head><body><img src="old.jpg"></body></html>';
  agent._readFiles = new Map([['c:/project/index.html', { content: html, partial: false }]]);
  agent._activeTurn = { userRequest: 'mejora el diseño y mete img de las gpu\'s' };
  const focused = agent.buildSystemPrompt();
  assert.match(focused, /Criterios concretos/);
  assert.match(focused, /imágenes/);
  assert.doesNotMatch(focused, /old\.jpg/);
  assert.equal(agent.getExecutionTools().length, 20);
  assert.equal(agent.getExecutionTools().some(tool => tool.function.name === 'apply_diff'), false);
  agent.provider = 'deepseek';
  assert.equal(agent.getExecutionTools().some(tool => tool.function.name === 'apply_diff'), true);
});

test('Ollama history preserves paired native calls, tool results and full durable message data', async () => {
  const Agent = await agentClass(frameClock());
  const agent = Object.create(Agent.prototype);
  const nativeMessage = { role: 'assistant', content: '', tool_calls: [{ type: 'function', function: { name: 'search_replace', arguments: { path: 'index.html', search: 'before', replace: 'after' } } }] };
  Object.assign(agent, { provider: 'ollama', messages: [
    { id: 'user', role: 'user', content: 'Modify the page' },
    { id: 'request', role: 'assistant', content: 'serialized tool presentation', ollamaMessage: nativeMessage },
    { id: 'result', role: 'tool', content: 'saved to disk', nativeParentId: 'request', nativeToolIndex: 0, nativeToolName: 'search_replace' },
  ] });
  const before = JSON.stringify(agent.messages);
  const window = JSON.parse(JSON.stringify(agent.buildConversationWindow()));
  assert.deepEqual(window[1], nativeMessage);
  assert.deepEqual(window[2], { role: 'tool', tool_name: 'search_replace', content: 'saved to disk' });
  assert.equal(JSON.stringify(agent.messages), before);
  agent.messages.pop();
  const unfinished = agent.buildConversationWindow();
  assert.equal(unfinished[1].tool_calls, undefined);
  assert.equal(unfinished[1].content, 'serialized tool presentation');
  agent.messages[1].ollamaMessage.tool_calls[0].function.name = 'replace_selection';
  const obsolete = agent.buildConversationWindow();
  assert.equal(obsolete.length, 1);
  assert.equal(agent.messages.length, 2); // Durable chat remains intact.
});

test('the initial active-file read is a synthetic native assistant/tool exchange, never another user request', async () => {
  const clock = frameClock(), Agent = await agentClass(clock), { agent } = streamAgent(Agent);
  const filePath = 'C:/project/index.html';
  let providerMessages;
  Object.assign(agent, {
    provider: 'ollama',
    state: { settings: {}, currentFile: filePath, currentFolder: 'C:/project' },
    messages: [{ id: 'initial-user', role: 'user', content: 'Change the title' }],
    _activeTurn: { userMessageId: 'initial-user', currentFile: filePath, workspace: 'C:/project',
      editRequested: true, userRequest: 'Change the title', appliedPaths: new Set([filePath]) },
    buildConversationWindow: Agent.prototype.buildConversationWindow,
    async runToolCall(call) {
      assert.equal(call.tool, 'read_file');
      assert.equal(call.params.path, filePath);
      assert.ok(call.nativeParentId);
      assert.equal(call.nativeToolName, 'read_file');
      this.pushInternalMessage('Actual file contents', 'tool', {
        nativeParentId: call.nativeParentId, nativeToolIndex: call.nativeToolIndex, nativeToolName: call.nativeToolName,
      });
      return true;
    },
    async streamWithRecovery(messages, onToken) {
      providerMessages = JSON.parse(JSON.stringify(messages));
      onToken('Read complete');
    },
  });
  await agent.streamResponse(0);
  assert.deepEqual(providerMessages.map(message => message.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal(providerMessages[2].tool_calls[0].function.name, 'read_file');
  assert.equal(providerMessages[2].tool_calls[0].function.arguments.path, filePath);
  assert.equal(providerMessages[3].tool_name, 'read_file');
  assert.equal(providerMessages[3].content, 'Actual file contents');
  const hiddenSeed = agent.messages.find(message => message.ollamaMessage?.tool_calls?.[0]?.function?.name === 'read_file');
  assert.equal(hiddenSeed.role, 'tool', 'Synthetic context remains hidden from chat rendering');
  assert.equal(agent.isStreaming, false);
  assert.equal(agent.messages.at(-1).status, 'completed');
});

test('stream recovery never appends a second generation to an already received partial file', async () => {
  const Agent = await agentClass(frameClock());
  const agent = Object.create(Agent.prototype);
  let calls = 0;
  Object.assign(agent, { provider: 'ollama', streamOllama: async (_messages, onToken) => { calls++; onToken('```html\n<html>'); throw new Error('network disconnected'); } });
  await assert.rejects(agent.streamWithRecovery([], () => {}), /network disconnected/);
  assert.equal(calls, 1);
});

test('stream burst coalesces to one latest-value update per display frame', async () => {
  const { createFrameBatcher } = await batcherModule;
  const clock = frameClock(), calls = [];
  const batch = createFrameBatcher(value => calls.push(value), clock.options);
  for (let i = 0; i < 200; i++) batch.schedule(i);
  assert.equal(clock.pending(), 1);
  clock.advance(6.94); // A 144 Hz frame is not delayed to a fixed 33 ms tick.
  assert.deepEqual(calls, [199]);
  batch.schedule(200); clock.advance(13.88);
  assert.deepEqual(calls, [199, 200]);
});

test('completion flushes synchronously and cancellation leaves no stale repaint', async () => {
  const { createFrameBatcher } = await batcherModule;
  const clock = frameClock(), calls = [];
  const batch = createFrameBatcher(value => calls.push(value), clock.options);
  batch.schedule('partial'); batch.schedule('complete'); batch.flush();
  assert.deepEqual(calls, ['complete']);
  assert.equal(clock.pending(), 0);
  batch.schedule('cancelled'); batch.cancel(); clock.advance();
  assert.deepEqual(calls, ['complete']);
  batch.flush();
  assert.deepEqual(calls, ['complete']);
});

test('a callback can schedule a later frame without losing the next update', async () => {
  const { createFrameBatcher } = await batcherModule;
  const clock = frameClock(), calls = [];
  const batch = createFrameBatcher(value => { calls.push(value); if (value === 1) batch.schedule(2); }, clock.options);
  batch.schedule(1); clock.advance();
  assert.equal(clock.pending(), 1);
  clock.advance(); assert.deepEqual(calls, [1, 2]);
});

test('streamed code is escaped without syntax detection, final code highlights once', async () => {
  let highlights = 0;
  global.window = { hljs: { highlightAuto: code => { highlights++; return { value: 'highlighted:' + code }; } } };
  const { renderMarkdown } = await importSource('src/renderer/utils/markdown.js');
  const code = '```html\n<script>alert(1)</script>\n```';
  assert.match(renderMarkdown(code, true), /&lt;script&gt;/);
  assert.equal(highlights, 0);
  assert.match(renderMarkdown(code), /highlighted:/);
  assert.equal(highlights, 1);
  delete global.window;
});

test('panel only offers Agente and Historial; legacy chat routing preserves one agent', async () => {
  const Agent = await agentClass(frameClock());
  const container = { innerHTML: '' };
  const agent = new Agent({ container, state: { aiModel: 'local-model', settings: {} } });
  agent.render();
  assert.match(container.innerHTML, /data-tab="agent"/);
  assert.match(container.innerHTML, /data-tab="history"/);
  assert.doesNotMatch(container.innerHTML, /data-tab="chat"/);
  const nodes = Object.fromEntries(['#ai-chat-view', '#ai-history-view', '#ai-floating-input', '.ai-model-toolbar', '#ai-history-list'].map(key => [key, { style: {} }]));
  container.querySelectorAll = () => [];
  container.querySelector = key => nodes[key];
  agent.switchTab('history');
  assert.equal(nodes['#ai-floating-input'].style.display, 'none');
  assert.equal(nodes['.ai-model-toolbar'].style.display, 'none');
  agent.switchTab('chat');
  assert.equal(agent.activeTab, 'agent');
  assert.equal(nodes['#ai-floating-input'].style.display, 'flex');
});

test('a completed fast stream is finalized once and cannot be overwritten by queued frames', async () => {
  const clock = frameClock(), Agent = await agentClass(clock), { agent } = streamAgent(Agent);
  agent.streamWithRecovery = async (_messages, onToken) => { for (let i = 0; i < 100; i++) onToken('x'); };
  await agent.streamResponse(0);
  assert.equal(agent.final, 'x'.repeat(100));
  assert.equal(agent.paints, 1);
  assert.equal(agent.detections, 1);
  assert.equal(agent.messages[0].content, 'x'.repeat(100));
  assert.equal(clock.pending(), 0);
  clock.advance(); assert.equal(agent.paints, 1);
});

test('abort retains the interrupted assistant draft and clears streaming even if the provider resolves normally', async () => {
  const clock = frameClock(), Agent = await agentClass(clock), { agent, content } = streamAgent(Agent);
  agent.streamWithRecovery = async (_messages, onToken) => { onToken('partial'); agent.abortController.abort(); };
  await agent.streamResponse(0);
  assert.match(content.innerHTML, /partial/);
  assert.equal(agent.messages.length, 1);
  assert.equal(agent.messages[0].content, 'partial');
  assert.equal(agent.messages[0].status, 'interrupted');
  assert.equal(agent.isStreaming, false);
  assert.equal(clock.pending(), 0);
  clock.advance(); assert.equal(agent.paints, undefined);
});

test('opening history does not disable agent tool execution', async () => {
  const clock = frameClock(), Agent = await agentClass(clock), { agent } = streamAgent(Agent);
  agent.streamWithRecovery = async (_messages, onToken) => onToken('{"tool":"read_file"}');
  agent.parseToolCalls = () => [{ tool: 'read_file', params: {} }];
  agent.runToolCallsInParallel = async calls => { agent.executed = calls.length; agent.abortController.abort(); };
  await agent.streamResponse(0);
  assert.equal(agent.activeTab, 'history');
  assert.equal(agent.executed, 1);
  assert.equal(clock.pending(), 0);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

test('a stopped old provider cannot clear the newer stream or append stale tokens', async () => {
  const clock = frameClock(), Agent = await agentClass(clock), { agent } = streamAgent(Agent);
  const calls = [];
  agent.streamWithRecovery = (_messages, onToken, signal) => {
    const pending = deferred(); calls.push({ ...pending, onToken, signal }); return pending.promise;
  };
  const oldRun = agent.streamResponse(0);
  calls[0].onToken('old partial');
  const oldController = agent.abortController;
  agent.stopGeneration();
  const newRun = agent.streamResponse(0);
  const newController = agent.abortController;
  agent._currentCheckpointId = 'new checkpoint';
  const draftsBeforeLateOldResult = JSON.stringify(agent.messages);
  assert.notEqual(newController, oldController);
  assert.equal(oldController.signal.aborted, true);
  calls[0].onToken('stale late token');
  calls[0].resolve();
  await oldRun;
  assert.equal(agent.abortController, newController);
  assert.equal(agent.isStreaming, true);
  assert.equal(agent._currentCheckpointId, 'new checkpoint');
  assert.equal(JSON.stringify(agent.messages), draftsBeforeLateOldResult);
  assert.equal(agent.messages.length, 2);
  assert.equal(agent.messages[0].content, 'old partial');
  calls[1].onToken('fresh response');
  calls[1].resolve();
  await newRun;
  assert.equal(agent.final, 'fresh response');
  assert.equal(agent.messages.length, 2);
  assert.equal(agent.messages[1].content, 'fresh response');
  assert.equal(agent.messages[1].status, 'completed');
  assert.equal(agent.abortController, null);
  assert.equal(agent.isStreaming, false);
  assert.equal(clock.pending(), 0);
});

test('an old handleSend cannot clear or save a newer active turn', async () => {
  const Agent = await agentClass(frameClock()), { agent } = streamAgent(Agent);
  const input = { value: 'first turn', style: {} }, sends = [];
  let saves = 0;
  agent.container = { querySelector: () => input };
  agent.ensureCheckpointStoreReady = async () => {};
  agent.buildUserMessage = value => value;
  agent.updateContextDisplay = () => {};
  agent.saveConversation = () => { saves++; };
  agent.streamResponse = () => { agent.isStreaming = true; const pending = deferred(); sends.push(pending); return pending.promise; };
  const oldSend = agent.handleSend();
  await new Promise(resolve => setImmediate(resolve));
  const oldTurn = agent._activeTurn;
  agent.stopGeneration();
  input.value = 'second turn';
  const newSend = agent.handleSend();
  await new Promise(resolve => setImmediate(resolve));
  const newTurn = agent._activeTurn;
  assert.notEqual(oldTurn, newTurn);
  assert.equal(saves, 2, 'Both user requests are persisted before their provider starts');
  sends[0].resolve(); await oldSend;
  assert.equal(agent._activeTurn, newTurn);
  assert.equal(saves, 2, 'A late old provider cannot persist or finish the newer turn');
  sends[1].resolve(); await newSend;
  assert.equal(agent._activeTurn, null);
  assert.equal(saves, 3, 'Only the new completed turn adds a final save');
});

test('stop invalidates a send still waiting for checkpoint initialization', async () => {
  const Agent = await agentClass(frameClock()), { agent } = streamAgent(Agent);
  const ready = deferred(), input = { value: 'pending turn', style: {} };
  let started = 0;
  agent.container = { querySelector: () => input };
  agent.ensureCheckpointStoreReady = () => ready.promise;
  agent.streamResponse = async () => { started++; };
  const send = agent.handleSend();
  agent.stopGeneration();
  ready.resolve(); await send;
  assert.equal(started, 0);
  assert.equal(agent.messages.length, 0);
  assert.equal(input.value, 'pending turn');
});

test('a late old tool result cannot append messages or update the new conversation', async () => {
  const Agent = await agentClass(frameClock()), { agent } = streamAgent(Agent);
  const oldController = new AbortController(), result = deferred();
  agent.abortController = oldController;
  agent.shouldConfirmToolCall = () => false;
  agent.describeAction = () => 'Read file';
  agent.addToolStep = () => ({});
  agent.executeTool = () => result.promise;
  agent.updateToolStep = () => { throw new Error('stale tool UI update'); };
  const run = agent.runToolCall({ tool: 'read_file', params: { path: '/project/current.js' } }, {});
  oldController.abort();
  const newController = new AbortController(); agent.abortController = newController;
  result.resolve('old contents');
  assert.equal(await run, false);
  assert.equal(agent.messages.length, 0);
  assert.equal(agent.abortController, newController);
});

test('a cancelled write queued behind a file lock never starts', async () => {
  const Agent = await agentClass(frameClock()), { agent } = streamAgent(Agent);
  const controller = new AbortController(), lock = deferred();
  agent.abortController = controller;
  agent.fileLocks = new Map([['file.js', lock.promise]]);
  agent.resolvePath = value => value;
  agent.shouldConfirmToolCall = () => { throw new Error('cancelled tool started'); };
  const run = agent.runToolCallsInParallel([{ tool: 'write_file', params: { path: 'file.js' } }], {}, controller.signal);
  controller.abort(); agent.abortController = new AbortController();
  lock.resolve(); await run;
  assert.equal(agent.messages.length, 0);
});

test('late context summarization cannot replace a newly selected conversation', async () => {
  const Agent = await agentClass(frameClock()), { agent } = streamAgent(Agent), result = deferred();
  let current = true, rendered = 0;
  agent.messages = Array.from({ length: 20 }, (_, index) => ({ role: 'user', content: String(index) }));
  agent.appendSystemNote = () => {};
  agent.chat = () => result.promise;
  agent.renderMessages = () => { rendered++; };
  const run = agent.summarizeOldContext(() => current);
  current = false;
  const selected = [{ role: 'user', content: 'different conversation' }];
  agent.messages = selected;
  result.resolve('old summary'); await run;
  assert.equal(agent.messages, selected);
  assert.equal(rendered, 0);
});
