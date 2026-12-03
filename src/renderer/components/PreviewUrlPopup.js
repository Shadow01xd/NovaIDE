// src/renderer/components/PreviewUrlPopup.js
import { icon } from '../utils/icons.js'
import { setSurfaceVisible, removeSurface } from '../utils/surface-motion.js'

export class PreviewUrlPopup {
  constructor(state) {
    this.state = state
    this.isOpen = false
    this.container = null
    this.input = null
    this.onUrlSubmit = null
    
    this.init()
  }

  init() {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.isOpen) {
        this.close()
      }
    })

    document.addEventListener('click', (e) => {
      if (this.isOpen && this.container && !this.container.contains(e.target)) {
        this.close()
      }
    })
  }

  show(callback) {
    this.onUrlSubmit = callback
    if (this.isOpen) return

    if (!this.container?.isConnected) this.render()
    document.body.appendChild(this.container)
    
    this.isOpen = true
    
    const container = this.container
    setSurfaceVisible(container, true, { display: 'flex' }).then(completed => {
      if (!completed || !this.isOpen || this.container !== container) return
      this.input?.focus()
      if (this.state.liveServerUrl) {
          this.input.value = this.state.liveServerUrl
          this.input.select()
      }
    })
  }

  close() {
    if (!this.isOpen) return

    this.isOpen = false
    const container = this.container
    return removeSurface(container).then(completed => {
      if (completed && this.container === container) { this.container = null; this.input = null }
    })
  }

  render() {
    this.container = document.createElement('div')
    this.container.className = 'preview-url-popup'
    this.container.setAttribute('role', 'dialog')
    this.container.setAttribute('aria-label', 'Abrir vista previa')
    this.container.innerHTML = `
      <div class="preview-url-popup-header">
        ${icon('globe', 17)}<span>Abrir vista previa</span>
      </div>
      <div class="preview-url-popup-body">
        <input type="text" id="preview-popup-input" class="search-input" aria-label="URL de la vista previa" placeholder="http://localhost:3000">
        <div class="preview-url-popup-hint">Enter para abrir · Esc para cerrar</div>
      </div>
    `

    this.input = this.container.querySelector('#preview-popup-input')
    
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const url = this.input.value.trim()
        if (url) {
          const fullUrl = url.startsWith('http') ? url : `http://${url}`
          if (this.onUrlSubmit) this.onUrlSubmit(fullUrl)
          this.close()
        }
      }
    })
  }
}

export function createPreviewUrlPopup(state) {
  return new PreviewUrlPopup(state)
}
