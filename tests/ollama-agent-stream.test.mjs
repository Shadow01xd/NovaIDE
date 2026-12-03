import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../src/renderer/utils/ollama-agent-stream.js', import.meta.url), 'utf8');
const { streamOllamaAgent } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const tools = [{ type: 'function', function: { name: 'search_replace', parameters: { type: 'object' } } }];
const chunk = message => JSON.stringify({ message });
const stream = (strings, { done = true, doneReason = 'stop', extra = {} } = {}) => new Response(new ReadableStream({
  start(controller) {
    for (const value of strings) controller.enqueue(new TextEncoder().encode(value));
    if (done) controller.enqueue(new TextEncoder().encode('\n' + JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: doneReason, ...extra })));
    controller.close();
  },
}));

test('Ollama receives real tool schemas and final non-newline native calls execute once with UTF8 intact', async () => {
  const tokens = [], requests = [];
  const text = chunk({ content: 'Edición ' }) + '\n' + chunk({ tool_calls: [{ function: { index: 0, name: 'search_replace', arguments: { path: 'á/index.html', search: 'antes', replace: 'después' } } }] });
  await streamOllamaAgent({ model: 'local', messages: [{ role: 'user', content: 'Modifica el archivo' }], tools,
    onToken: token => tokens.push(token), fetchImpl: async (_url, options) => { requests.push(JSON.parse(options.body)); return stream([text.slice(0, 21), text.slice(21)]); } });
  assert.deepEqual(requests[0].tools, tools);
  assert.equal(requests[0].think, false);
  assert.equal(requests[0].options.num_ctx, 16384);
  assert.equal(requests[0].options.num_predict, 8192);
  assert.equal(requests[0].options.temperature, 0.2);
  assert.equal(tokens[0], 'Edición ');
  assert.deepEqual(JSON.parse(tokens[1]), { tool: 'search_replace', params: { path: 'á/index.html', search: 'antes', replace: 'después' } });
  assert.equal(tokens.length, 2);
});

test('fragmented native tool arguments are joined before being forwarded', async () => {
  const tokens = [];
  await streamOllamaAgent({ model: 'local', messages: [], tools, onToken: token => tokens.push(token),
    fetchImpl: async () => stream([
      chunk({ tool_calls: [{ function: { index: 0, name: 'search_replace', arguments: '{"path":"a.js",' } }] }) + '\n',
      chunk({ tool_calls: [{ function: { index: 0, arguments: '"search":"old","replace":"new"}' } }] }),
    ]) });
  assert.equal(tokens.length, 1);
  assert.equal(JSON.parse(tokens[0]).params.replace, 'new');
});

test('a model without tool support is retried in text mode so guarded complete-file recovery remains available', async () => {
  const requests = [], tokens = []; let unsupported = 0;
  await streamOllamaAgent({ model: 'legacy', messages: [], tools, onToken: token => tokens.push(token), onUnsupportedTools: () => unsupported++,
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return requests.length === 1 ? new Response('{"error":"model does not support tools"}', { status: 400 }) : stream([chunk({ content: 'complete file response' })]);
    } });
  assert.equal(unsupported, 1);
  assert.ok(requests[0].tools);
  assert.equal('tools' in requests[1], false);
  assert.deepEqual(tokens, ['complete file response']);
});

test('malformed or unknown native calls never forward a partial tool batch', async () => {
  for (const call of [
    { name: 'search_replace', arguments: '{"path":' },
    { name: 'imaginary_delete', arguments: {} },
  ]) {
    const tokens = [];
    await assert.rejects(streamOllamaAgent({ model: 'local', messages: [], tools, onToken: token => tokens.push(token),
      fetchImpl: async () => stream([chunk({ tool_calls: [
        { function: { index: 0, name: 'search_replace', arguments: { path: 'good.js', search: 'a', replace: 'b' } } },
        { function: { index: 1, ...call } },
      ] })]) }), /argumentos|inválida/);
    assert.deepEqual(tokens, []);
  }
});

test('aborted requests and explicit Ollama error chunks surface instead of silently succeeding', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(streamOllamaAgent({ model: 'local', messages: [], tools, signal: controller.signal, onToken() {}, fetchImpl: async () => stream([]) }), { name: 'AbortError' });
  await assert.rejects(streamOllamaAgent({ model: 'local', messages: [], tools, onToken() {}, fetchImpl: async () => stream(['{"error":"model unloaded"}']) }), /model unloaded/);
});

test('completed native assistant messages preserve calls and thinking for a subsequent native tool exchange', async () => {
  const calls = [
    { id: 'call-edit', type: 'function', function: { index: 0, name: 'search_replace', arguments: { path: 'index.html', search: 'Antes', replace: 'Después' } } },
  ];
  const order = [];
  const result = await streamOllamaAgent({ model: 'qwen', messages: [], tools,
    onToken: token => order.push(['token', token]),
    onNativeMessage: (message, metadata) => order.push(['native', message, metadata]),
    fetchImpl: async () => stream([
      chunk({ thinking: 'Internal reasoning. ' }) + '\n',
      chunk({ role: 'assistant', content: 'Voy a editar.', tool_calls: calls }),
    ], { extra: { prompt_eval_count: 841, eval_count: 34 } }),
  });
  assert.deepEqual(result.message, { role: 'assistant', content: 'Voy a editar.', thinking: 'Internal reasoning. ', tool_calls: calls });
  assert.equal(result.promptEvalCount, 841);
  assert.equal(result.evalCount, 34);
  assert.equal(result.contextLength, 16384);
  assert.equal(result.doneReason, 'stop');
  assert.deepEqual(order.map(entry => entry[0]), ['token', 'native', 'token']);
  assert.equal(order[2][1].includes('Internal reasoning'), false);

  const history = [result.message, { role: 'tool', tool_name: 'search_replace', content: 'Archivo guardado.' }];
  let request;
  await streamOllamaAgent({ model: 'qwen', messages: history, tools, onToken() {},
    fetchImpl: async (_url, options) => { request = JSON.parse(options.body); return stream([chunk({ content: 'Listo.' })]); },
  });
  assert.deepEqual(request.messages, history);
});

test('EOF without done:true and length completion reject even syntactically complete native calls', async () => {
  for (const ending of [{ done: false }, { doneReason: 'length' }]) {
    const tokens = [], messages = [];
    await assert.rejects(streamOllamaAgent({ model: 'qwen', messages: [], tools,
      onToken: token => tokens.push(token), onNativeMessage: message => messages.push(message),
      fetchImpl: async () => stream([chunk({ content: '```html\n<body>Incomplete', tool_calls: [
        { function: { index: 0, name: 'search_replace', arguments: { path: 'index.html', search: 'old', replace: 'new' } } },
      ] })], ending),
    }), error => {
      assert.equal(error.code, 'OLLAMA_RESPONSE_INCOMPLETE');
      assert.equal(error.partialMessage.content, '```html\n<body>Incomplete');
      return true;
    });
    assert.deepEqual(messages, []);
    assert.deepEqual(tokens, ['```html\n<body>Incomplete']);
  }
});

test('explicit done:true is required for code-only responses as well as native calls', async () => {
  await assert.rejects(streamOllamaAgent({ model: 'qwen', messages: [], tools, onToken() {},
    fetchImpl: async () => stream([chunk({ content: '<html><body>Looks complete</body></html>' })], { done: false }),
  }), { code: 'OLLAMA_RESPONSE_INCOMPLETE' });
});

test('context length is bounded without changing the configured global Ollama model', async () => {
  for (const [contextLength, expected] of [[8192, 8192], [65536, 32768], [1024, 4096], [-4, 16384], ['bad', 16384]]) {
    let body;
    const result = await streamOllamaAgent({ model: 'qwen', messages: [], tools, contextLength, onToken() {},
      fetchImpl: async (_url, options) => { body = JSON.parse(options.body); return stream([]); },
    });
    assert.equal(body.options.num_ctx, expected);
    assert.equal(result.contextLength, expected);
    assert.equal(body.think, false);
  }
});

test('older non-thinking models retry without the thinking option while retaining native tools', async () => {
  const requests = [];
  await streamOllamaAgent({ model: 'older', messages: [], tools, onToken() {},
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return requests.length === 1 ? new Response('{"error":"model does not support thinking"}', { status: 400 }) : stream([]);
    },
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].think, false);
  assert.equal('think' in requests[1], false);
  assert.deepEqual(requests[1].tools, tools);
});

test('invalid complete native batches never reach the native callback', async () => {
  let count = 0;
  await assert.rejects(streamOllamaAgent({ model: 'qwen', messages: [], tools, onToken() {}, onNativeMessage() { count++; },
    fetchImpl: async () => stream([chunk({ tool_calls: [
      { function: { index: 0, name: 'search_replace', arguments: { path: 'index.html', search: 'a', replace: 'b' } } },
      { function: { index: 1, name: 'search_replace', arguments: '{"incomplete":' } },
    ] })]),
  }), /argumentos/);
  assert.equal(count, 0);
});

test('byte-split multibyte content and final done chunk without newline retain their exact native message', async () => {
  const bytes = new TextEncoder().encode(chunk({ content: 'GPU edición 🟦' }) + '\n' + JSON.stringify({ done: true, done_reason: 'stop', message: { content: '' } }));
  const result = await streamOllamaAgent({ model: 'qwen', messages: [], tools, onToken() {}, fetchImpl: async () => new Response(new ReadableStream({
    start(controller) { for (let index = 0; index < bytes.length; index++) controller.enqueue(bytes.slice(index, index + 1)); controller.close(); },
  })) });
  assert.equal(result.message.content, 'GPU edición 🟦');
});
