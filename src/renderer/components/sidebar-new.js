// src/renderer/components/sidebar-new.js
/**
 * Nuevo sidebar con FileManager integrado
 * Reemplaza al sidebar.js original
 */
import { FileManager } from './file-manager.js'
import { ExtensionsPanel } from './ExtensionsPanel.js'
import { icon } from '../utils/icons.js'
import { setSurfaceVisible, isSurfaceVisible, transitionSurfaceGroup, finishSurfaceMotion } from '../utils/surface-motion.js'

export function createSidebar(container, state) {
  let fileManager = null
  let extStoreInstance = null
  let searchPanel = null
  
  // Renderizar estructura del sidebar
  container.innerHTML = `
    <nav class="sidebar-icons" aria-label="Paneles del IDE">
      <button type="button" class="sidebar-icon-btn active" data-panel="explorer" title="Explorador (Ctrl+Shift+E)" aria-label="Explorador" aria-controls="panel-explorer" aria-pressed="true">${icon('folder', 20)}</button>
      <button type="button" class="sidebar-icon-btn" data-panel="search" title="Buscar (Ctrl+Shift+F)" aria-label="Buscar" aria-controls="panel-search" aria-pressed="false">${icon('search', 20)}</button>
      <button type="button" class="sidebar-icon-btn" data-panel="extensions" title="Extensiones (Ctrl+Shift+X)" aria-label="Extensiones" aria-controls="panel-extensions" aria-pressed="false">${icon('extensions', 20)}</button>
    </nav>

    <!-- Panel: Explorador (con FileManager) -->
    <div class="sidebar-panel" id="panel-explorer">
      <div class="fm-container" id="fm-container"></div>
    </div>

    <!-- Panel: Búsqueda -->
    <div class="sidebar-panel" id="panel-search" style="display:none">
      <div class="sidebar-header">
        <span>Buscar en archivos</span>
      </div>
      <div class="search-panel">
        <input type="text" id="search-query" class="search-input" placeholder="Buscar…" aria-label="Buscar en archivos abiertos"/>
        <input type="text" id="search-replace" class="search-input" placeholder="Reemplazar…" aria-label="Texto de reemplazo" style="margin-top:6px"/>
        <div class="search-opts">
          <label title="Distinguir mayúsculas"><input type="checkbox" id="search-case" aria-label="Distinguir mayúsculas"/> Aa</label>
          <label title="Expresión regular"><input type="checkbox" id="search-regex" aria-label="Expresión regular"/> .*</label>
          <label title="Palabra completa"><input type="checkbox" id="search-word" aria-label="Palabra completa"/> W</label>
        </div>
        <div id="search-results" class="search-results"></div>
      </div>
    </div>

    <!-- Panel: Extensiones -->
    <div class="sidebar-panel" id="panel-extensions" style="display:none">
      <div class="sidebar-header">
        <span>Extensiones</span>
      </div>
      <div id="ext-store-host" style="flex:1;overflow:hidden;display:flex;flex-direction:column;height:100%"></div>
    </div>
  `

  // ── Función central de switch de paneles ──────────────────────────────
  function switchPanel(panelId) {
    if (window.innerWidth <= 768 && container.classList.contains('sidebar-panel-open') && state.sidebarPanel === panelId && isSurfaceVisible(document.getElementById(`panel-${panelId}`))) {
      closeCompactSidebar()
      return
    }
    // Actualizar botones activos
    container.querySelectorAll('.sidebar-icon-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.panel === panelId)
      b.setAttribute('aria-pressed', String(b.dataset.panel === panelId))
    })

    const target = document.getElementById(`panel-${panelId}`)
    const transition = transitionSurfaceGroup(container, [...container.querySelectorAll('.sidebar-panel')], target ? [target] : [], { display: 'flex', axis: 'x', direction: -1 })
    if (window.innerWidth <= 768) container.classList.add('sidebar-panel-open')

    state.sidebarPanel = panelId

    // Inicializar tienda de extensiones la primera vez
    if (panelId === 'extensions' && !extStoreInstance) {
      const host = document.getElementById('ext-store-host')
      if (host) {
        try {
          extStoreInstance = new ExtensionsPanel(host, state)
          extStoreInstance.mount()
        } catch (error) {
          console.error('Failed to initialize ExtensionStore:', error)
          // Fallback: mostrar un mensaje de error
          host.innerHTML = `
            <div style="padding: 20px; text-align: center; color: var(--text1);">
              <h3 style="color: var(--text0); margin-bottom: 10px;">Error al cargar tienda de extensiones</h3>
              <p style="font-size: 12px;">No se pudo inicializar la tienda de extensiones.</p>
              <p style="font-size: 11px; color: var(--text2); margin-top: 10px;">Error: ${error.message}</p>
            </div>
          `
        }
      }
    }

    // Focus en búsqueda al abrir
    if (panelId === 'search') {
      transition.then(completed => { if (completed && state.sidebarPanel === 'search') document.getElementById('search-query')?.focus() })
    }
  }

  // ── Click en iconos de sidebar ────────────────────────────────────────
  container.querySelectorAll('.sidebar-icon-btn').forEach(btn => {
    btn.addEventListener('click', () => switchPanel(btn.dataset.panel))
  })

  function closeCompactSidebar() {
    transitionSurfaceGroup(container, [...container.querySelectorAll('.sidebar-panel')], [], { display: 'flex', axis: 'x', direction: -1 }).then(completed => {
      if (completed) container.classList.remove('sidebar-panel-open')
    })
  }

  document.addEventListener('click', (event) => {
    if (window.innerWidth <= 768 && !container.contains(event.target)) closeCompactSidebar()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && container.classList.contains('sidebar-panel-open')) {
      closeCompactSidebar()
      container.querySelector('.sidebar-icon-btn.active')?.focus()
    }
  })
  window.matchMedia('(max-width: 768px)').addEventListener('change', ({ matches }) => {
    if (matches) closeCompactSidebar()
    else {
      container.classList.remove('sidebar-panel-open')
      const activePanel = document.getElementById(`panel-${state.sidebarPanel}`)
      if (activePanel) { setSurfaceVisible(activePanel, true, { display: 'flex' }); finishSurfaceMotion(activePanel) }
    }
  })

  // ── Escuchar eventos externos ─────────────────────────────────────────
  state.on('panelToggle', ({ panel }) => {
    if (panel === 'explorer' || panel === 'search' || panel === 'extensions') switchPanel(panel)
  })

  // ── Inicializar FileManager ─────────────────────────────────────────────
  function initFileManager() {
    const fmContainer = document.getElementById('fm-container')
    fileManager = new FileManager(fmContainer, {
      showHidden: false,
      enableAnimations: true
    })

    // Configurar callbacks
    fileManager.setCallbacks({
      onFileOpen: (filePath, content, language) => {
        // Abrir archivo en Monaco Editor
        state.openFile(filePath, content)
      },
      onFolderChange: (folderPath) => {
        // Actualizar estado global
        state.currentFolder = folderPath
        state.emit('folderChanged', folderPath)
        state.emit('projectFolderChanged', folderPath)
      },
      onFileSave: (filePath, content) => {
        // Guardar archivo (implementar si es necesario)
        window.api.saveFile(filePath, content)
      },
      onCustomAction: async (action, item) => {
        if (action === 'live-server:start') {
          // Si ya está corriendo, detenerlo primero
          if (state.liveServerRunning) {
            await window.api.liveServerStop()
          }

          const root = state.currentFolder || await window.api.pathDirname(item.path)
          const filename = item.path.replace(/\\/g, '/').split('/').pop()
          
          const result = await window.api.liveServerStart(root, 5500)
          state.liveServerRunning = true
          state.liveServerUrl = result.url
          
          // Abrir navegador
          window.api.openExternal(`${result.url}/${filename}`)
          
          // Actualizar barra de estado (esto emitirá un evento o disparará un render)
          state.emit('fileOpened') // Forzar re-render de statusbar para que muestre el estado "Active"
        }
      }
    })

    // Cargar carpeta actual si existe
    if (state.currentFolder) {
      fileManager.loadProject(state.currentFolder)
    }
  }

  // ── Búsqueda en archivos ──────────────────────────────────────────────
  function initSearchPanel() {
    let searchTimeout
    
    const searchQuery = document.getElementById('search-query')
    const searchResults = document.getElementById('search-results')
    
    if (!searchQuery || !searchResults) return

    searchQuery.addEventListener('input', (e) => {
      clearTimeout(searchTimeout)
      searchTimeout = setTimeout(() => runSearch(e.target.value), 400)
    })

    async function runSearch(query) {
      if (!query.trim()) { 
        searchResults.innerHTML = ''; 
        return 
      }
      
      searchResults.innerHTML = '<div class="searching">Buscando…</div>'

      const caseSensitive = document.getElementById('search-case')?.checked || false
      const useRegex      = document.getElementById('search-regex')?.checked || false
      const wholeWord     = document.getElementById('search-word')?.checked || false
      const matches       = []

      for (const tab of state.openTabs) {
        const lines = (tab.content || '').split('\n')
        lines.forEach((line, i) => {
          let hit = false
          try {
            if (useRegex)      hit = new RegExp(query, caseSensitive ? '' : 'i').test(line)
            else if (wholeWord) hit = new RegExp(`\\b${query}\\b`, caseSensitive ? '' : 'i').test(line)
            else               hit = caseSensitive ? line.includes(query) : line.toLowerCase().includes(query.toLowerCase())
          } catch {}
          if (hit) matches.push({ file: tab.path, line: i + 1, text: line.trim() })
        })
      }

      if (matches.length === 0) { 
        searchResults.innerHTML = '<div class="no-results">Sin resultados en archivos abiertos</div>'; 
        return 
      }
      
      searchResults.innerHTML = ''
      const grouped = {}
      matches.forEach(m => { ;(grouped[m.file] ??= []).push(m) })

      Object.entries(grouped).forEach(([file, ms]) => {
        const fileEl = document.createElement('div')
        fileEl.className = 'search-file'
        fileEl.textContent = file.split(/[/\\]/).pop()
        searchResults.appendChild(fileEl)
        
        ms.slice(0, 10).forEach(m => {
          const lineEl = document.createElement('div')
          lineEl.className = 'search-match'
          lineEl.innerHTML = `<span class="search-line-num">${m.line}</span><span>${escapeHtml(m.text.slice(0,80))}</span>`
          lineEl.addEventListener('click', async () => {
            const content = await window.api.readFile(m.file)
            state.openFile(m.file, content)
            setTimeout(() => {
              state.editorInstance?.revealLineInCenter(m.line)
              state.editorInstance?.setPosition({ lineNumber: m.line, column: 1 })
            }, 150)
          })
          searchResults.appendChild(lineEl)
        })
      })
    }

    function escapeHtml(s) {
      return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    }
  }

  // ── Eventos globales ───────────────────────────────────────────────────
  state.on('menu:openFolder', async () => {
    const folder = await window.api.openFolder()
    if (folder && fileManager) {
      await fileManager.loadProject(folder)
    }
  })

  state.on('refreshTree', () => {
    if (fileManager) {
      fileManager.refreshTree()
    }
  })

  // Folder selection from the welcome view/native menu must update this explorer too.
  state.on('projectFolderChanged', (folder) => {
    if (folder && fileManager && fileManager.currentFolder !== folder) fileManager.loadProject(folder)
  })

  // ── Inicialización ─────────────────────────────────────────────────────
  initFileManager()
  initSearchPanel()

  // ── API pública ────────────────────────────────────────────────────────
  return {
    fileManager,
    switchPanel,
    refreshTree: () => fileManager?.refreshTree(),
    loadProject: (folderPath) => fileManager?.loadProject(folderPath),
    getActiveFile: () => fileManager?.getActiveFile()
  }
}
