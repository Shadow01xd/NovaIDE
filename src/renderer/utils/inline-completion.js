// Context and response rules are shared by the one Monaco inline provider.
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
const TEXT_TAGS = new Set(['p', 'span', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'title', 'label', 'button', 'a', 'strong', 'em', 'b', 'i', 'small', 'figcaption', 'blockquote', 'textarea', 'option'])
const SEPARATE_WORDS = new Set(['a', 'al', 'de', 'del', 'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'por', 'para', 'con', 'sin', 'en', 'y', 'o', 'que', 'mi', 'tu', 'su', 'the', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with'])
const WORD = /[\p{L}\p{N}_]/u

export function htmlCursorContext(prefix) {
  const stack = []
  let i = 0
  let textStart = 0
  while (i < prefix.length) {
    const start = prefix.indexOf('<', i)
    if (start < 0) break
    if (prefix.startsWith('<!--', start)) {
      const end = prefix.indexOf('-->', start + 4)
      if (end < 0) return { openHtmlTags: stack, inComment: true, inOpeningTag: false, inElementContent: false, completionKind: 'code' }
      i = end + 3
      continue
    }
    const match = prefix.slice(start).match(/^<(\/)?([a-z][\w:-]*)/i)
    if (!match) { i = start + 1; continue }
    const name = match[2].toLowerCase()
    const parent = stack[stack.length - 1]
    // A '<' inside script/style source isn't necessarily an HTML tag.
    if ((parent === 'script' || parent === 'style') && !(match[1] && name === parent)) { i = start + 1; continue }
    let quote = ''
    let end = start + match[0].length
    for (; end < prefix.length; end++) {
      const c = prefix[end]
      if (quote) { if (c === quote) quote = '' }
      else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    if (end === prefix.length) {
      return { openHtmlTags: stack, openTagsChain: stack.join(' > '), inOpeningTag: true, inTag: true, inElementContent: false, completionKind: 'code' }
    }
    if (match[1]) {
      const index = stack.lastIndexOf(name)
      if (index >= 0) stack.length = index
    } else if (!VOID_TAGS.has(name) && prefix[end - 1] !== '/') stack.push(name)
    i = end + 1
    textStart = i
  }
  const parent = stack[stack.length - 1] || ''
  const text = prefix.slice(textStart)
  const embeddedLanguage = parent === 'script' ? 'javascript' : parent === 'style' ? 'css' : undefined
  const prose = !embeddedLanguage && (TEXT_TAGS.has(parent) || (parent === 'div' && /\p{L}/u.test(text)))
  return {
    openHtmlTags: stack,
    openTagsChain: stack.join(' > '),
    inOpeningTag: false,
    inTag: false,
    inElementContent: stack.length > 0,
    completionKind: prose ? 'prose' : 'code',
    embeddedLanguage,
    textBeforeCursor: text,
  }
}

export function inlineContext(model, position) {
  const line = model.getLineContent(position.lineNumber)
  const beforeCursor = line.slice(0, position.column - 1)
  const afterCursor = line.slice(position.column - 1)
  const prefix = model.getValueInRange({ startLineNumber: Math.max(1, position.lineNumber - 70), startColumn: 1, endLineNumber: position.lineNumber, endColumn: position.column }).slice(-8000)
  const endLine = Math.min(model.getLineCount(), position.lineNumber + 24)
  const suffix = model.getValueInRange({ startLineNumber: position.lineNumber, startColumn: position.column, endLineNumber: endLine, endColumn: model.getLineMaxColumn(endLine) }).slice(0, 1800)
  const language = model.getLanguageId()
  const html = language === 'html' ? htmlCursorContext(prefix) : {}
  return { language, prefix, suffix, beforeCursor, afterCursor, completionKind: 'code', ...html }
}

export function shouldRequestInline(context, explicit = false) {
  const { beforeCursor, afterCursor } = context
  if (context.inComment || beforeCursor.length > 1400) return false
  if (!beforeCursor.trim()) return explicit
  if (WORD.test(beforeCursor.slice(-1)) && WORD.test(afterCursor.slice(0, 1))) return false
  if (context.completionKind === 'prose') return /\p{L}/u.test(beforeCursor)
  if (/^\s*(?:\/\/|#|\*)\s*$/.test(beforeCursor)) return false
  if (/^[\s\]\)}>,;]+$/.test(beforeCursor)) return false
  return explicit || beforeCursor.trim().length >= 2 || /[.(<{"'`[]$/.test(beforeCursor)
}

function removeEcho(text, before, prose) {
  const compare = value => prose ? value.toLocaleLowerCase() : value
  const a = compare(before), b = compare(text)
  for (let length = Math.min(before.length, text.length); length >= 2; length--) {
    if (a.slice(-length) === b.slice(0, length)) {
      return { text: text.slice(length), continuedWord: WORD.test(text[length - 1] || '') && WORD.test(text[length] || '') }
    }
  }
  const token = before.match(/([\p{L}\p{N}_]+)$/u)?.[1] || ''
  if (prose && token.length === 1 && !SEPARATE_WORDS.has(token.toLowerCase()) && compare(token) === b[0]) {
    return { text: text.slice(1), continuedWord: true }
  }
  return { text, continuedWord: false }
}

export function normalizeInlineSuggestion(value, context) {
  if (typeof value !== 'string' || !value.trim()) return ''
  let text = value.replace(/\r\n?/g, '\n')
    .replace(/^\s*```[\w-]*[^\S\n]*\n/, '').replace(/\n?```\s*$/, '').trimEnd()
  if (/^(?:Here(?: is|'s)|Aquí (?:está|tienes)|Claro[,!:]|Sure[,!:])/i.test(text.trimStart())) return ''
  const prose = context.completionKind === 'prose'
  const echo = removeEcho(text, context.beforeCursor || '', prose)
  text = echo.text
  const suffix = context.suffix || ''
  const comparisonSuffix = context.language === 'html' ? suffix.trimStart() : suffix
  for (let n = Math.min(text.length, comparisonSuffix.length); n > 0; n--) {
    const end = text.slice(-n), start = comparisonSuffix.slice(0, n)
    if (context.language === 'html' ? end.toLowerCase() === start.toLowerCase() : end === start) { text = text.slice(0, -n); break }
  }
  if (prose) {
    const parent = context.openHtmlTags?.at(-1)
    const close = parent ? `</${parent}>` : ''
    // Text inside a paragraph stays text. Never invent a link or a new block.
    if (/<[a-z!]/i.test(text)) return ''
    const closingTags = text.match(/<\/[^>]*>/g) || []
    if (closingTags.some(tag => tag.toLowerCase() !== close.toLowerCase())) return ''
    text = text.split('\n')[0]
    if (text.length > 280) text = text.slice(0, 280).replace(/\s+\S*$/, '')
    const lastWord = context.beforeCursor?.match(/([\p{L}\p{N}_]+)$/u)?.[1] || ''
    const firstWord = text.trimStart().match(/^([\p{L}\p{N}_]+)/u)?.[1] || ''
    if (!echo.continuedWord && !/\s$/.test(context.beforeCursor || '') && !/^\s/.test(text) && WORD.test(context.beforeCursor?.slice(-1) || '') && firstWord && (SEPARATE_WORDS.has(lastWord.toLowerCase()) || SEPARATE_WORDS.has(firstWord.toLowerCase()))) text = ' ' + text
  } else if (context.language === 'html' && context.prefix.trim() && /<!doctype|<\/?(?:html|head|body)\b/i.test(text)) return ''
  // Monaco only permits multiline inline inserts at the end of a line.
  if (context.afterCursor || prose || context.inOpeningTag) text = text.split('\n')[0]
  if (text.length > 1000) text = text.slice(0, 1000).split('\n').slice(0, -1).join('\n')
  if (!text.trim() || comparisonSuffix.startsWith(text)) return ''
  return text
}

export function inlineConfiguration(state, storage) {
  const provider = state.aiProvider || storage.getItem('ide_provider') || 'ollama'
  const model = state.aiModel || (provider === 'ollama' ? 'deepseek-coder' : 'deepseek-chat')
  const apiKey = provider === 'deepseek' ? storage.getItem('ide_deepseek_key') || storage.getItem('ide_deepseek_api_key') || ''
    : provider === 'groq' ? storage.getItem('ide_groq_key') || storage.getItem('ide_groq_api_key') || '' : ''
  return { provider, model, apiKey, ...(provider === 'ollama' && state.settings?.ollamaBaseUrl ? { baseUrl: state.settings.ollamaBaseUrl } : {}) }
}

// Every superseded promise settles. A cancelled transport may finish later, but
// it cannot populate the cache or return content for an old model/cursor version.
export function createInlineRequestManager({ request, cancel = () => {}, debounceMs = 260, timeoutMs = 12000 }) {
  let active = null
  let sequence = 0
  const cache = new Map()
  const empty = { text: '', cancelled: true }
  const stop = () => {
    if (!active) return
    const record = active
    active = null
    clearTimeout(record.timer)
    clearTimeout(record.timeout)
    record.subscription?.dispose()
    if (record.started) { try { cancel(record.id) } catch {} }
    record.resolve(empty)
  }
  const run = ({ key, payload, valid = () => true, token, explicit = false }) => {
    stop()
    if (token?.isCancellationRequested || !valid()) return Promise.resolve(empty)
    const cached = cache.get(key)
    if (cached && Date.now() - cached.at < 30000) return Promise.resolve({ text: cached.text })
    return new Promise(resolve => {
      const record = { id: `inline-${Date.now().toString(36)}-${++sequence}`, resolve, started: false }
      active = record
      const finish = text => {
        if (active !== record) return
        active = null
        clearTimeout(record.timeout)
        record.subscription?.dispose()
        if (!valid() || token?.isCancellationRequested) return resolve(empty)
        if (text) {
          cache.set(key, { text, at: Date.now() })
          if (cache.size > 24) cache.delete(cache.keys().next().value)
        }
        resolve({ text })
      }
      record.subscription = token?.onCancellationRequested?.(() => { if (active === record) stop() })
      record.timer = setTimeout(async () => {
        if (active !== record || !valid() || token?.isCancellationRequested) { if (active === record) stop(); return }
        record.started = true
        record.timeout = setTimeout(() => { if (active === record) stop() }, timeoutMs)
        try { finish(await request({ ...payload, requestId: record.id })) } catch { finish('') }
      }, explicit ? 0 : debounceMs)
    })
  }
  return { run, cancel: stop, clear() { stop(); cache.clear() } }
}
