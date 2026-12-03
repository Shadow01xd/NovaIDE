const fs = require('node:fs')
const path = require('node:path')
const { createWorkspaceTools } = require('./tools/workspace-tools.cjs')
const { createAgentHistoryStore } = require('./services/agent-history-store.cjs')
const { createWorkspaceVerifier } = require('./services/workspace-verifier.cjs')

function registerAgentWorkspaceIpc({ ipcMain, app, workspaceGuard, getMainWindow, onWorkspaceChanged }) {
  const tools = createWorkspaceTools({ guard: workspaceGuard })
  const verifier = createWorkspaceVerifier({ guard: workspaceGuard })
  const runningChecks = new Map()
  function cancelChecksForWorkspaceChange(nextRoot) {
    for (const check of runningChecks.values()) if (check.workspace !== nextRoot) check.controller.abort()
  }
  const store = createAgentHistoryStore({
    directory: path.join(app.getPath('userData'), 'agent-history'),
    getWorkspaceRoot: () => workspaceGuard.getWorkspaceRoot(),
  })
  function mainFrame(event) {
    const window = getMainWindow()
    if (!window || window.isDestroyed()) throw new Error('La ventana del proyecto ya está cerrada.')
    const contents = window.webContents
    if (event.sender !== contents || (event.senderFrame && event.senderFrame !== contents.mainFrame)) {
      throw new Error('Las herramientas del agente solo están disponibles en el proyecto principal.')
    }
  }
  ipcMain.handle('agent:setWorkspace', (event, folder) => {
    mainFrame(event)
    if (folder === null) {
      cancelChecksForWorkspaceChange(null)
      workspaceGuard.setWorkspaceRoot(null)
      onWorkspaceChanged?.(null)
      return { success: true, root: null }
    }
    if (typeof folder !== 'string' || !folder.trim() || !path.isAbsolute(folder)) {
      throw new Error('Selecciona una carpeta de proyecto válida antes de usar el agente.')
    }
    const root = fs.realpathSync.native(folder)
    if (!fs.statSync(root).isDirectory()) throw new Error('El proyecto debe ser una carpeta.')
    cancelChecksForWorkspaceChange(root)
    workspaceGuard.setWorkspaceRoot(root)
    onWorkspaceChanged?.(root)
    return { success: true, root }
  })
  ipcMain.handle('agent:inspectVerification', (event, options = {}) => {
    mainFrame(event)
    return verifier.inspect({ changedPaths: options.changedPaths || [] })
  })
  ipcMain.handle('agent:verifyWorkspace', async (event, options = {}) => {
    mainFrame(event)
    const reqId = options.reqId
    if (typeof reqId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(reqId) || runningChecks.has(reqId)) throw new Error('Identificador de verificación inválido o ya activo.')
    const controller = new AbortController()
    const owner = event.sender
    const abort = () => controller.abort()
    runningChecks.set(reqId, { owner, controller, workspace: workspaceGuard.getWorkspaceRoot() })
    owner.once?.('destroyed', abort)
    try {
      return await verifier.run({ changedPaths: options.changedPaths || [], checkIds: options.checkIds, signal: controller.signal })
    } finally {
      owner.removeListener?.('destroyed', abort)
      runningChecks.delete(reqId)
    }
  })
  ipcMain.handle('agent:cancelVerification', (event, reqId) => {
    mainFrame(event)
    const check = runningChecks.get(reqId)
    if (!check || check.owner !== event.sender) return { success: false }
    check.controller.abort()
    return { success: true }
  })
  const operations = {
    readFile: 'readFile', writeFile: 'writeFile', createFile: 'createFile',
    deleteFile: 'deleteFile', deleteDirectory: 'deleteDirectory', listFiles: 'listFiles',
    searchInFiles: 'searchInFiles', createDir: 'createDir', readDirRecursive: 'readDirRecursive',
    moveFile: 'moveFile', getProjectStructure: 'getProjectStructure',
    applyDiff: 'applyDiff', searchReplace: 'searchReplace',
  }
  for (const [channel, method] of Object.entries(operations)) {
    ipcMain.handle(`agent:${channel}`, (event, ...args) => {
      mainFrame(event)
      return tools[method](...args)
    })
  }
  const history = {
    load: 'load', saveConversation: 'saveConversation', deleteConversation: 'deleteConversation',
    checkpointCreate: 'createCheckpoint', checkpointAddPaths: 'addCheckpointPaths',
    checkpointFinalize: 'finalizeCheckpoint', checkpointMeta: 'setCheckpointMeta',
    checkpointStats: 'setEntryStats', checkpointRestore: 'restoreCheckpoints',
    checkpointRemove: 'removeCheckpoints', checkpointClear: 'clearCheckpoints',
  }
  for (const [channel, method] of Object.entries(history)) {
    ipcMain.handle(`agent-history:${channel}`, (event, ...args) => {
      mainFrame(event)
      return store[method](...args)
    })
  }
  return { tools, store, verifier }
}

module.exports = { registerAgentWorkspaceIpc }
