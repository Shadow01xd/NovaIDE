import { createInlineRequestManager, htmlCursorContext, inlineConfiguration, inlineContext, normalizeInlineSuggestion, shouldRequestInline } from '../utils/inline-completion.js'
import '../styles/ghost-text.css'

// Monaco owns Tab, partial acceptance and undo. Animation never changes a model.
export function createGhostTextController(monaco, editor, state, options = {}) {
  const storage = options.storage || localStorage
  const api = options.api || window.api
  const manager = createInlineRequestManager({
    request: options.request || (payload => api.aiInlineComplete(payload)),
    cancel: options.cancel || (requestId => api.aiInlineCancel?.(requestId)),
    debounceMs: options.debounceMs ?? 280,
  })
  const subscriptions = []
  const accepted = editor.createDecorationsCollection()
  let acceptedTimer
  let anchor = null
  let continuation = null
  let dismissed = null
  let disposed = false
  let presentation = ''
  let presentationQueued = false
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const commandId = `nvcode.inline.accepted.${editor.getId()}`
  const uriOf = model => model.uri.toString()
  const positionKey = (model, position) => `${uriOf(model)}:${model.getVersionId()}:${position.lineNumber}:${position.column}`
  const animateAcceptance = info => {
    if (disposed || reducedMotion.matches || !info) return
    const model = editor.getModel()
    if (!model || uriOf(model) !== info.uri) return
    const start = model.getPositionAt(info.offset)
    const end = model.getPositionAt(info.offset + info.length)
    accepted.set([{ range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column), options: { description: 'Accepted inline completion', inlineClassName: 'nv-ghost-accepted' } }])
    clearTimeout(acceptedTimer)
    acceptedTimer = setTimeout(() => accepted.clear(), 260)
  }
  subscriptions.push(monaco.editor.registerCommand(commandId, (_accessor, info) => animateAcceptance(info)))

  const updatePresentation = () => {
    if (disposed) return
    const model = editor.getModel(), position = editor.getPosition()
    if (!model || !position) return
    const language = model.getLanguageId()
    const prose = language === 'html' && inlineContext(model, position).completionKind === 'prose'
    const key = `${language}:${prose}`
    if (presentation === key) return
    presentation = key
    editor.updateOptions({
      wordBasedSuggestions: language === 'html' ? 'off' : 'currentDocument',
      suggest: { preview: false },
      quickSuggestions: language === 'html'
        ? { other: !prose, comments: false, strings: false }
        : { other: true, comments: language === 'javascript' || language === 'typescript', strings: true },
    })
    if (prose) editor.trigger('inline-context', 'hideSuggestWidget', {})
  }
  const schedulePresentation = () => {
    if (presentationQueued) return
    presentationQueued = true
    queueMicrotask(() => { presentationQueued = false; updatePresentation() })
  }
  const result = (text, model, position) => ({
    items: [{ insertText: text, range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column), completeBracketPairs: false, command: { id: commandId, title: 'Aceptar sugerencia', arguments: [{ uri: uriOf(model), offset: model.getOffsetAt(position), length: text.length }] } }],
    suppressSuggestions: true,
    enableForwardStability: true,
  })
  const provider = {
    async provideInlineCompletions(model, position, context, token) {
      const none = { items: [] }
      if (disposed || model.isDisposed() || editor.getModel() !== model || token.isCancellationRequested || context.selectedSuggestionInfo) return none
      if (model.getValueLength() > 1000000 || !editor.getSelection()?.isEmpty()) return none
      const snapshot = inlineContext(model, position)
      const explicit = context.triggerKind === monaco.languages.InlineCompletionTriggerKind.Explicit
      if (!shouldRequestInline(snapshot, explicit)) return none
      const config = inlineConfiguration(state, storage)
      if (config.provider !== 'ollama' && !config.apiKey) return none
      const key = positionKey(model, position)
      if (dismissed?.key === key && Date.now() - dismissed.at < 3000 && !explicit) return none
      const configKey = `${config.provider}:${config.model}`
      const valid = () => {
        if (disposed || model.isDisposed() || editor.getModel() !== model || model.getVersionId() !== version) return false
        const current = editor.getPosition()
        return current?.lineNumber === position.lineNumber && current?.column === position.column && `${inlineConfiguration(state, storage).provider}:${state.aiModel || config.model}` === configKey
      }
      const version = model.getVersionId()
      anchor = { model, version, position }
      // Keep a shown continuation steady while the user types its matching prefix.
      if (continuation?.uri === uriOf(model) && continuation.configKey === configKey && snapshot.suffix === continuation.suffix && snapshot.prefix.startsWith(continuation.prefix) && Date.now() - continuation.at < 30000) {
        const typed = snapshot.prefix.slice(continuation.prefix.length)
        if (continuation.text.startsWith(typed)) {
          const remainder = continuation.text.slice(typed.length)
          if (remainder) return result(remainder, model, position)
        }
      }
      const payload = {
        ...config,
        prefix: snapshot.prefix,
        suffix: snapshot.suffix,
        beforeCursor: snapshot.beforeCursor,
        extendedContext: snapshot.prefix.slice(-5500) + snapshot.suffix,
        language: snapshot.embeddedLanguage || snapshot.language,
        currentLine: position.lineNumber,
        filePath: state.currentFile || model.uri.path || '',
        completionKind: snapshot.completionKind,
        structuralContext: {
          completionKind: snapshot.completionKind,
          openHtmlTags: snapshot.openHtmlTags,
          openTagsChain: snapshot.openTagsChain,
          inOpeningTag: snapshot.inOpeningTag,
          inTag: snapshot.inTag,
          inElementContent: snapshot.inElementContent,
          embeddedLanguage: snapshot.embeddedLanguage,
          lineBeforeCursor: snapshot.beforeCursor,
          lineAfterCursor: snapshot.afterCursor,
        },
      }
      const response = await manager.run({ key: `${configKey}:${key}`, payload, token, valid, explicit })
      if (response.cancelled || !valid() || token.isCancellationRequested) return none
      const text = normalizeInlineSuggestion(response.text, snapshot)
      if (!text) return none
      continuation = { uri: uriOf(model), configKey, prefix: snapshot.prefix, suffix: snapshot.suffix, text, at: Date.now() }
      return result(text, model, position)
    },
    handlePartialAccept(_completions, _item, acceptedCharacters) {
      const model = editor.getModel(), position = editor.getPosition()
      if (!model || !position || !acceptedCharacters) return
      const end = model.getOffsetAt(position)
      animateAcceptance({ uri: uriOf(model), offset: Math.max(0, end - acceptedCharacters), length: acceptedCharacters })
    },
    freeInlineCompletions() {},
  }
  subscriptions.push(monaco.languages.registerInlineCompletionsProvider('*', provider))
  subscriptions.push(editor.onDidChangeModelContent(() => { manager.cancel(); schedulePresentation() }))
  subscriptions.push(editor.onDidChangeCursorPosition(() => {
    const current = editor.getPosition()
    if (anchor && (editor.getModel() !== anchor.model || current?.lineNumber !== anchor.position.lineNumber || current?.column !== anchor.position.column)) manager.cancel()
    schedulePresentation()
  }))
  subscriptions.push(editor.onDidChangeModel(() => { manager.clear(); continuation = null; anchor = null; presentation = ''; schedulePresentation() }))
  subscriptions.push(editor.onDidChangeModelLanguage(() => { manager.clear(); continuation = null; presentation = ''; schedulePresentation() }))
  subscriptions.push(editor.onDidBlurEditorText(() => manager.cancel()))
  subscriptions.push(editor.onKeyDown(event => {
    if (event.keyCode === monaco.KeyCode.Escape) {
      const model = editor.getModel(), position = editor.getPosition()
      if (model && position) dismissed = { key: positionKey(model, position), at: Date.now() }
      continuation = null
      manager.cancel()
    }
  }))
  const clear = () => { manager.clear(); continuation = null; dismissed = null }
  subscriptions.push(state.on('aiModelChanged', clear))
  subscriptions.push(editor.addAction({ id: 'nvcode.inline.trigger', label: 'Mostrar sugerencia IA', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyI], run: () => editor.trigger('inline-manual', 'editor.action.inlineSuggest.trigger', {}) }))
  const dispose = () => {
    if (disposed) return
    disposed = true
    manager.clear()
    clearTimeout(acceptedTimer)
    accepted.clear()
    subscriptions.forEach(subscription => typeof subscription === 'function' ? subscription() : subscription?.dispose?.())
  }
  subscriptions.push(editor.onDidDispose(dispose))
  schedulePresentation()
  return { provider, clear, dispose, trigger: () => editor.trigger('inline-manual', 'editor.action.inlineSuggest.trigger', {}) }
}

// Bare Emmet-like abbreviations are useful in markup, never in paragraph prose.
export function canOfferHtmlAbbreviation(prefix) {
  const context = htmlCursorContext(prefix)
  if (context.inComment || context.inOpeningTag || context.completionKind === 'prose' || context.embeddedLanguage) return false
  const line = prefix.split('\n').at(-1)
  return /^\s*[a-z][\w-]*$/i.test(line)
}
