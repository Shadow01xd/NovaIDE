// src/renderer/components/statusbar.js
import { historyManager } from '../utils/history-manager.js'
import { icon } from '../utils/icons.js'

const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function createStatusBar(container, state) {
  function render() {
    const file    = state.currentFile
    const name    = file ? file.replace(/\\/g,'/').split('/').pop() : null
    const ext     = name?.split('.').pop()?.toUpperCase() || ''
    const tab     = state.openTabs.find(t => t.path === state.currentFile)
    const dirty   = tab && !tab.saved
    const folder = state.currentFolder?.replace(/\\/g, '/').split('/').pop()
    const cursor = state.editorInstance?.getPosition()

    container.innerHTML = `
      <div class="sb-left">
        <span class="sb-item sb-workspace" title="${folder ? 'Carpeta abierta' : 'NVCode'}">${icon('folder', 13)} ${escapeHtml(folder || 'NVCode')}</span>
      </div>
      <div class="sb-center">
        ${file ? `<span class="sb-item sb-file">${dirty ? '<span class="sb-unsaved" aria-label="Sin guardar"></span>' : ''}${escapeHtml(name)}</span>` : '<span class="sb-item sb-file">Sin archivo abierto</span>'}
      </div>
      <div class="sb-right">
        ${ext ? `<span class="sb-item sb-lang" title="Lenguaje">${escapeHtml(ext)}</span>` : ''}
        <span class="sb-item sb-enc">UTF-8</span>
        <span class="sb-item sb-model" title="Modelo IA seleccionado">${icon('sparkles', 13)} ${escapeHtml(state.aiModel?.split(':')[0] || 'Sin modelo')}</span>
        ${file ? `<span class="sb-item sb-cursor" id="sb-cursor">Ln ${cursor?.lineNumber || 1}, Col ${cursor?.column || 1}</span>` : ''}
        ${ext === 'HTML' ? `
          <button type="button" class="sb-item sb-live ${state.liveServerRunning ? 'active' : ''}" id="sb-live" title="${state.liveServerRunning ? 'Detener servidor' : 'Iniciar Live Server'}">
            <span class="live-icon">${icon(state.liveServerRunning ? 'stop' : 'globe', 13)}</span>
            <span class="live-text">${state.liveServerRunning ? `Puerto ${state.liveServerPort || 5500}` : 'Go Live'}</span>
          </button>
        ` : ''}
        <button type="button" class="sb-item sb-theme" id="sb-theme-selector" title="Cambiar tema (Ctrl+K Ctrl+T)" aria-label="Cambiar tema">${icon('palette', 14)}</button>
        <span class="sb-item sb-history theme-text-secondary" id="sb-history"></span>
      </div>
    `
  }

  state.on('fileOpened',  render)
  state.on('fileSaved',   render)
  state.on('tabsChanged', render)
  state.on('editorClear', render)
  state.on('folderChanged', render)
  state.on('projectFolderChanged', render)
  state.on('aiModelChanged', render)
  state.on('liveServerChanged', render)
  state.on('historyChanged', () => {
    const history = historyManager.getHistory(state.currentFile)
    const el = document.getElementById('sb-history')
    if (el && history.stack.length > 0) {
      el.textContent = `Cambio ${history.index + 1} de ${history.stack.length}`
    } else if (el) {
      el.textContent = ''
    }
  })

  // Actualizar posición del cursor
  state.editorInstance?.onDidChangeCursorPosition(e => {
    const el = document.getElementById('sb-cursor')
    if (el) el.textContent = `Ln ${e.position.lineNumber}, Col ${e.position.column}`
  })

  // Manejar clics
  container.addEventListener('click', async (e) => {
    const item = e.target.closest('.sb-item')
    if (!item) return

    if (item.id === 'sb-theme-selector') {
      e.preventDefault()
      e.stopPropagation()
      document.dispatchEvent(new CustomEvent('openThemeSelector', { detail: { target: item } }))
    }

    if (item.id === 'sb-live') {
      if (state.liveServerRunning) {
        await window.api.liveServerStop()
        state.liveServerRunning = false
        item.classList.remove('active')
        item.querySelector('.live-text').textContent = 'Go Live'
        item.querySelector('.live-icon').innerHTML = icon('globe', 13)
      } else {
        const root = state.currentFolder || (state.currentFile ? await window.api.pathDirname(state.currentFile) : null)
        if (!root) return
        
        // Determinar archivo actual para abrirlo en el navegador
        let filename = ''
        if (state.currentFile) {
           filename = state.currentFile.replace(/\\/g, '/').split('/').pop()
        }

        const result = await window.api.liveServerStart(root, 5500)
        state.liveServerRunning = true
        state.liveServerUrl = result.url
        state.liveServerPort = result.port
        item.classList.add('active')
        item.querySelector('.live-text').textContent = `Puerto ${result.port}`
        item.querySelector('.live-icon').innerHTML = icon('stop', 13)
        
        // Abrir navegador con el archivo específico
        const targetUrl = `${result.url}/${filename}`
        window.api.openExternal(targetUrl)
      }
    }
  })

  render()
}
