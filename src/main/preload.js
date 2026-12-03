// src/main/preload.js
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('api', {
  // Path utilities (via IPC handlers)
  pathJoin: (...args) => ipcRenderer.invoke('path:join', ...args),
  pathIsAbsolute: (p) => ipcRenderer.invoke('path:isAbsolute', p),
  pathDirname: (p) => ipcRenderer.invoke('path:dirname', p),
  pathBasename: (p) => ipcRenderer.invoke('path:basename', p),
  // File system
  openFolder:    ()        => ipcRenderer.invoke('dialog:openFolder'),
  saveAs:        (p)       => ipcRenderer.invoke('dialog:saveAs', p),
  confirmDialog: (msg, detail) => ipcRenderer.invoke('dialog:confirm', msg, detail),
  readDir:       (p)       => ipcRenderer.invoke('fs:readDir', p),
  readDirSub:    (p)       => ipcRenderer.invoke('fs:readDirSub', p),
  readFile:      (p, opts)  => ipcRenderer.invoke('fs:readFile', p, opts),
  saveFile:      (p, c)    => ipcRenderer.invoke('fs:saveFile', p, c),
  copyFile:      (s, d)    => ipcRenderer.invoke('fs:copyFile', s, d),
  stat:          (p)       => ipcRenderer.invoke('fs:stat', p),
  deleteFile:    (p)       => ipcRenderer.invoke('fs:deleteFile', p),
  rename:        (o, n)    => ipcRenderer.invoke('fs:rename', o, n),
  createFile:    (p)       => ipcRenderer.invoke('fs:createFile', p),
  createDir:     (p)       => ipcRenderer.invoke('fs:createDir', p),
  exists:        (p)       => ipcRenderer.invoke('fs:exists', p),
  openInShell:   (p)       => ipcRenderer.invoke('shell:open', p),

  // AI
  aiModels: ()             => ipcRenderer.invoke('ai:models'),
  aiChat:   (msgs, model)  => ipcRenderer.invoke('ai:chat', { messages: msgs, model }),
  aiStream: (msgs, model, reqId) => ipcRenderer.invoke('ai:stream', { messages: msgs, model, reqId }),
  aiInlineComplete: (payload) => ipcRenderer.invoke('ai:inlineComplete', payload),
  aiInlineCancel: (requestId) => ipcRenderer.send('ai:inlineCancel', requestId),
  getDisplayTiming: () => ipcRenderer.invoke('display:getTiming'),
  onDisplayTiming: (fn) => {
    const listener = (_, timing) => fn(timing)
    ipcRenderer.on('display:timing', listener)
    return () => ipcRenderer.removeListener('display:timing', listener)
  },
  windowAction: (action) => ipcRenderer.invoke('window:action', action),
  getWindowState: () => ipcRenderer.invoke('window:getState'),
  onWindowState: (fn) => {
    const listener = (_, state) => fn(state)
    ipcRenderer.on('window:state', listener)
    return () => ipcRenderer.removeListener('window:state', listener)
  },
  appMenuCommand: (id) => ipcRenderer.invoke('app-menu:command', id),
  onAiToken: (fn)          => {
    const wrapped = (_, d) => fn(d)
    ipcRenderer.on('ai:token', wrapped)
    return () => ipcRenderer.removeListener('ai:token', wrapped)
  },

  // LSP
  lspStart: (languageId) => ipcRenderer.invoke('lsp:start', { languageId }),
  lspDidOpen: (payload) => ipcRenderer.invoke('lsp:didOpen', payload),
  lspDidChange: (payload) => ipcRenderer.invoke('lsp:didChange', payload),
  lspDidClose: (payload) => ipcRenderer.invoke('lsp:didClose', payload),
  lspCompletion: (payload) => ipcRenderer.invoke('lsp:completion', payload),
  lspHover: (payload) => ipcRenderer.invoke('lsp:hover', payload),
  lspDefinition: (payload) => ipcRenderer.invoke('lsp:definition', payload),

  // Terminal
  termCreate: (id, cwd)    => ipcRenderer.invoke('terminal:create', { id, cwd }),
  termWrite:  (id, data)   => ipcRenderer.send('terminal:write', { id, data }),
  termResize: (id, c, r)   => ipcRenderer.send('terminal:resize', { id, cols: c, rows: r }),
  termKill:   (id)         => ipcRenderer.invoke('terminal:kill', id),
  onTermData: (fn)         => {
    const w = (_, d) => fn(d)
    ipcRenderer.on('terminal:data', w)
    return () => ipcRenderer.removeListener('terminal:data', w)
  },
  onTermExit: (fn)         => {
    const w = (_, d) => fn(d)
    ipcRenderer.on('terminal:exit', w)
    return () => ipcRenderer.removeListener('terminal:exit', w)
  },

  // Menu events
  onMenu: (fn) => {
    const events = ['openFolder','newFile','save','saveAs','toggleExplorer','closeExplorer','toggleTerminal','toggleAI','toggleExtensions','toggleSearch','undo','redo']
    const listeners = events.map(e => {
      const w = () => fn(e)
      ipcRenderer.on(`menu:${e}`, w)
      return [e, w]
    })
    return () => listeners.forEach(([e, w]) => ipcRenderer.removeListener(`menu:${e}`, w))
  },

  // Settings
  getSettings: ()    => ipcRenderer.invoke('settings:get'),
  setSettings: (d)   => ipcRenderer.invoke('settings:set', d),

  // AI Agent Tools (consolidated - use these instead of fs:* for agent operations)
  agentSetWorkspace: (workspace) => ipcRenderer.invoke('agent:setWorkspace', workspace),
  agentHistoryLoad: (workspace) => ipcRenderer.invoke('agent-history:load', workspace),
  agentHistorySaveConversation: (workspace, conversation) => ipcRenderer.invoke('agent-history:saveConversation', workspace, conversation),
  agentHistoryDeleteConversation: (workspace, id) => ipcRenderer.invoke('agent-history:deleteConversation', workspace, id),
  agentCheckpointCreate: (workspace, options) => ipcRenderer.invoke('agent-history:checkpointCreate', workspace, options),
  agentCheckpointAddPaths: (workspace, id, paths) => ipcRenderer.invoke('agent-history:checkpointAddPaths', workspace, id, paths),
  agentCheckpointFinalize: (workspace, id, paths) => ipcRenderer.invoke('agent-history:checkpointFinalize', workspace, id, paths),
  agentCheckpointMeta: (workspace, id, meta) => ipcRenderer.invoke('agent-history:checkpointMeta', workspace, id, meta),
  agentCheckpointStats: (workspace, id, filePath, added, removed) => ipcRenderer.invoke('agent-history:checkpointStats', workspace, id, filePath, added, removed),
  agentCheckpointRestore: (workspace, ids) => ipcRenderer.invoke('agent-history:checkpointRestore', workspace, ids),
  agentCheckpointRemove: (workspace, ids) => ipcRenderer.invoke('agent-history:checkpointRemove', workspace, ids),
  agentCheckpointClear: (workspace) => ipcRenderer.invoke('agent-history:checkpointClear', workspace),
  agentReadFile:            (p, opts)   => ipcRenderer.invoke('agent:readFile', p, opts),
  agentWriteFile:           (p, c)      => ipcRenderer.invoke('agent:writeFile', p, c),
  agentCreateFile:          (p, c)      => ipcRenderer.invoke('agent:createFile', p, c),
  agentDeleteFile:          (p)         => ipcRenderer.invoke('agent:deleteFile', p),
  agentDeleteDirectory:     (p)         => ipcRenderer.invoke('agent:deleteDirectory', p),
  agentListFiles:           (p)         => ipcRenderer.invoke('agent:listFiles', p),
  agentSearch:              (q, d)      => ipcRenderer.invoke('agent:searchInFiles', q, d),
  agentCreateDir:           (p)         => ipcRenderer.invoke('agent:createDir', p),
  agentMoveFile:            (src, dest) => ipcRenderer.invoke('agent:moveFile', src, dest),
  agentPreflightMove:       (src, dest) => ipcRenderer.invoke('agent:moveFile', src, dest, { validateOnly: true }),
  agentInspectVerification: (options) => ipcRenderer.invoke('agent:inspectVerification', options),
  agentVerifyWorkspace:     (options) => ipcRenderer.invoke('agent:verifyWorkspace', options),
  agentCancelVerification:  (reqId) => ipcRenderer.invoke('agent:cancelVerification', reqId),
  agentRunCommand:          (cmd, cwd)  => ipcRenderer.invoke('agent:runCommand', cmd, cwd),
  agentRunCommandLive:      (cmd, cwd, reqId) => ipcRenderer.invoke('agent:runCommandLive', cmd, cwd, reqId),
  onCmdOutput: (fn) => {
    const w = (_, d) => fn(d)
    ipcRenderer.on('agent:cmdOutput', w)
    return () => ipcRenderer.removeListener('agent:cmdOutput', w)
  },
  onServerPort: (fn) => {
    const w = (_, d) => fn(d)
    ipcRenderer.on('agent:serverPort', w)
    return () => ipcRenderer.removeListener('agent:serverPort', w)
  },
  killServer: (reqId) => ipcRenderer.invoke('agent:killServer', reqId),
  agentGetProjectStructure: (p, depth)  => ipcRenderer.invoke('agent:getProjectStructure', p, depth),
  agentApplyDiff:           (p, diff)   => ipcRenderer.invoke('agent:applyDiff', p, diff),
  agentSearchReplace:       (p, s, r)   => ipcRenderer.invoke('agent:searchReplace', p, s, r),
  agentReadDirRecursive:    (p)         => ipcRenderer.invoke('agent:readDirRecursive', p),
  
  // DeepSeek streaming
  aiStreamDeepSeek: (msgs, model, apiKey, reqId, tools) =>
    ipcRenderer.invoke('ai:streamDeepSeek', { messages: msgs, model, apiKey, reqId, tools }),
  
  // Groq streaming
  aiStreamGroq: (msgs, model, apiKey, reqId, tools) =>
    ipcRenderer.invoke('ai:streamGroq', { messages: msgs, model, apiKey, reqId, tools }),

  // Extension Store API (Marketplace)
  marketplaceSearch: (query) => ipcRenderer.invoke('marketplace:search', query),
  marketplaceDetails: (publisher, name) => ipcRenderer.invoke('marketplace:details', { publisher, name }),
  marketplaceInstall: (publisher, name, version) => ipcRenderer.invoke('marketplace:install', { publisher, name, version }),
  marketplaceUninstall: (publisher, name) => ipcRenderer.invoke('marketplace:uninstall', { publisher, name }),
  marketplaceInstalled: () => ipcRenderer.invoke('marketplace:installed'),
  // History
  historySave: (filePath, history) => ipcRenderer.invoke('history:save', { filePath, history }),
  historyGet: (filePath)           => ipcRenderer.invoke('history:get', filePath),
  // Shell
  openExternal: (url)              => ipcRenderer.invoke('shell:openExternal', url),
  // Live Server
  liveServerStart: (root, port)    => ipcRenderer.invoke('live-server:start', { rootPath: root, port }),
  liveServerStop: ()               => ipcRenderer.invoke('live-server:stop'),

  // Preview reload events
  onPreviewReload: (fn) => {
    const w = () => fn()
    ipcRenderer.on('preview:reload', w)
    return () => ipcRenderer.removeListener('preview:reload', w)
  },

  // Preview window
  previewWindowOpen: (url) => ipcRenderer.invoke('preview-window:open', { url }),
  previewWindowReload: () => ipcRenderer.invoke('preview-window:reload'),
  previewWindowClose: () => ipcRenderer.invoke('preview-window:close'),

  // Project root notification
  sendProjectRoot: (rootPath) => ipcRenderer.send('project:root-changed', rootPath),

  // Extensions Activation
  getExtensionContributions: () => ipcRenderer.invoke('extensions:getContributions'),
  readExtensionFile: (p) => ipcRenderer.invoke('extensions:readExtensionFile', p),
  formatCode: (code, lang) => ipcRenderer.invoke('extensions:format', { code, languageId: lang }),
})
