// src/main/main.js
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, net, screen } = require('electron')
const path = require('path')
const fs   = require('fs')
const os   = require('os')
const { applyUnifiedDiff } = require('./tools/apply-diff')
const { getCommandRejection } = require('./security/command-whitelist')
const workspaceGuard = require('./security/workspace-guard')
const { createInlineCompletionService } = require('./ai/inline-completion')
const { createWindowChrome } = require('./window-chrome.cjs')
const { registerAgentWorkspaceIpc } = require('./agent-workspace-ipc.cjs')

// Rejects an agent operation whose paths fall outside the open project.
function guard(paths, opts) {
  const error = workspaceGuard.checkPaths(paths, opts)
  return error ? { success: false, error } : null
}
const { LspManager } = require('./lsp/lsp-manager')

const VITE_DEV_URL = 'http://localhost:5173'
if (process.platform === 'win32') app.setAppUserModelId('com.nvcode.app')
async function isViteRunning() {
  try {
    const http = require('http')
    return await new Promise(r => {
      const req = http.get(VITE_DEV_URL, () => r(true))
      req.on('error', () => r(false))
      req.setTimeout(1000, () => { req.destroy(); r(false) })
    })
  } catch { return false }
}

let mainWin
let previewWin = null
let previewWatcher = null
let previewWatcherRoot = null
let previewWatcherWindow = null
let previewReloadTimer = null
const windowChrome = createWindowChrome({ app, BrowserWindow, ipcMain, Menu, getMainWindow: () => mainWin })

const lspManager = new LspManager()

function createWindowSender(window) {
  // BrowserWindow.webContents is a native getter that throws after destruction.
  // Keep the originating window, so late callbacks cannot target its replacement.
  return (channel, ...args) => {
    if (!window || window.isDestroyed()) return false
    const contents = window.webContents
    if (!contents || contents.isDestroyed()) return false
    contents.send(channel, ...args)
    return true
  }
}

async function createWindow() {
  mainWin = new BrowserWindow({
    width: 1600, height: 950, minWidth: 1000, minHeight: 600,
    backgroundColor: '#000000',
    icon: path.join(__dirname, app.isPackaged ? '../../dist/renderer/branding/nvcode-mark.png' : '../../public/branding/nvcode-mark.png'),
    frame: false,
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Chromium presents foreground frames at the monitor's native vsync cadence.
      // Keep normal background throttling instead of drawing a hidden IDE continuously.
      backgroundThrottling: true,
    },
  })

  const createdWindow = mainWin
  const sendToRenderer = createWindowSender(createdWindow)
  let previousDisplayTiming = ''
  const publishDisplayTiming = () => {
    const timing = getDisplayTiming(createdWindow)
    if (!timing) return
    const key = JSON.stringify(timing)
    if (key === previousDisplayTiming) return
    if (sendToRenderer('display:timing', timing)) previousDisplayTiming = key
  }
  createdWindow.on('move', publishDisplayTiming)
  createdWindow.webContents.on('did-finish-load', () => { previousDisplayTiming = ''; publishDisplayTiming() })
  screen.on('display-metrics-changed', publishDisplayTiming)
  createdWindow.once('closed', () => screen.removeListener('display-metrics-changed', publishDisplayTiming))

  windowChrome.attachWindow(createdWindow)

  const devServerRunning = !app.isPackaged && await isViteRunning()
  if (createdWindow.isDestroyed()) return
  const contents = createdWindow.webContents
  if (contents.isDestroyed()) return
  if (devServerRunning) {
    createdWindow.loadURL(VITE_DEV_URL)
    if (process.env.NVCODE_DEVTOOLS === '1') contents.openDevTools({ mode: 'detach' })
  } else {
    createdWindow.loadFile(path.join(__dirname, '../../dist/renderer/index.html'))
  }
}

function getDisplayTiming(window) {
  if (!window || window.isDestroyed()) return null
  const display = screen.getDisplayMatching(window.getBounds())
  return { displayId: display.id, refreshRate: display.displayFrequency || null, scaleFactor: display.scaleFactor }
}

ipcMain.handle('display:getTiming', (event) => getDisplayTiming(BrowserWindow.fromWebContents(event.sender)))

app.whenReady().then(() => {
  const { protocol } = require('electron')
  
  // Register custom protocol to serve local resources safely from extensions
  protocol.handle('ext-resource', async (request) => {
    try {
      const { readFile } = require('fs').promises
      let decodedPath = decodeURIComponent(request.url.replace('ext-resource://', ''))
      
      // Handle Windows drive letters correctly (e.g., ext-resource://C:/ becomes C:/)
      // Sometimes the colon is lost if C: is treated as host
      if (process.platform === 'win32') {
        if (decodedPath.startsWith('/')) decodedPath = decodedPath.substring(1);
        if (/^[a-zA-Z]\//.test(decodedPath)) {
          decodedPath = decodedPath[0] + ':' + decodedPath.substring(1);
        }
      }

      const normalizedPath = path.resolve(decodedPath)
      
      console.log(`[Protocol] Loading: ${normalizedPath}`)
      
      if (!fs.existsSync(normalizedPath)) {
        console.warn(`[Protocol] File not found: ${normalizedPath}`)
        return new Response('Not found', { status: 404 })
      }

      const data = await readFile(normalizedPath)
      const ext = path.extname(normalizedPath).toLowerCase()
      const mimeTypes = {
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.woff': 'font/woff',
        '.woff2': 'font/woff2',
        '.ttf': 'font/ttf',
        '.otf': 'font/otf',
        '.json': 'application/json',
        '.css': 'text/css',
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.wasm': 'application/wasm'
      }
      
      return new Response(data, {
        headers: { 
          'Content-Type': mimeTypes[ext] || 'application/octet-stream',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache'
        }
      })
    } catch (e) {
      console.error('[Protocol] Error:', e)
      return new Response('Internal error', { status: 500 })
    }
  })

  createWindow()
  registerMarketplaceHandlers()
  registerExtensionHandlers()
  registerLiveServerHandlers()
  registerPreviewWindowHandlers()
  registerLspHandlers()
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })

// ── File System ──────────────────────────────────────────────────────────────
ipcMain.handle('dialog:openFolder', async () => {
  const r = await dialog.showOpenDialog({ properties: ['openDirectory'] })
  if (r.canceled) return null
  const folder = r.filePaths[0]
  return folder
})

ipcMain.handle('dialog:saveAs', async (_, defaultPath) => {
  const r = await dialog.showSaveDialog({ defaultPath })
  return r.canceled ? null : r.filePath
})

// Confirmación nativa via Electron (no bloquea el foco del renderer como window.confirm)
ipcMain.handle('dialog:confirm', async (_, message, detail) => {
  const r = await dialog.showMessageBox(mainWin, {
    type: 'warning',
    buttons: ['Cancelar', 'Eliminar'],
    defaultId: 0, cancelId: 0,
    title: 'Confirmar eliminación',
    message, detail: detail || '',
  })
  return r.response === 1 // true = Eliminar
})

function walkDir(dir, depth = 0) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    return entries
      .filter(e => !e.name.startsWith('.') || ['gitignore','.env'].includes(e.name))
      .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name))
      .map(e => {
        const full = path.join(dir, e.name)
        return {
          name: e.name, path: full, isDirectory: e.isDirectory(),
          children: e.isDirectory() ? [] : undefined,
        }
      })
  } catch { return [] }
}

ipcMain.handle('fs:readDir',    async (_, p) => walkDir(p))
ipcMain.handle('fs:readDirSub', async (_, p) => walkDir(p))
ipcMain.handle('fs:readFile',    async (_, p, { startLine, endLine } = {}) => {
  let content = fs.readFileSync(p, 'utf-8')
  if (typeof startLine === 'number' || typeof endLine === 'number') {
    const lines = content.split('\n')
    const start = Math.max(0, (startLine || 1) - 1)
    const end = endLine || lines.length
    content = lines.slice(start, end).join('\n')
  }
  return content
})
ipcMain.handle('fs:exists',     async (_, p) => fs.existsSync(p))

// ── AI Inline Completion (Universal) ──────────────────────────────────────────
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json')

const inlineCompletion = createInlineCompletionService({
  readSettings: () => {
    try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8')) } catch { return {} }
  },
})
ipcMain.handle('ai:inlineComplete', (event, payload) => inlineCompletion.complete(event.sender, payload))
ipcMain.on('ai:inlineCancel', (event, requestId) => inlineCompletion.cancel(event.sender, requestId))
ipcMain.handle('fs:saveFile',   async (_, p, c) => { fs.writeFileSync(p, c, 'utf-8'); return true })
ipcMain.handle('fs:copyFile',   async (_, s, d) => { fs.copyFileSync(s, d); return true })
ipcMain.handle('fs:stat',       async (_, p) => { const st = fs.statSync(p); return { isDirectory: st.isDirectory() } })
ipcMain.handle('fs:deleteFile', async (_, p) => {
  const stat = fs.statSync(p)
  if (stat.isDirectory()) fs.rmdirSync(p, { recursive: true })
  else fs.unlinkSync(p)
  return true
})
ipcMain.handle('fs:rename',     async (_, o, n) => { fs.renameSync(o, n); return true })
ipcMain.handle('fs:createFile', async (_, p) => { fs.writeFileSync(p, '', 'utf-8'); return true })
ipcMain.handle('fs:createDir',  async (_, p) => { fs.mkdirSync(p, { recursive: true }); return true })
// Only web links are opened; local paths are revealed in the file explorer
// instead of opened, so a .exe/.bat path can never be launched from here.
ipcMain.handle('shell:open', async (_, p) => {
  if (typeof p !== 'string' || !p) return 'Ruta vacía'
  if (/^https?:\/\//i.test(p)) {
    await shell.openExternal(p)
    return ''
  }
  if (fs.existsSync(p)) {
    shell.showItemInFolder(p)
    return ''
  }
  return 'Ruta no encontrada'
})

// ── LSP (Language Server Protocol) ───────────────────────────────────────────
function registerLspHandlers() {
  ipcMain.handle('lsp:start', async (_, { languageId } = {}) => {
    return await lspManager.start(languageId)
  })

  ipcMain.handle('lsp:didOpen', async (_, payload = {}) => {
    return await lspManager.didOpen(payload)
  })

  ipcMain.handle('lsp:didChange', async (_, payload = {}) => {
    return await lspManager.didChange(payload)
  })

  ipcMain.handle('lsp:didClose', async (_, payload = {}) => {
    return await lspManager.didClose(payload)
  })

  ipcMain.handle('lsp:completion', async (_, payload = {}) => {
    return await lspManager.completion(payload)
  })

  ipcMain.handle('lsp:hover', async (_, payload = {}) => {
    return await lspManager.hover(payload)
  })

  ipcMain.handle('lsp:definition', async (_, payload = {}) => {
    return await lspManager.definition(payload)
  })
}

// ── AI: streaming via Ollama ──────────────────────────────────────────────────
ipcMain.handle('ai:models', async () => {
  try {
    const res  = await fetch('http://127.0.0.1:11434/api/tags')
    const data = await res.json()
    return (data.models || []).map(m => m.name)
  } catch { return [] }
})

// Non-streaming (for quick queries)
ipcMain.handle('ai:chat', async (_, { messages, model = 'deepseek-coder' }) => {
  const res = await fetch('http://127.0.0.1:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: false }),
  })
  if (!res.ok) throw new Error(`Ollama ${res.status}`)
  return (await res.json()).message.content
})

// Streaming — emite 'ai:token' para cada chunk
ipcMain.handle('ai:stream', async (_, { messages, model = 'deepseek-coder', reqId }) => {
  const sendToRenderer = createWindowSender(mainWin)
  try {
    const res = await fetch('http://127.0.0.1:11434/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: true }),
    })
    if (!res.ok) throw new Error(`Ollama ${res.status}`)

    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let full = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = dec.decode(value).split('\n').filter(Boolean)
      for (const line of lines) {
        try {
          const obj = JSON.parse(line)
          const token = obj.message?.content || ''
          full += token
          sendToRenderer('ai:token', { reqId, token, done: obj.done })
        } catch {}
      }
    }
    return full
  } catch (err) {
    sendToRenderer('ai:token', { token: '', done: true, error: err.message, reqId })
    throw err
  }
})

// ── Settings persistence ──────────────────────────────────────────────────────
ipcMain.handle('settings:get', () => {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8')) } catch { return {} }
})
ipcMain.handle('settings:set', (_, data) => {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2)); return true
})

// ── Terminal (node-pty) ───────────────────────────────────────────────────────
const ptys = {}
ipcMain.handle('terminal:create', async (_, { id, cwd }) => {
  const sendToRenderer = createWindowSender(mainWin)
  if (ptys[id]) { try { ptys[id].kill() } catch {} }
  try {
    const pty = require('node-pty')
    const sh  = os.platform() === 'win32' ? 'powershell.exe' : (process.env.SHELL || 'bash')
    ptys[id]  = pty.spawn(sh, [], {
      name: 'xterm-256color', cols: 120, rows: 30,
      cwd: cwd || os.homedir(), env: process.env,
    })
    ptys[id].onData(data => sendToRenderer('terminal:data', { id, data }))
    ptys[id].onExit(()   => sendToRenderer('terminal:exit', { id }))
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})
ipcMain.on('terminal:write',  (_, { id, data })      => ptys[id]?.write(data))
ipcMain.on('terminal:resize', (_, { id, cols, rows }) => ptys[id]?.resize(cols, rows))
ipcMain.handle('terminal:kill', (_, id) => { try { ptys[id]?.kill(); delete ptys[id] } catch {} })

// ── AI Agent Tools ───────────────────────────────────────────────────────────

// Path utilities for renderer
ipcMain.handle('path:join', (_, ...args) => path.join(...args))
ipcMain.handle('path:isAbsolute', (_, p) => path.isAbsolute(p))
ipcMain.handle('path:dirname', (_, p) => path.dirname(p))
ipcMain.handle('path:basename', (_, p) => path.basename(p))

registerAgentWorkspaceIpc({
  ipcMain, app, workspaceGuard, getMainWindow: () => mainWin,
  onWorkspaceChanged: root => {
    lspManager.setWorkspaceRoot(root)
    if (root) startPreviewWatcher(root)
    else stopPreviewWatcher()
  },
})

ipcMain.handle('agent:runCommand', async (_, command, cwd) => {
  const rejection = getCommandRejection(command)
  if (rejection) {
    return { success: false, error: rejection, exitCode: 1 };
  }
  const rootDir = cwd ? workspaceGuard.resolvePath(cwd) : workspaceGuard.getWorkspaceRoot()
  const blocked = guard([rootDir])
  if (blocked) return { ...blocked, exitCode: 1 }

  return new Promise((resolve) => {
    const { exec } = require('child_process')
    exec(command, { cwd: rootDir, timeout: 60000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        success: !err,
        stdout: (stdout || '').trim(),
        stderr: (stderr || '').trim(),
        exitCode: err ? (err.code || 1) : 0
      })
    })
  })
})

// Versión con output en tiempo real usando spawn
// A ready server remains owned and stoppable until its process actually closes.
const _runningServers = new Map()

ipcMain.handle('agent:runCommandLive', (event, command, cwd, reqId) => {
  const rejection = getCommandRejection(command)
  const failure = error => ({ success: false, stdout: '', stderr: error, error, exitCode: 1, isServer: false })
  if (rejection) return failure(rejection)
  if (typeof reqId !== 'string' || !reqId.trim() || reqId.length > 200) return failure('Identificador de comando inválido.')
  if (_runningServers.has(reqId)) return failure('Ya existe un servidor activo con este identificador.')
  const sender = event.sender
  if (!sender || sender.isDestroyed()) return failure('La ventana que inició el comando ya está cerrada.')
  let rootDir
  try {
    rootDir = workspaceGuard.resolvePath(cwd || workspaceGuard.getWorkspaceRoot())
    const blocked = workspaceGuard.checkPaths([rootDir])
    if (blocked) return failure(blocked)
    if (!fs.statSync(rootDir).isDirectory()) return failure('El directorio de trabajo no es una carpeta.')
  } catch (error) { return failure(error.message) }

  const isServer = /^(npm(\s+run)?\s+(dev|start|serve|preview)|yarn\s+(dev|start|serve|preview)|pnpm(\s+run)?\s+(dev|start|serve|preview)|npx\s+(vite|serve|http-server|live-server)|vite(\s|$)|python3?\s+-m\s+http\.server|node\s+.*(server|app)\.(js|ts|mjs)|deno\s+run)/i.test(command.trim())

  return new Promise((resolve) => {
    const { spawn } = require('child_process')
    let proc
    try { proc = spawn(command, [], { cwd: rootDir, shell: true, windowsHide: true, detached: process.platform !== 'win32' }) }
    catch (error) { resolve(failure(error.message)); return }
    let stdout = '', stderr = '', settled = false, detectedPort = null, retainedBytes = 0
    let outputTruncated = false, portText = '', probe = null, retryTimer = null, deadline = null, probeAttempt = 0
    let stopPromise = null
    const record = { proc, owner: sender, closed: false, stopping: false, stopError: null, stop: null }
    if (isServer) _runningServers.set(reqId, record)
    const send = (channel, payload) => { if (!sender.isDestroyed()) sender.send(channel, payload) }
    const clearWaiting = () => {
      clearTimeout(deadline)
      clearTimeout(retryTimer)
      deadline = retryTimer = null
      probe?.destroy()
      probe = null
    }
    const settle = ({ success, exitCode = null, error, signal } = {}) => {
      if (settled) return
      settled = true
      clearWaiting()
      resolve({ success: Boolean(success), stdout: stdout.trim(), stderr: stderr.trim(), exitCode,
        isServer, port: detectedPort, outputTruncated, ...(error ? { error } : {}), ...(signal ? { signal } : {}) })
    }
    const removeOwnership = () => {
      if (_runningServers.get(reqId) === record) _runningServers.delete(reqId)
      sender.removeListener('destroyed', onOwnerDestroyed)
      clearWaiting()
    }
    record.stop = (reason = 'El comando fue detenido por el usuario.') => {
      if (stopPromise) return stopPromise
      if (record.closed) return Promise.resolve(true)
      record.stopping = true
      record.stopError = reason
      clearWaiting()
      stopPromise = new Promise(done => {
        if (!Number.isInteger(proc.pid) || proc.pid <= 0) { done(false); return }
        if (process.platform === 'win32') {
          // Kill only this captured shell PID and its descendants. No shell
          // interpolation or filesystem operation is involved.
          let killer, timer
          const finish = success => { clearTimeout(timer); done(success || record.closed) }
          try {
            killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true })
            killer.once('error', () => finish(false))
            killer.once('close', code => finish(code === 0))
            timer = setTimeout(() => { killer.kill(); finish(false) }, 5000)
          } catch { finish(false) }
        } else {
          try { process.kill(-proc.pid, 'SIGTERM') }
          catch (error) { done(error.code === 'ESRCH' || record.closed); return }
          if (record.closed) { done(true); return }
          const onClose = () => { clearTimeout(timer); done(true) }
          const timer = setTimeout(() => {
            proc.removeListener('close', onClose)
            try { process.kill(-proc.pid, 'SIGKILL'); done(true) }
            catch (error) { done(error.code === 'ESRCH' || record.closed) }
          }, 1000)
          proc.once('close', onClose)
        }
      })
      return stopPromise
    }
    function onOwnerDestroyed() {
      void record.stop('La ventana se cerró; el comando fue detenido.').then(stopped => {
        settle({ success: false, error: stopped ? 'La ventana se cerró; el comando fue detenido.' : 'La ventana se cerró y no se pudo detener el comando.' })
      })
    }
    sender.once('destroyed', onOwnerDestroyed)

    const probePort = () => {
      if (settled || record.closed || record.stopping || probe || !detectedPort) return
      try {
        const port = detectedPort
        // Local development servers can bind exclusively to IPv4 or IPv6.
        const socket = require('net').createConnection({ port, host: probeAttempt++ % 2 ? '::1' : '127.0.0.1' })
        probe = socket
        let completed = false
        const finish = connected => {
          if (completed) return
          completed = true
          if (probe === socket) probe = null
          socket.destroy()
          if (settled || record.closed || record.stopping) return
          if (connected) {
            if (port !== detectedPort) { probePort(); return }
            send('agent:serverPort', { reqId, port })
            settle({ success: true })
          } else retryTimer = setTimeout(probePort, 150)
        }
        socket.once('connect', () => finish(true))
        socket.once('error', () => finish(false))
        socket.setTimeout(400, () => finish(false))
      } catch { retryTimer = setTimeout(probePort, 150) }
    }
    const consume = (stream, chunk) => {
      if (record.closed) return
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      const remaining = Math.max(0, 2 * 1024 * 1024 - retainedBytes)
      const retained = bytes.subarray(0, remaining).toString('utf8')
      if (retained) {
        if (stream === 'stdout') stdout += retained
        else stderr += retained
        retainedBytes += Math.min(remaining, bytes.length)
        send('agent:cmdOutput', { reqId, data: retained })
      }
      if (bytes.length > remaining) outputTruncated = true
      if (!isServer || settled || record.stopping) return
      // Keep enough uncolored text to recognize readiness across split chunks.
      portText = (portText + bytes.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '')).slice(-8192)
      const candidates = [...portText.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})\b/gi),
        ...portText.matchAll(/(?:listening|running|port)\b[^\r\n]{0,80}?(?:\bport\s*[:=]?\s*|:|\bon\s+)(\d{2,5})\b/gi)]
      const match = candidates.sort((first, second) => second.index - first.index)
        .find(candidate => Number(candidate[1]) > 0 && Number(candidate[1]) <= 65535)
      if (match) {
        detectedPort = Number(match[1])
        probePort()
      }
    }
    proc.stdout?.on('data', chunk => consume('stdout', chunk))
    proc.stderr?.on('data', chunk => consume('stderr', chunk))
    proc.once('close', (code, signal) => {
      record.closed = true
      removeOwnership()
      const error = record.stopping ? record.stopError : isServer ? 'El servidor terminó antes de publicar un puerto disponible.'
        : code !== 0 ? `El comando terminó con código ${code ?? 'desconocido'}${signal ? ` (${signal})` : ''}.` : null
      settle({ success: !record.stopping && !isServer && code === 0, exitCode: code, error, signal })
    })
    proc.once('error', error => {
      const bytes = Buffer.from((stderr ? '\n' : '') + error.message)
      const remaining = Math.max(0, 2 * 1024 * 1024 - retainedBytes)
      stderr += bytes.subarray(0, remaining).toString('utf8')
      retainedBytes += Math.min(remaining, bytes.length)
      if (bytes.length > remaining) outputTruncated = true
      removeOwnership()
      settle({ success: false, exitCode: 1, error: error.message })
    })
    deadline = setTimeout(() => {
      const error = isServer ? 'El servidor no publicó un puerto disponible en 25 segundos.' : 'El comando superó el límite de 60 segundos.'
      void record.stop(error).then(stopped => settle({ success: false, error: error + (stopped ? ' El proceso fue detenido.' : ' No se pudo confirmar la detención del proceso.') }))
    }, isServer ? 25000 : 60000)
  })
})

ipcMain.handle('agent:killServer', async (event, reqId) => {
  const record = _runningServers.get(reqId)
  if (!record || record.owner !== event.sender) return { success: false, error: 'No hay un servidor propio activo con este identificador.' }
  const success = await record.stop()
  if (success && _runningServers.get(reqId) === record) _runningServers.delete(reqId)
  return { success, ...(success ? {} : { error: 'No se pudo detener el árbol de procesos del servidor.' }) }
})

// ── Helper: streaming SSE desde main process ─────────────────────────────────
function withProviderTools(body, tools) {
  if (tools == null || (Array.isArray(tools) && tools.length === 0)) return body
  if (!Array.isArray(tools) || tools.length > 128 || tools.some(tool =>
    tool?.type !== 'function' || !/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(tool.function?.name || '')
    || !tool.function?.parameters || typeof tool.function.parameters !== 'object' || Array.isArray(tool.function.parameters))) {
    throw new Error('Las definiciones de herramientas del proveedor no son válidas.')
  }
  return { ...body, tools, tool_choice: 'auto' }
}

async function streamSSE(url, body, headers, reqId, sendToRenderer) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  })
  if (!res.ok) {
    const txt = await res.text()
    throw new Error(`HTTP ${res.status}: ${txt.slice(0, 300)}`)
  }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buffer = '', content = '', reasoningContent = '', usage = null
  let finishReason = null, streamDone = false
  const calls = new Map(), callIds = new Map()
  const declaredNames = new Set((body.tools || []).map(tool => tool.function.name))
  const consumeLine = line => {
    const trimmed = line.trim()
    if (streamDone || !trimmed.startsWith('data:')) return
    const data = trimmed.slice(5).trim()
    if (!data) return
    if (data === '[DONE]') { streamDone = true; return }
    let parsed
    try { parsed = JSON.parse(data) }
    catch { throw new Error('El proveedor envió un fragmento de respuesta JSON incompleto o inválido.') }
    if (parsed.error) throw new Error(parsed.error.message || String(parsed.error))
    if (parsed.usage && typeof parsed.usage === 'object') usage = parsed.usage
    const choice = parsed.choices?.[0]
    if (!choice) return // Usage-only chunks carry no assistant delta.
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta || {}
    if (delta.content != null && typeof delta.content !== 'string') throw new Error('El proveedor envió contenido de respuesta inválido.')
    if (delta.reasoning_content != null && typeof delta.reasoning_content !== 'string') throw new Error('El proveedor envió razonamiento de respuesta inválido.')
    if (delta.reasoning_content) reasoningContent += delta.reasoning_content
    if (delta.content) {
      content += delta.content
      sendToRenderer('ai:token', { token: delta.content, done: false, reqId })
    }
    if (delta.tool_calls == null) return
    if (!Array.isArray(delta.tool_calls)) throw new Error('El proveedor envió llamadas de herramienta inválidas.')
    for (const part of delta.tool_calls) {
      if (!part || (part.type && part.type !== 'function')) throw new Error('Tipo de llamada de herramienta no compatible.')
      if (part.index != null && (!Number.isInteger(part.index) || part.index < 0)) throw new Error('Índice de llamada de herramienta inválido.')
      if (part.id != null && (typeof part.id !== 'string' || !part.id)) throw new Error('Identificador de herramienta inválido.')
      let call = part.index != null ? calls.get(part.index) : part.id ? callIds.get(part.id) : calls.size === 1 ? [...calls.values()][0] : null
      if (!call) {
        if (part.index == null && !part.id && calls.size) throw new Error('No se pudo identificar el fragmento de herramienta.')
        const index = part.index ?? (calls.size ? Math.max(...calls.keys()) + 1 : 0)
        call = { index, id: null, name: '', arguments: '' }
        calls.set(index, call)
      }
      if (part.id) {
        if ((call.id && call.id !== part.id) || (callIds.has(part.id) && callIds.get(part.id) !== call)) throw new Error('La identidad de una herramienta cambió durante la respuesta.')
        call.id = part.id
        callIds.set(part.id, call)
      }
      const fn = part.function || {}
      if (fn.name != null && typeof fn.name !== 'string') throw new Error('Nombre de herramienta inválido.')
      if (fn.arguments != null && typeof fn.arguments !== 'string') throw new Error('Argumentos de herramienta inválidos.')
      call.name += fn.name || ''
      call.arguments += fn.arguments || ''
    }
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += dec.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) consumeLine(line)
    }
    buffer += dec.decode()
    if (buffer.trim()) consumeLine(buffer)
  } finally { reader.releaseLock?.() }

  // Validate the complete batch before publishing any executable tool JSON.
  // A truncated second call must never cause the first call to run prematurely.
  if (!finishReason || !['stop', 'tool_calls'].includes(finishReason)) {
    throw new Error(finishReason === 'length'
      ? 'El proveedor alcanzó el límite de salida antes de completar la respuesta. No se ejecutaron llamadas incompletas.'
      : finishReason === 'content_filter'
        ? 'El proveedor interrumpió la respuesta por su filtro de contenido. No se ejecutaron llamadas incompletas.'
        : 'El proveedor cerró la respuesta sin confirmar que estuviera completa. No se ejecutaron llamadas incompletas.')
  }
  if ((calls.size || finishReason === 'tool_calls') && finishReason !== 'tool_calls') {
    throw new Error('La respuesta terminó antes de completar las llamadas de herramienta; no se ejecutaron.')
  }
  if (finishReason === 'tool_calls' && !calls.size) throw new Error('La respuesta no incluyó la llamada de herramienta anunciada.')
  const completedCalls = [...calls.values()].sort((first, second) => first.index - second.index).map(call => {
    if (!call.id) throw new Error(`La llamada de ${call.name || '(sin nombre)'} no incluyó un identificador para devolver su resultado; no se ejecutó.`)
    if (!declaredNames.has(call.name)) throw new Error(`El proveedor solicitó una herramienta no declarada: ${call.name || '(sin nombre)'}.`)
    let params
    try { params = JSON.parse(call.arguments) }
    catch { throw new Error(`Los argumentos de ${call.name} están incompletos o no son JSON válido; no se ejecutó la herramienta.`) }
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error(`Los argumentos de ${call.name} deben ser un objeto JSON.`)
    return { tool: call.name, params, id: call.id, arguments: call.arguments }
  })
  // Preserve the provider's assistant envelope and IDs for the next request.
  // Serializing calls into chat text alone loses the required tool_call_id
  // pairing and prevents a real multi-step agent conversation.
  const nativeMessage = {
    role: 'assistant', content,
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...(completedCalls.length ? { tool_calls: completedCalls.map(call => ({
      id: call.id, type: 'function', function: { name: call.tool, arguments: call.arguments },
    })) } : {}),
  }
  const metadata = { finishReason, ...(usage ? { usage } : {}) }
  sendToRenderer('ai:token', { reqId, nativeMessage, metadata })
  for (const { tool, params } of completedCalls) sendToRenderer('ai:token', { token: '\n' + JSON.stringify({ tool, params }) + '\n', done: false, reqId })
  sendToRenderer('ai:token', { token: '', done: true, reqId })
  return { message: nativeMessage, ...metadata }
}

ipcMain.handle('ai:streamDeepSeek', async (_, { messages, model, apiKey, reqId, tools }) => {
  const sendToRenderer = createWindowSender(mainWin)
  try {
    const cleanKey = (apiKey || "").trim();
    if (cleanKey.length < 15 && !cleanKey.startsWith('sk-')) {
       throw new Error("La API Key de DeepSeek parece ser inválida o está incompleta. Asegúrate de copiar la clave real (sk-...) y no una versión enmascarada.");
    }
    // Forzamos modelo compatible si no está definido
    const targetModel = (model && model.includes('deepseek')) ? model : 'deepseek-chat';
    
    console.log(`[ai:streamDeepSeek] Streaming with model: ${targetModel}, key: ****${cleanKey.slice(-4)}`);

    await streamSSE(
      'https://api.deepseek.com/chat/completions',
      withProviderTools({ model: targetModel, messages, stream: true, temperature: 0.3, max_tokens: 8192 }, tools),
      { 'Authorization': `Bearer ${cleanKey}` },
      reqId, sendToRenderer
    )
  } catch (err) {
    console.error('[ai:streamDeepSeek] Error:', err.message);
    sendToRenderer('ai:token', { token: '', done: true, error: err.message, reqId })
  }
})

// ── Groq API streaming ───────────────────────────────────────────────────────
ipcMain.handle('ai:streamGroq', async (_, { messages, model, apiKey, reqId, tools }) => {
  const sendToRenderer = createWindowSender(mainWin)
  try {
    const cleanKey = (apiKey || "").trim();
    const targetModel = (model && (model.includes('llama') || model.includes('mixtral') || model.includes('gemma'))) ? model : 'llama-3.3-70b-versatile';

    console.log(`[ai:streamGroq] Streaming with model: ${targetModel}, key: ****${cleanKey.slice(-4)}`);

    await streamSSE(
      'https://api.groq.com/openai/v1/chat/completions',
      withProviderTools({ model: targetModel, messages, stream: true, temperature: 0.3, max_tokens: 8192 }, tools),
      { 'Authorization': `Bearer ${cleanKey}` },
      reqId, sendToRenderer
    )
  } catch (err) {
    console.error('[ai:streamGroq] Error:', err.message);
    sendToRenderer('ai:token', { token: '', done: true, error: err.message, reqId })
  }
})

// No lo inicializamos aquí, lo haremos en whenReady para evitar crashes tempranos
let marketplace;

function registerMarketplaceHandlers() {
  try {
    const MarketplaceService = require('./marketplace/marketplace-service.js')
    marketplace = new MarketplaceService()

    ipcMain.handle('marketplace:search', async (_, query) => {
      return await marketplace.searchExtensions(query)
    })

    ipcMain.handle('marketplace:details', async (_, { publisher, name }) => {
      return await marketplace.getExtensionDetails(publisher, name)
    })

    ipcMain.handle('marketplace:install', async (_, { publisher, name, version }) => {
      try {
        const meta = await marketplace.installExtension(publisher, name, version)
        return { success: true, meta }
      } catch (error) {
        console.error('Failed to install extension:', error)
        throw error
      }
    })

    ipcMain.handle('marketplace:uninstall', async (_, { publisher, name }) => {
      try {
        const result = await marketplace.uninstallExtension(publisher, name)
        return { success: true, result }
      } catch (error) {
        console.error('Failed to uninstall extension:', error)
        throw error
      }
    })

    ipcMain.handle('marketplace:installed', async () => {
      return await marketplace.getInstalledExtensions()
    })
    console.log('[Main] Marketplace IPC handlers registered successfully')
  } catch (err) {
    console.error('[Main] Failed to register Marketplace handlers:', err)
  }
}

let extensionManager;
function registerExtensionHandlers() {
  try {
    const ExtensionManager = require('./extensions/extension-manager.js')
    extensionManager = new ExtensionManager()

    ipcMain.handle('extensions:getContributions', async () => {
      return await extensionManager.getContributions()
    })

    ipcMain.handle('extensions:readExtensionFile', async (_, p) => {
      return await extensionManager.readExtensionFile(p)
    })

    ipcMain.handle('extensions:format', async (_, { code, languageId }) => {
      try {
        return await extensionManager.format(code, languageId)
      } catch (err) {
        console.error('Formatting error:', err)
        throw err
      }
    })
    console.log('[Main] Extension handlers registered successfully')
  } catch (err) {
    console.error('[Main] Failed to register Extension handlers:', err)
  }
}

// ipcMain.handle('marketplace:check-updates', async () => {
//   return await marketplace.checkUpdates()
// })

// ── History Persistence ────────────────────────────────────────────────────────
const HISTORY_DIR = path.join(app.getPath('userData'), 'history')
if (!fs.existsSync(HISTORY_DIR)) fs.mkdirSync(HISTORY_DIR, { recursive: true })

function getHistoryPath(filePath) {
  const crypto = require('crypto')
  const dataString = typeof filePath === 'string' ? filePath : JSON.stringify(filePath)
  const hash = crypto.createHash('md5').update(dataString).digest('hex')
  return path.join(HISTORY_DIR, `${hash}.json`)
}

ipcMain.handle('history:save', async (_, payloadOrFilePath, maybeHistory) => {
  try {
    const filePath = typeof payloadOrFilePath === 'string'
      ? payloadOrFilePath
      : payloadOrFilePath?.filePath
    const history = typeof payloadOrFilePath === 'string'
      ? maybeHistory
      : payloadOrFilePath?.history

    if (!filePath || typeof history === 'undefined') return false
    const p = getHistoryPath(filePath)
    const serialized = JSON.stringify(history ?? { stack: [], index: -1 }, null, 2)
    if (typeof serialized !== 'string') return false
    fs.writeFileSync(p, serialized, 'utf-8')
    return true
  } catch (e) {
    console.error('[History] Failed to save:', e)
    return false
  }
})

ipcMain.handle('history:get', async (_, filePath) => {
  try {
    const p = getHistoryPath(filePath)
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf-8'))
    }
    return null
  } catch (e) {
    console.error('[History] Failed to load:', e)
    return null
  }
})

ipcMain.handle('shell:openExternal', async (_, url) => {
  const { shell } = require('electron')
  // openExternal with file:// or custom schemes can launch local programs.
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url)
})

// ── Live Server ──────────────────────────────────────────────────────────────
function registerLiveServerHandlers() {
  try {
    const liveServer = require('./live-server.js')

    ipcMain.handle('live-server:start', async (_, { rootPath, port }) => {
      return await liveServer.start(rootPath, port)
    })

    ipcMain.handle('live-server:stop', async () => {
      return await liveServer.stop()
    })
    console.log('[Main] Live Server IPC handlers registered successfully')
  } catch (err) {
    console.error('[Main] Failed to register Live Server handlers:', err)
  }
}

// ── Preview Window Management ────────────────────────────────────────────────

function ensurePreviewWindow() {
  if (previewWin && !previewWin.isDestroyed()) return previewWin

  previewWin = new BrowserWindow({
    width: 1100,
    height: 800,
    minWidth: 500,
    minHeight: 400,
    backgroundColor: '#0d1117',
    title: 'Preview',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  previewWin.on('closed', () => {
    previewWin = null
  })

  return previewWin
}

function stopPreviewWatcher() {
  try {
    if (previewWatcher) previewWatcher.close()
  } catch {}
  previewWatcher = null
  previewWatcherRoot = null
  previewWatcherWindow = null
  if (previewReloadTimer) clearTimeout(previewReloadTimer)
  previewReloadTimer = null
}

function startPreviewWatcher(rootPath) {
  if (!rootPath) return
  const root = path.resolve(rootPath)

  if (previewWatcher && previewWatcherRoot === root && previewWatcherWindow === mainWin) return
  stopPreviewWatcher()

  previewWatcherRoot = root
  previewWatcherWindow = mainWin
  const sendToRenderer = createWindowSender(previewWatcherWindow)

  try {
    previewWatcher = fs.watch(root, { recursive: true }, (_eventType, filename) => {
      if (!filename) return

      const lower = String(filename).toLowerCase()
      if (lower.includes(`${path.sep}.git${path.sep}`) || lower.startsWith('.git' + path.sep) || lower === '.git') return
      if (lower.endsWith('.map')) return

      if (previewReloadTimer) clearTimeout(previewReloadTimer)
      previewReloadTimer = setTimeout(() => {
        try {
          if (previewWin && !previewWin.isDestroyed()) {
            previewWin.webContents.reloadIgnoringCache()
          } else sendToRenderer('preview:reload')
        } catch {}
      }, 150)
    })
  } catch (e) {
    console.error('[Main] Failed to start preview watcher:', e)
    stopPreviewWatcher()
  }
}

function registerPreviewWindowHandlers() {
  ipcMain.handle('preview-window:open', async (_, { url }) => {
    const win = ensurePreviewWindow()
    win.loadURL(url)
    if (!win.isVisible()) win.show()
    win.focus()
    return true
  })

  ipcMain.handle('preview-window:reload', async () => {
    if (!previewWin || previewWin.isDestroyed()) return false
    try {
      previewWin.webContents.reloadIgnoringCache()
      return true
    } catch { return false }
  })

  ipcMain.handle('preview-window:close', async () => {
    if (!previewWin || previewWin.isDestroyed()) return false
    previewWin.close()
    return true
  })

  // Integración con el watcher de archivos del proyecto
  ipcMain.on('project:root-changed', (_, rootPath) => {
    workspaceGuard.setWorkspaceRoot(rootPath)
    lspManager.setWorkspaceRoot(rootPath)
    if (rootPath) startPreviewWatcher(rootPath)
    else stopPreviewWatcher()
  })
}
