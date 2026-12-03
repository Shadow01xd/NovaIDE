// src/renderer/main.js
import { state }               from './state.js'
import { createEditor }        from './components/editor.js'
import { createTabs }          from './components/tabs.js'
import { createSidebar }       from './components/sidebar-new.js'
import { createAIAgent }       from './components/ai-agent.js'
import { createTerminalPanel } from './components/terminal.js'
import { createTerminalLayout } from './components/terminal-layout.js'
import { createWindowChrome } from './components/window-chrome.js'
import { createStatusBar }     from './components/statusbar.js'
import { createExtensionsPanel } from './components/ExtensionsPanel.js'
import { DragAndDropManager }  from './components/drag-drop.js'
import { themeManager }        from './components/ThemeManager.js'
import { iconThemeManager }   from './components/IconThemeManager.js'
import { SnippetManager }     from './components/SnippetManager.js'
import { createThemeSelectorPopup } from './components/ThemeSelectorPopup.js'
import { createPreviewUrlPopup } from './components/PreviewUrlPopup.js'
import { createHistoryTimeline } from './components/history-timeline.js'
import { historyManager } from './utils/history-manager.js'
import { initializeWorkbenchMotion } from './utils/workbench-motion.js'
import { setSurfaceVisible, isSurfaceVisible } from './utils/surface-motion.js'
import { icon } from './utils/icons.js'
import './styles/history-timeline.css'
import './styles/terminal-new.css'
import './styles/glass.css'
import './styles/motion.css'
import './styles/window-chrome.css'

// Cargar settings guardados
async function readStartupSettings() {
  let deadline
  try {
    return await Promise.race([
      window.api.getSettings(),
      new Promise(resolve => { deadline = setTimeout(() => resolve(null), 4000) }),
    ])
  } catch (error) {
    console.warn('[Startup] Using default settings:', error)
    return null
  } finally { clearTimeout(deadline) }
}
const savedSettings = await readStartupSettings()
if (savedSettings?.settings) Object.assign(state.settings, savedSettings.settings)
if (savedSettings?.aiModel)  state.aiModel = savedSettings.aiModel
if (savedSettings?.sidebarWidth) state.sidebarWidth = savedSettings.sidebarWidth
if (savedSettings?.aiPanelWidth) state.aiPanelWidth = savedSettings.aiPanelWidth
if (savedSettings?.terminalHeight) state.terminalHeight = savedSettings.terminalHeight

const STACKED_AI_BREAKPOINT = 1100
const MOBILE_BREAKPOINT = 768

// ── Layout HTML ──────────────────────────────────────────────────────────────
document.getElementById('app').innerHTML = buildLayout()
const disposeWindowChrome = createWindowChrome(document.querySelector('.workbench-toolbar'))
window.addEventListener('beforeunload', disposeWindowChrome, { once: true })
const terminalLayout = createTerminalLayout(document.getElementById('terminal'), document.getElementById('ide-main'), state)

function buildLayout() {
  return `
    <header class="workbench-toolbar" aria-label="Controles del espacio de trabajo">
      <div class="workbench-leading">
        <div class="workbench-brand"><div class="workbench-brand-slot" id="workbench-brand-slot"><img class="workbench-brand-mark" src="${import.meta.env.BASE_URL}branding/nvcode-mark.png" alt="" width="1254" height="1254" draggable="false"/></div><span class="workbench-wordmark">NVCode</span></div>
        <nav class="workbench-menubar" role="menubar" aria-label="Menú principal">
          <button type="button" role="menuitem" data-app-menu="file" aria-haspopup="menu" aria-expanded="false" aria-keyshortcuts="Alt+A" tabindex="0">Archivo</button>
          <button type="button" role="menuitem" data-app-menu="edit" aria-haspopup="menu" aria-expanded="false" aria-keyshortcuts="Alt+E" tabindex="-1">Editar</button>
          <button type="button" role="menuitem" data-app-menu="view" aria-haspopup="menu" aria-expanded="false" aria-keyshortcuts="Alt+V" tabindex="-1">Ver</button>
        </nav>
      </div>
      <button class="workbench-project" id="workbench-project" title="Abrir carpeta (Ctrl+Shift+O)">${icon('folder', 15)}<span id="workbench-project-name">Abrir proyecto</span><kbd>Ctrl Shift O</kbd></button>
      <div class="workbench-trailing">
        <div class="workbench-layout" role="group" aria-label="Paneles">
        <button id="workbench-explorer" title="Explorador (Ctrl+B)" aria-label="Mostrar u ocultar explorador" aria-pressed="true">${icon('panelLeft', 17)}</button>
        <button id="workbench-terminal" title="Terminal (Ctrl+Ñ)" aria-label="Mostrar u ocultar terminal" aria-pressed="false">${icon('terminal', 17)}</button>
        <button id="workbench-ai" title="Asistente IA (Ctrl+Shift+L)" aria-label="Mostrar u ocultar asistente IA" aria-pressed="true">${icon('panelRight', 17)}</button>
        </div>
        <div class="window-controls" role="group" aria-label="Controles de ventana">
          <button type="button" data-window-action="minimize" title="Minimizar" aria-label="Minimizar">${icon('windowMinimize', 15)}</button>
          <button type="button" data-window-action="toggleMaximize" title="Maximizar" aria-label="Maximizar" aria-pressed="false">${icon('windowMaximize', 15)}</button>
          <button type="button" data-window-action="close" title="Cerrar" aria-label="Cerrar">${icon('close', 15)}</button>
        </div>
      </div>
    </header>
    <div class="ide" id="ide">
      <div class="ide-sidebar" id="sidebar"></div>
      <div class="resize-handle" id="resize-sidebar"></div>
      <div class="ide-main" id="ide-main">
        <div class="ide-tabs" id="tabs"></div>
        <nav class="editor-breadcrumb" id="editor-breadcrumb" aria-label="Archivo actual" hidden></nav>
        <div class="ide-editor-wrap" id="editor-wrap">
          <div class="ide-editor" id="editor"></div>
          <div class="ide-welcome" id="welcome">${buildWelcome()}</div>
        </div>
        <div class="ide-terminal" id="terminal" style="display:none">
          <div class="resize-handle-vertical" id="resize-terminal"></div>
        </div>
      </div>
      <div class="resize-handle" id="resize-ai"></div>
      <div class="ide-ai" id="ai-panel"></div>
    </div>
    <div class="ide-statusbar" id="statusbar"></div>
  `
}

function buildWelcome() {
  return `
    <div class="welcome-inner">
      <div class="welcome-logo welcome-logo-official" aria-hidden="true"><img src="${import.meta.env.BASE_URL}branding/nvcode-mark.png" alt="" width="1254" height="1254" draggable="false"/></div>
      <h1 class="welcome-title">NVCode</h1>
      <p class="welcome-sub">Tu espacio para crear.</p>
      <p class="welcome-description">Abre un proyecto y empieza a trabajar con tu código, tu terminal y tu asistente IA en un solo lugar.</p>
      <div class="welcome-actions">
        <button class="welcome-btn welcome-btn-primary" id="wb-open">${icon('folderOpen', 18)}<span>Abrir carpeta</span>${icon('chevronRight', 15)}</button>
        <button class="welcome-btn" id="wb-new">${icon('filePlus', 17)}<span>Nuevo archivo</span></button>
      </div>
      <div class="welcome-shortcuts" aria-label="Atajos de teclado">
        <h2>Todo a mano</h2>
        <div class="ws-row"><span>${icon('sparkles', 15)}Enviar selección a la IA</span><kbd>Ctrl L</kbd></div>
        <div class="ws-row"><span>${icon('edit', 15)}Editar con IA</span><kbd>Ctrl K</kbd></div>
        <div class="ws-row"><span>${icon('terminal', 15)}Abrir terminal</span><kbd>Ctrl Ñ</kbd></div>
        <div class="ws-row"><span>${icon('search', 15)}Buscar en archivos</span><kbd>Ctrl Shift F</kbd></div>
      </div>
      <div class="welcome-footnote">${icon('code', 14)}<span>Hecho para concentrarte en tu código.</span></div>
    </div>
  `
}

// ── Inicializar sistema de temas e iconos ────────────────────────────────────
await themeManager.init()
void iconThemeManager.init()

// ── Inicializar componentes ──────────────────────────────────────────────────
const sidebarElement = document.getElementById('sidebar')
createSidebar(sidebarElement, state)

// Crear popup de temas (accesible desde barra de estado)
const themePopup = createThemeSelectorPopup(themeManager)

createTabs(document.getElementById('tabs'), state)
const editor = await createEditor(document.getElementById('editor'), state, themeManager)
window.__editorInstance = editor

// Snippets
const snippetManager = new SnippetManager(window.monaco)
void snippetManager.init()
window.__snippetManager = snippetManager

createAIAgent(document.getElementById('ai-panel'), state)
createStatusBar(document.getElementById('statusbar'), state)
const previewUrlPopup = createPreviewUrlPopup(state)
createHistoryTimeline(document.getElementById('ide-main'), state)
const disposeWorkbenchMotion = initializeWorkbenchMotion(state)
window.addEventListener('beforeunload', disposeWorkbenchMotion, { once: true })

// ── Drag and Drop Manager ────────────────────────────────────────────────────
new DragAndDropManager(state)

function getVisibleSidebarWidth() {
  const sidebarEl = document.getElementById('sidebar')
  if (!sidebarEl || sidebarEl.style.display === 'none') return 0
  return sidebarEl.offsetWidth || state.sidebarWidth || 0
}

function getMaxAiPanelWidth() {
  if (window.innerWidth <= STACKED_AI_BREAKPOINT) {
    return Math.max(0, window.innerWidth - 20)
  }

  const ideW = document.getElementById('ide')?.offsetWidth || window.innerWidth
  const sideW = getVisibleSidebarWidth()
  return Math.max(260, Math.min(560, ideW - sideW - 350 - 12))
}

function applyResponsivePanelSizing() {
  const sidebarEl = document.getElementById('sidebar')
  const aiPanelEl = document.getElementById('ai-panel')
  const terminalEl = document.getElementById('terminal')

  if (!sidebarEl || !aiPanelEl || !terminalEl) return

  if (window.innerWidth <= MOBILE_BREAKPOINT) {
    sidebarEl.style.width = '100%'
  } else {
    sidebarEl.style.width = state.sidebarWidth + 'px'
  }

  const maxAiWidth = getMaxAiPanelWidth()
  const minAiWidth = window.innerWidth <= STACKED_AI_BREAKPOINT ? 0 : 260
  const safeAiWidth = Math.max(minAiWidth, Math.min(state.aiPanelWidth, maxAiWidth))
  aiPanelEl.style.width = safeAiWidth + 'px'
  terminalLayout.update()
}

// ── Aplicar anchos guardados ───────────────────────────────────────────────────
applyResponsivePanelSizing()

// ── Aplicar estado inicial de paneles ───────────────────────────────────────────
// Start visible peripheral panels through the same lifecycle as later toggles.
// The model/editor is already available; appearance never delays editor input.
document.getElementById('sidebar').style.display = 'none'
document.getElementById('ai-panel').style.display = 'none'
setExplorerVisible(true)
setAIVisible(state.aiPanelOpen)

// ── Terminal (lazy — solo se crea al abrir) ──────────────────────────────────
let terminalCreated = false
function setTerminalVisible(open) {
  state.terminalOpen = open
  if (!open) terminalLayout.cancelDrag()
  const termEl = document.getElementById('terminal')
  if (open && !terminalCreated) {
    terminalCreated = true
    createTerminalPanel(termEl, state)
  }
  document.getElementById('workbench-terminal')?.setAttribute('aria-pressed', String(open))
  const transition = setSurfaceVisible(termEl, open, { display: 'flex', axis: 'y', direction: 1 })
  // A maximized terminal remains the outgoing surface until its exit finishes.
  // Restore the editor after it has actually left, not midway through the fade.
  if (open) terminalLayout.update()
  transition.then(completed => {
    if (completed) terminalLayout.update()
  })
  return transition
}
function toggleTerminal() {
  setTerminalVisible(!state.terminalOpen)
}
setTerminalVisible(state.terminalOpen)

state.on('panelToggle', ({ panel, open }) => {
  if (panel === 'terminal') setTerminalVisible(open)
})

async function ensureLiveServerRunning() {
  if (state.liveServerRunning && state.liveServerUrl) return true
  if (state.liveServerRunning && !state.liveServerUrl) {
    state.liveServerUrl = `http://localhost:${state.liveServerPort || 5500}`
    return true
  }

  const root = state.currentFolder || (state.currentFile ? await window.api.pathDirname(state.currentFile) : null)
  if (!root) return false

  try {
    const result = await window.api.liveServerStart(root, 5500)
    state.liveServerRunning = true
    state.liveServerUrl = result.url || `http://localhost:${result.port}`
    state.liveServerPort = result.port
    state.emit('liveServerChanged', { running: true, url: state.liveServerUrl, port: result.port })
    return true
  } catch (e) {
    state.liveServerRunning = false
    state.liveServerUrl = null
    console.error('[Preview] liveServerStart failed:', e)
    return false
  }
}

async function openPreviewWindow() {
  const ok = await ensureLiveServerRunning()
  if (!ok) {
    console.error('[Preview] No se pudo iniciar el servidor de preview.')
    return
  }
  
  const base = state.liveServerUrl || `http://localhost:${state.liveServerPort || 5500}`
  const f = state.currentFile
  const filename = f ? f.replace(/\\/g, '/').split('/').pop() : ''
  const url = filename ? `${base}/${filename}` : `${base}/`
  await window.api.previewWindowOpen(url)
}

state.on('previewRequested', async () => {
  try { await openPreviewWindow() } catch {}
})

// Listener para recarga del preview cuando el watcher detecta cambios
window.api.onPreviewReload(() => {
  window.api.previewWindowReload()
})

// ── Panel IA ─────────────────────────────────────────────────────────────────
function toggleAI() {
  return setAIVisible(!state.aiPanelOpen)
}

function setAIVisible(open) {
  const aiEl    = document.getElementById('ai-panel')
  const resizeEl = document.getElementById('resize-ai')
  
  if (!aiEl || !resizeEl) return
  
  state.aiPanelOpen = open
  document.getElementById('workbench-ai')?.setAttribute('aria-pressed', String(open))
  if (open) resizeEl.style.display = 'block'
  return setSurfaceVisible(aiEl, open, { display: 'flex', axis: 'x', direction: 1 }).then(completed => {
    if (completed && !state.aiPanelOpen) resizeEl.style.display = 'none'
    if (completed) applyResponsivePanelSizing()
    return completed
  })
}

function closeAI() {
  return setAIVisible(false)
}

// ── Sidebar/Explorador ───────────────────────────────────────────────────────
function toggleExplorer() {
  return setExplorerVisible(!isSurfaceVisible(document.getElementById('sidebar')))
}

function setExplorerVisible(open) {
  const sidebar = document.getElementById('sidebar')
  const resizeHandle = document.getElementById('resize-sidebar')

  document.getElementById('workbench-explorer')?.setAttribute('aria-pressed', String(open))
  if (!open) {
    // Capture before the node leaves layout, including a reversed exit.
    if (!state.sidebarWidthBeforeHide) {
      state.sidebarWidthBeforeHide = sidebar.offsetWidth || state.sidebarWidth
    }
  } else {
    resizeHandle.style.display = 'block'
    const width = state.sidebarWidthBeforeHide || state.sidebarWidth || 250
    sidebar.style.width = width + 'px'
    state.sidebarWidthBeforeHide = null
  }
  return setSurfaceVisible(sidebar, open, { display: 'flex', axis: 'x', direction: -1 }).then(completed => {
    if (completed && !isSurfaceVisible(sidebar)) resizeHandle.style.display = 'none'
    if (completed) applyResponsivePanelSizing()
    return completed
  })
}

function closeExplorer() {
  return setExplorerVisible(false)
}

// ── Welcome screen ────────────────────────────────────────────────────────────
state.on('fileOpened', () => {
  setSurfaceVisible(document.getElementById('welcome'), false, { display: 'flex', axis: 'y', direction: -1 })
  setSurfaceVisible(document.getElementById('editor'), true, { display: 'block', axis: 'y', direction: 1 })
  const breadcrumb = document.getElementById('editor-breadcrumb')
  const filePath = state.currentFile || ''
  const relativePath = state.currentFolder && filePath.startsWith(state.currentFolder)
    ? filePath.slice(state.currentFolder.length).replace(/^[\\/]+/, '') : filePath.split(/[\\/]/).pop()
  breadcrumb.textContent = relativePath.replace(/[\\/]/g, '  /  ')
  breadcrumb.title = filePath
  breadcrumb.hidden = false
})
state.on('editorClear', () => {
  if (state.openTabs.length === 0) {
    setSurfaceVisible(document.getElementById('welcome'), true, { display: 'flex', axis: 'y', direction: -1 })
    setSurfaceVisible(document.getElementById('editor'), false, { display: 'block', axis: 'y', direction: 1 })
    document.getElementById('editor-breadcrumb').hidden = true
  }
})

// The main process limits the AI agent to the open project, so it must learn
// about every folder change, wherever it comes from (menu, sidebar, drag & drop).
state.on('projectFolderChanged', (folder) => {
  // The agent acknowledges the new root after draining the previous turn and
  // its durable history writes. Avoid switching the backend underneath them.
  if (!window.api.agentSetWorkspace) window.api.sendProjectRoot(folder || null)
  const projectName = document.getElementById('workbench-project-name')
  projectName.textContent = folder ? folder.split(/[\\/]/).filter(Boolean).pop() : 'Abrir proyecto'
  document.getElementById('workbench-project').title = folder || 'Abrir carpeta (Ctrl+Shift+O)'
})

document.getElementById('workbench-project').addEventListener('click', () => document.getElementById('wb-open').click())
document.getElementById('workbench-explorer').addEventListener('click', toggleExplorer)
document.getElementById('workbench-terminal').addEventListener('click', toggleTerminal)
document.getElementById('workbench-ai').addEventListener('click', toggleAI)

// Panel visibility can change through menus, shortcuts, or component controls.
const panelVisibilityObserver = new MutationObserver(() => {
  for (const [button, panel] of [['explorer', 'sidebar'], ['terminal', 'terminal'], ['ai', 'ai-panel']]) {
    document.getElementById('workbench-' + button).setAttribute('aria-pressed', String(isSurfaceVisible(document.getElementById(panel))))
  }
})
for (const panel of ['sidebar', 'terminal', 'ai-panel']) {
  panelVisibilityObserver.observe(document.getElementById(panel), { attributes: true, attributeFilter: ['style', 'data-surface-state'] })
}
document.getElementById('workbench-terminal').setAttribute('aria-pressed', state.terminalOpen)
document.getElementById('workbench-ai').setAttribute('aria-pressed', state.aiPanelOpen)

document.getElementById('wb-open')?.addEventListener('click', async () => {
  const folder = await window.api.openFolder()
  if (folder) {
    state.currentFolder = folder
    state.emit('projectFolderChanged', folder)
    state.emit('refreshTree')
  }
})
document.getElementById('wb-new')?.addEventListener('click', () => {
  if (!state.currentFolder) {
    alert('Abre una carpeta primero (Ctrl+Shift+O)')
    return
  }
  const name = prompt('Nombre del archivo:')
  if (!name) return
  const p = state.currentFolder + '\\' + name
  window.api.createFile(p).then(() => state.openFile(p, ''))
})

// ── Menú nativo ───────────────────────────────────────────────────────────────
window.api.onMenu(async (event) => {
  switch (event) {
    case 'openFolder': {
      const folder = await window.api.openFolder()
      if (folder) { 
        state.currentFolder = folder; 
        state.emit('projectFolderChanged', folder);
        state.emit('refreshTree');
      }
      break
    }
    case 'newFile': {
      if (!state.currentFolder) { alert('Abre una carpeta primero'); return }
      const name = prompt('Nombre del archivo:')
      if (!name) return
      const p = state.currentFolder + '\\' + name
      await window.api.createFile(p)
      state.openFile(p, '')
      break
    }
    case 'save': {
      if (!state.currentFile || !state.editorInstance) return
      const content = state.editorInstance.getValue()
      await window.api.saveFile(state.currentFile, content)
      state.markSaved(state.currentFile, content)
      break
    }
    case 'saveAs': {
      if (!state.editorInstance) return
      const p = await window.api.saveAs(state.currentFile || 'sin-titulo.txt')
      if (!p) return
      const content = state.editorInstance.getValue()
      await window.api.saveFile(p, content)
      state.openFile(p, content)
      break
    }
    case 'toggleTerminal':   toggleTerminal(); break
    case 'toggleAI':         toggleAI();       break
    case 'closeAI':          closeAI();        break
    case 'toggleExplorer':   toggleExplorer();  break
    case 'closeExplorer':    closeExplorer();   break
    case 'toggleSearch':
      document.querySelector('[data-panel="search"]')?.click(); break
    case 'toggleExtensions':
      document.querySelector('[data-panel="extensions"]')?.click(); break
    case 'cycleTheme':
      themeManager.cycleTheme(); break
    case 'openThemeSelector':
      themeSelector?.open(); break
    case 'undo':
      state.emit('editorUndo'); break
    case 'redo':
      state.emit('editorRedo'); break
  }
})

// ── Historial: Salto de estado ────────────────────────────────────────────────
state.on('historyJump', ({ index }) => {
  const currentState = historyManager.jumpTo(state.currentFile, index)
  if (currentState && state.editorInstance) {
    // Aplicar el estado al editor (misma lógica que undo/redo)
    const ed = state.editorInstance
    const model = ed.getModel()
    if (model) {
      ed.executeEdits('history-jump', [{
        range: model.getFullModelRange(),
        text: currentState.content,
        forceMoveMarkers: true
      }])
      if (currentState.cursor) ed.setPosition(currentState.cursor)
      if (currentState.selection) ed.setSelection(currentState.selection)
      ed.revealPositionInCenter(currentState.cursor || { lineNumber: 1, column: 1 })
    }
  }
})

// ── Atajos globales ───────────────────────────────────────────────────────────
document.addEventListener('keydown', async (e) => {
  const mod = e.ctrlKey || e.metaKey
  if (!mod) return

  if (e.altKey && e.key === 'I')                  { e.preventDefault(); toggleAI(); return }
  if (e.shiftKey && e.key === 'L')                { e.preventDefault(); toggleAI(); return }
  
  const isTermKey = ['`', 'ñ', 'Ñ', ']', ';', '}'].includes(e.key) || ['Backquote', 'Semicolon', 'BracketRight'].includes(e.code);
  if (isTermKey) { e.preventDefault(); toggleTerminal(); return }
  
  if (e.key === 'b' && !e.shiftKey && !e.altKey) { e.preventDefault(); toggleExplorer(); return }
  if (e.shiftKey && e.key === 'B')                { e.preventDefault(); closeExplorer(); return }
  if (e.shiftKey && e.key === 'E')                { e.preventDefault(); document.querySelector('[data-panel="explorer"]')?.click(); return }
  if (e.shiftKey && e.key === 'F')                { e.preventDefault(); document.querySelector('[data-panel="search"]')?.click(); return }
  if (e.shiftKey && e.key === 'X')                { e.preventDefault(); document.querySelector('[data-panel="extensions"]')?.click(); return }
  
  if (e.key === 'F5' && !e.shiftKey && !e.altKey) { e.preventDefault(); openPreviewWindow(); return }
  
  // Nuevo atajo: Ctrl+Alt+F5 para proyectos Node (con popup de URL)
  if (e.key === 'F5' && e.altKey && !e.shiftKey) {
    e.preventDefault()
    previewUrlPopup.show((url) => {
      window.api.previewWindowOpen(url)
    })
    return
  }

  if (e.key === 's' && !e.shiftKey) {
    if (!state.currentFile || !state.editorInstance) return
    e.preventDefault()
    const content = state.editorInstance.getValue()
    await window.api.saveFile(state.currentFile, content)
    state.markSaved(state.currentFile, content)
    return
  }
  
  // Atajos para temas (Ctrl+K Ctrl+T)
  if (e.key === 'k') {
    e.preventDefault()
    setTimeout(() => {
      document.addEventListener('keydown', function handler(t) {
        if (t.ctrlKey && t.key === 't') {
          t.preventDefault()
          t.stopPropagation()
          themeManager.cycleTheme()
          document.removeEventListener('keydown', handler)
        }
      })
    }, 50)
    return
  }
})

// ── Resize handle del sidebar ───────────────────────────────────────────────────
const resizeSidebar = document.getElementById('resize-sidebar')
let resizingSidebar = false, startXSidebar = 0, startWSidebar = 0
let sidebarResizeFrame = null, pendingSidebarWidth = null

function resetGlobalInteractionState() {
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  document.body.classList.remove('is-resizing-ai')
}

function stopAllResizing() {
  if (sidebarResizeFrame) cancelAnimationFrame(sidebarResizeFrame)
  sidebarResizeFrame = null
  if (pendingSidebarWidth != null) {
    document.getElementById('sidebar').style.width = pendingSidebarWidth + 'px'
    state.sidebarWidth = pendingSidebarWidth
    pendingSidebarWidth = null
  }
  if (aiResizeFrame) cancelAnimationFrame(aiResizeFrame)
  aiResizeFrame = null
  if (pendingAIWidth != null) {
    applyAIWidth(pendingAIWidth)
    pendingAIWidth = null
  }
  resizingSidebar = false
  resizingAI = false
  terminalLayout.cancelDrag()
  resetGlobalInteractionState()
}

resizeSidebar.addEventListener('mousedown', (e) => {
  resizingSidebar = true
  startXSidebar   = e.clientX
  startWSidebar   = document.getElementById('sidebar').offsetWidth
  document.body.style.cursor    = 'ew-resize'
  document.body.style.userSelect = 'none'
})

document.addEventListener('mousemove', (e) => {
  if (!resizingSidebar) return
  const newW = Math.max(150, Math.min(600, startWSidebar + (e.clientX - startXSidebar)))
  pendingSidebarWidth = newW
  if (sidebarResizeFrame) return
  sidebarResizeFrame = requestAnimationFrame(() => {
    sidebarResizeFrame = null
    if (pendingSidebarWidth == null) return
    document.getElementById('sidebar').style.width = pendingSidebarWidth + 'px'
    state.sidebarWidth = pendingSidebarWidth
    pendingSidebarWidth = null
  })
})

document.addEventListener('mouseup', () => {
  if (!resizingSidebar) return
  stopAllResizing()
})

// ── Resize handle del panel IA ────────────────────────────────────────────────
const resizeAI = document.getElementById('resize-ai')
let resizingAI = false, startXAI = 0, startWAI = 0
let aiResizeFrame = null
let pendingAIWidth = null

function applyAIWidth(newW) {
  document.getElementById('ai-panel').style.width = newW + 'px'
  state.aiPanelWidth = newW
}

resizeAI.addEventListener('mousedown', (e) => {
  resizingAI = true
  startXAI   = e.clientX
  startWAI   = document.getElementById('ai-panel').offsetWidth
  document.body.classList.add('is-resizing-ai')
  document.body.style.cursor    = 'ew-resize'
  document.body.style.userSelect = 'none'
})

document.addEventListener('mousemove', (e) => {
  if (!resizingAI) return
  const ideW = document.getElementById('ide')?.offsetWidth || window.innerWidth
  const sideW = document.getElementById('sidebar')?.offsetWidth || 260
  const maxAI = Math.max(260, ideW - sideW - 350 - 12) // keep at least 350px for editor
  const newW = Math.max(260, Math.min(maxAI, startWAI + (startXAI - e.clientX)))
  pendingAIWidth = newW

  if (aiResizeFrame) return
  aiResizeFrame = window.requestAnimationFrame(() => {
    aiResizeFrame = null
    if (pendingAIWidth != null) applyAIWidth(pendingAIWidth)
  })
})

document.addEventListener('mouseup', () => {
  if (!resizingAI) return
  if (aiResizeFrame) {
    window.cancelAnimationFrame(aiResizeFrame)
    aiResizeFrame = null
  }
  if (pendingAIWidth != null) {
    applyAIWidth(pendingAIWidth)
    pendingAIWidth = null
  }
  stopAllResizing()
})

window.addEventListener('resize', () => {
  applyResponsivePanelSizing()
})

// Si se pierde el foco de la ventana o cambia visibilidad durante un resize,
// el mouseup puede no dispararse y dejar el UI en un estado roto.
window.addEventListener('blur', () => {
  if (resizingSidebar || resizingAI) stopAllResizing()
  else resetGlobalInteractionState()
})

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopAllResizing()
})

// Escape: recuperar foco al editor cuando el foco se haya quedado en body/html.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  const ae = document.activeElement
  if (ae === document.body || ae === document.documentElement || !ae) {
    if (state.editorInstance) state.editorInstance.focus()
  }
})

// ── Persistir settings ────────────────────────────────────────────────────────
window.addEventListener('beforeunload', () => {
  window.api.setSettings({ 
    settings: state.settings, 
    aiModel: state.aiModel,
    sidebarWidth: state.sidebarWidth,
    aiPanelWidth: state.aiPanelWidth,
    terminalHeight: state.terminalHeight,
    // El tema se guarda automáticamente en localStorage por ThemeManager
  })
})

// ── Configurar listeners de tema del sistema ───────────────────────────────────────
themeManager.setupSystemThemeListener()
themeManager.setupKeyboardShortcuts()

// ── Exponer ThemeManager globalmente para acceso desde otros componentes ─────────────
window.__themeManager = themeManager
window.__iconThemeManager = iconThemeManager
window.__snippetManager = snippetManager
