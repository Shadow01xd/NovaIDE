// src/renderer/components/terminal.js
// Terminal con xterm.js (cargado desde CDN) + node-pty en el proceso main
import { icon } from '../utils/icons.js'
import { themeManager } from './ThemeManager.js'

let termCounter = 0
const terminals = {}

export function terminalTheme() {
  const styles = getComputedStyle(document.documentElement)
  const color = (name) => styles.getPropertyValue(name).trim()
  const ansi = styles.colorScheme === 'light' ? {
    black: '#253247', red: '#a12d43', green: '#216444', yellow: '#805214',
    blue: '#285da8', magenta: '#76449b', cyan: '#17636c', white: '#4d607b',
    brightBlack: '#586a83', brightRed: '#ae364b', brightGreen: '#267153',
    brightYellow: '#8a5c16', brightBlue: '#346bb8', brightMagenta: '#8351a7',
    brightCyan: '#20707a', brightWhite: '#253247',
  } : {
    black: '#8193af', red: '#f49da5', green: '#8ed8b5', yellow: '#e7bf83',
    blue: '#8ab4ff', magenta: '#c6aff0', cyan: '#8bd4d9', white: '#d0daeb',
    brightBlack: '#93a2b9', brightRed: '#ffb4bc', brightGreen: '#a7e6c8',
    brightYellow: '#f2d39f', brightBlue: '#b8d2ff', brightMagenta: '#dac7f8',
    brightCyan: '#b4e7eb', brightWhite: '#f2f6ff',
  }
  return {
    background: color('--terminal-bg'), foreground: color('--terminal-fg'),
    cursor: color('--accent'), selectionBackground: color('--editor-selection'),
    ...ansi,
  }
}

themeManager.addThemeChangeListener(() => {
  for (const terminal of Object.values(terminals)) terminal.xterm.options.theme = terminalTheme()
})

export function createTerminalPanel(container, state) {
  container.innerHTML = `
    <div class="term-header">
      <div class="term-tabs" id="term-tabs"></div>
      <div class="term-actions">
        <button class="term-icon-btn" id="btn-new-term" title="Nueva terminal" aria-label="Nueva terminal">${icon('filePlus')}</button>
        <button class="term-icon-btn kill-btn" id="btn-kill-term" title="Cerrar terminal" aria-label="Cerrar terminal">${icon('trash')}</button>
        <button class="term-icon-btn" id="btn-close-termbar" title="Ocultar terminal" aria-label="Ocultar terminal">${icon('chevronDown')}</button>
      </div>
    </div>
    <div class="term-body" id="term-body"></div>
  `

  let activeTermId = null

  // Escuchar datos del proceso pty
  const unsubData = window.api.onTermData(({ id, data }) => {
    const term = terminals[id]
    if (!term) return
    
    term.xterm.write(data)

    // Detección inteligente de URLs (especialmente localhost/dev)
    const urlMatch = data.match(/http:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0):([0-9]+)/i)
    if (urlMatch) {
      const url = urlMatch[0]
      if (term.lastUrlDetected !== url) {
        term.lastUrlDetected = url
        console.log('Automática de URL detectada:', url)
        // Opcional: Notificar al usuario o simplemente abrir si es un dev server recién iniciado
        // Usamos un pequeño timer para no ser tan agresivos si hay múltiples logs
        clearTimeout(term.urlTimer)
        term.urlTimer = setTimeout(() => {
          // window.open(url) // Abrir en navegador externo
          window.api.openExternal?.(url)
        }, 1500)
      }
    }
  })

  async function newTerminal() {
    // Verificar que xterm esté disponible (cargado desde CDN)
    if (!window.Terminal) {
      document.getElementById('term-body').innerHTML = `
        <div class="no-pty">
          <p>&#9888;&#65039; <strong>xterm.js</strong> no carg&#243; correctamente.</p>
          <p>Verifica tu conexi&#243;n a internet (se carga desde CDN) y recarga con <kbd>Ctrl+R</kbd>.</p>
        </div>`
      return
    }

    const id = ++termCounter
    const result = await window.api.termCreate(id, state.currentFolder)

    if (!result?.ok) {
      document.getElementById('term-body').innerHTML = `
        <div class="no-pty">
          <p>&#9888;&#65039; <strong>node-pty</strong> no est&#225; disponible.</p>
          <p>Para habilitar la terminal nativa ejecuta:</p>
          <pre>npm install node-pty\nnpm run postinstall</pre>
          <p>Requiere Visual Studio Build Tools en Windows.</p>
        </div>`
      return
    }

    // Contenedor para este terminal
    const termEl = document.createElement('div')
    termEl.className = 'xterm-container'
    termEl.id = `term-${id}`
    termEl.style.display = 'none'
    document.getElementById('term-body').appendChild(termEl)

    // Crear instancia xterm
    const xterm = new window.Terminal({
      theme: terminalTheme(),
      fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.4,
      cursorBlink: true,
      cursorStyle: 'block',
      scrollback: 5000,
    })

    let fitAddon = null
    try {
      // FitAddon
      const FitAddonClass = window.FitAddon?.FitAddon ?? window.FitAddon
      if (FitAddonClass) {
        fitAddon = new FitAddonClass()
        xterm.loadAddon(fitAddon)
      }
      // WebLinksAddon
      const WebLinksAddonClass = window.WebLinksAddon?.WebLinksAddon ?? window.WebLinksAddon
      if (WebLinksAddonClass) {
        xterm.loadAddon(new WebLinksAddonClass((event, uri) => {
          window.api.openExternal(uri)
        }))
      }
    } catch (e) {
      console.warn('Addons no disponibles:', e)
    }

    xterm.attachCustomKeyEventHandler((e) => {
      const mod = e.ctrlKey || e.metaKey;
      const isTermKey = ['`', 'ñ', 'Ñ', ']', ';', '}'].includes(e.key) || ['Backquote', 'Semicolon', 'BracketRight'].includes(e.code);
      if (mod && isTermKey) {
        if (e.type === 'keydown') {
          state.terminalOpen = false;
          state.emit('panelToggle', { panel: 'terminal', open: false });
        }
        return false;
      }
      
      // Smart Ctrl+C: Copiar si hay texto, matar proceso si no hay texto
      if (mod && e.code === 'KeyC' && e.type === 'keydown') {
        if (xterm.hasSelection()) {
          navigator.clipboard.writeText(xterm.getSelection());
          xterm.clearSelection();
          return false; // Evita enviar Ctrl+C (\x03) al servidor
        }
      }
      
      return true;
    });

    xterm.open(termEl)
    try { fitAddon?.fit() } catch {}

    xterm.onData(data => window.api.termWrite(id, data))
    xterm.onResize(({ cols, rows }) => window.api.termResize(id, cols, rows))

    terminals[id] = { xterm, fitAddon, container: termEl }

    // Resize observer
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => { try { fitAddon?.fit() } catch {} })
      ro.observe(termEl)
    }

    addTermTab(id)
    switchTo(id)

    // Forzar el ajuste inicial tras un pequeño delay para asegurar que el DOM esté listo
    setTimeout(() => {
      try { fitAddon?.fit() } catch(e) {}
    }, 100)
  }

  function addTermTab(id) {
    const tabs = document.getElementById('term-tabs')
    const tab  = document.createElement('button')
    tab.className   = 'term-tab'
    tab.dataset.id  = id
    tab.textContent = `Terminal ${id}`
    tab.addEventListener('click', () => switchTo(id))
    tabs.appendChild(tab)
  }

  function switchTo(id) {
    activeTermId = id
    Object.entries(terminals).forEach(([tid, t]) => {
      t.container.style.display = String(tid) === String(id) ? 'block' : 'none'
    })
    document.querySelectorAll('.term-tab').forEach(t => {
      t.classList.toggle('active', t.dataset.id === String(id))
    })
    try { terminals[id]?.fitAddon?.fit() } catch {}
    terminals[id]?.xterm?.focus()
  }

  document.getElementById('btn-new-term').addEventListener('click', newTerminal)

  document.getElementById('btn-kill-term').addEventListener('click', async () => {
    if (activeTermId === null) return
    await window.api.termKill(activeTermId)
    terminals[activeTermId]?.xterm?.dispose()
    terminals[activeTermId]?.container?.remove()
    document.querySelector(`.term-tab[data-id="${activeTermId}"]`)?.remove()
    delete terminals[activeTermId]
    const remaining = Object.keys(terminals)
    activeTermId = null
    if (remaining.length > 0) {
      switchTo(Number(remaining[remaining.length - 1]))
    } else {
      state.terminalOpen = false
      state.emit('panelToggle', { panel: 'terminal', open: false })
    }
  })

  document.getElementById('btn-close-termbar').addEventListener('click', () => {
    state.terminalOpen = false
    state.emit('panelToggle', { panel: 'terminal', open: false })
  })

  // Crear la primera terminal automáticamente
  newTerminal()

  // ── Escuchar comandos externos (ej. desde AI Agent) ────────────────────────
  state.on('terminal:run', async ({ command, cwd }) => {
    state.terminalOpen = true
    document.getElementById('terminal').style.display = 'flex'
    state.emit('panelToggle', { panel: 'terminal', open: true })

    if (activeTermId === null) {
      await newTerminal()
      // Esperar un poco a que el shell inicial de node-pty esté listo
      setTimeout(() => {
        if (activeTermId) window.api.termWrite(activeTermId, command + '\r')
      }, 800)
    } else {
      window.api.termWrite(activeTermId, command + '\r')
    }
  })

  // Reiniciar la terminal limpiamente al confirmar que el proyecto entero ha cambiado
  state.on('projectFolderChanged', async () => {
    const existingIds = Object.keys(terminals)
    if (existingIds.length === 0) return

    for (const tid of existingIds) {
      await window.api.termKill(tid)
      terminals[tid]?.xterm?.dispose()
      terminals[tid]?.container?.remove()
      document.querySelector(`.term-tab[data-id="${tid}"]`)?.remove()
      delete terminals[tid]
    }
    activeTermId = null
    newTerminal()
  })
}
