// Preserve Ollama's native assistant/tool protocol as well as the legacy text
// envelope. Only complete, validated tool batches may enter the execution loop.
export async function streamOllamaAgent({
  model, messages, tools = [], onToken, signal, fetchImpl = fetch,
  unsupportedTools, onUnsupportedTools, onNativeMessage, contextLength = 16384,
}) {
  const configuredContext = Number(contextLength);
  const allocatedContext = Number.isFinite(configuredContext) && configuredContext > 0
    ? Math.max(4096, Math.min(32768, Math.floor(configuredContext))) : 16384;
  const request = (withTools, withThinking) => fetchImpl('http://localhost:11434/api/chat', {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, messages, stream: true, ...(withThinking ? { think: false } : {}),
      options: { temperature: 0.2, num_ctx: allocatedContext, num_predict: 8192 },
      ...(withTools && tools.length ? { tools } : {}),
    }),
  });
  let response;
  try {
    let withTools = !unsupportedTools, withThinking = true;
    for (let attempt = 0; attempt < 3; attempt++) {
      response = await request(withTools, withThinking);
      if (response.ok) break;
      const reason = (await response.text()).slice(0, 2000);
      if (withTools && response.status === 400 && /(?:does not support|unsupported|not supported).*tools?|tools?.*(?:unsupported|not supported)/i.test(reason)) {
        withTools = false;
        onUnsupportedTools?.();
      } else if (withThinking && response.status === 400 && /(?:does not support|unsupported|not supported).*(?:think|thinking)|(?:think|thinking).*(?:unsupported|not supported)/i.test(reason)) {
        withThinking = false;
      } else throw new Error('Ollama ' + response.status + ': ' + reason);
    }
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError') throw error;
    if (/^Ollama \d/.test(error.message)) throw error;
    throw new Error('No se pudo conectar con Ollama. ' + error.message);
  }
  if (!response.ok) throw new Error('Ollama ' + response.status + ': ' + (await response.text()).slice(0, 2000));
  if (!response.body) throw new Error('Ollama no devolvió un stream de respuesta.');
  const reader = response.body.getReader(), decoder = new TextDecoder();
  const calls = new Map(), ids = new Map(), declaredNames = new Set(tools.map(tool => tool.function?.name));
  let buffer = '', content = '', thinking = '', finalChunk = null;
  const invalid = message => new Error('Ollama devolvió ' + message + '.');
  const consume = line => {
    if (!line.trim()) return;
    if (finalChunk) throw invalid('datos después del cierre de la respuesta');
    let chunk;
    try { chunk = JSON.parse(line); } catch { throw invalid('una respuesta incompleta o inválida'); }
    if (chunk.error) throw new Error('Ollama: ' + chunk.error);
    const message = chunk.message || {};
    if (message.content != null && typeof message.content !== 'string') throw invalid('contenido inválido');
    if (message.thinking != null && typeof message.thinking !== 'string') throw invalid('razonamiento inválido');
    if (message.content) { content += message.content; onToken(message.content); }
    if (message.thinking) thinking += message.thinking;
    if (message.tool_calls != null && !Array.isArray(message.tool_calls)) throw invalid('llamadas de herramienta inválidas');
    for (const [offset, call] of (message.tool_calls || []).entries()) {
      if (!call || (call.type && call.type !== 'function')) throw invalid('una herramienta inválida');
      const fn = call.function || call;
      const index = call.index ?? fn.index;
      if (index != null && (!Number.isInteger(index) || index < 0)) throw invalid('un índice de herramienta inválido');
      if (call.id != null && (typeof call.id !== 'string' || !call.id)) throw invalid('un identificador de herramienta inválido');
      let accumulated = index != null ? calls.get(index) : call.id ? ids.get(call.id) : calls.get(offset);
      if (!accumulated) {
        const key = index ?? (call.id ? (calls.size ? Math.max(...calls.keys()) + 1 : 0) : offset);
        accumulated = { name: '', arguments: '', index, id: null };
        calls.set(key, accumulated);
      }
      if (call.id) {
        if ((accumulated.id && accumulated.id !== call.id) || (ids.has(call.id) && ids.get(call.id) !== accumulated)) throw invalid('una identidad de herramienta inconsistente');
        accumulated.id = call.id;
        ids.set(call.id, accumulated);
      }
      if (fn.name != null) {
        if (typeof fn.name !== 'string') throw invalid('un nombre de herramienta inválido');
        if (!accumulated.name) accumulated.name = fn.name;
        else if (fn.name !== accumulated.name) accumulated.name += fn.name;
      }
      if (typeof fn.arguments === 'string') {
        if (typeof accumulated.arguments !== 'string') throw invalid('argumentos de herramienta inconsistentes');
        accumulated.arguments += fn.arguments;
      } else if (fn.arguments != null) {
        if (typeof fn.arguments !== 'object' || Array.isArray(fn.arguments)) throw invalid('argumentos de herramienta inválidos');
        accumulated.arguments = fn.arguments;
      }
    }
    if (chunk.done === true) finalChunk = chunk;
  };
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n'); buffer = lines.pop();
      for (const line of lines) consume(line);
    }
    buffer += decoder.decode();
    consume(buffer);
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    if (!finalChunk || /^(?:length|max_tokens|max_length)$/i.test(finalChunk.done_reason || '')) {
      const error = new Error(!finalChunk
        ? 'Ollama cerró la conexión sin completar la respuesta. No se aplicó el contenido incompleto.'
        : 'Ollama alcanzó el límite de salida y devolvió una respuesta incompleta. No se aplicaron cambios.');
      error.code = 'OLLAMA_RESPONSE_INCOMPLETE';
      error.partialMessage = { role: 'assistant', content, ...(thinking ? { thinking } : {}) };
      throw error;
    }
    // Validate the entire batch before publishing any executable JSON token.
    const complete = [...calls.values()].map(call => {
      let params;
      try { params = typeof call.arguments === 'string' ? JSON.parse(call.arguments || '{}') : call.arguments; }
      catch { throw invalid('argumentos de herramienta incompletos. No se ejecutaron'); }
      if (!call.name || !declaredNames.has(call.name) || !params || typeof params !== 'object' || Array.isArray(params)) throw invalid('una herramienta inválida');
      return {
        type: 'function', ...(call.id ? { id: call.id } : {}),
        function: { ...(call.index != null ? { index: call.index } : {}), name: call.name, arguments: params },
      };
    });
    const message = { role: 'assistant', content, ...(thinking ? { thinking } : {}), ...(complete.length ? { tool_calls: complete } : {}) };
    const metadata = {
      doneReason: finalChunk.done_reason || 'stop',
      promptEvalCount: finalChunk.prompt_eval_count ?? null,
      evalCount: finalChunk.eval_count ?? null,
      contextLength: allocatedContext,
    };
    await onNativeMessage?.(message, metadata);
    for (const call of complete) onToken('\n' + JSON.stringify({ tool: call.function.name, params: call.function.arguments }) + '\n');
    return { message, ...metadata };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
