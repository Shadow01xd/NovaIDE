import { createThemeSelector } from './ThemeSelector.js'
import { icon } from '../utils/icons.js'
import { setSurfaceVisible, removeSurface } from '../utils/surface-motion.js'

export class ThemeSelectorPopup {
  constructor(themeManager) {
    this.themeManager = themeManager
    this.isOpen = false
    this.popupElement = null
    this.selector = null
    this.triggerElement = null
    
    this.init()
  }

  init() {
    document.addEventListener('openThemeSelector', (e) => {
      this.triggerElement = e.detail.target
      this.toggle()
    })

    document.addEventListener('click', (e) => {
      if (this.isOpen && !this.popupElement?.contains(e.target) && e.target !== this.triggerElement) {
        this.close()
      }
    })

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.isOpen) {
        this.close()
      }
    })
  }

  toggle() {
    if (this.isOpen) {
      this.close()
    } else {
      this.open()
    }
  }

  open() {
    if (this.isOpen) return

    if (!this.popupElement?.isConnected) this.createPopup()
    
    this.positionPopup()
    
    document.body.appendChild(this.popupElement)
    this.isOpen = true
    const popup = this.popupElement
    setSurfaceVisible(popup, true, { display: 'block' }).then(completed => {
      if (completed && this.isOpen && this.popupElement === popup) this.selector?.triggerElement?.focus()
    })
  }

  close() {
    if (!this.isOpen) return

    this.isOpen = false
    const popup = this.popupElement
    return removeSurface(popup).then(completed => {
      if (completed && this.popupElement === popup) { this.popupElement = null; this.selector = null }
    })
  }

  createPopup() {
    this.popupElement = document.createElement('div')
    this.popupElement.className = 'theme-selector-popup'
    this.popupElement.innerHTML = `
      <div class="theme-selector-popup-content">
        <div class="theme-selector-popup-header">
          <span class="theme-selector-popup-title">${icon('palette', 16)} Apariencia</span>
          <button type="button" class="theme-selector-popup-close" id="theme-popup-close" title="Cerrar (Escape)" aria-label="Cerrar selector de temas">${icon('close', 14)}</button>
        </div>
        <div class="theme-selector-popup-body">
          <!-- El selector se creará aquí -->
        </div>
      </div>
    `

    const container = this.popupElement.querySelector('.theme-selector-popup-body')
    this.selector = createThemeSelector(this.themeManager, container)
    
    this.popupElement.querySelector('#theme-popup-close').addEventListener('click', () => {
      this.close()
    })
  }

  positionPopup() {
    if (!this.triggerElement) return

    const rect = this.triggerElement.getBoundingClientRect()
    const popupWidth = 320 
    const popupHeight = 400 
    
    let left = rect.left + rect.width / 2 - popupWidth / 2
    let top = rect.top - popupHeight - 10 
    
    if (left < 10) left = 10
    if (left + popupWidth > window.innerWidth - 10) {
      left = window.innerWidth - popupWidth - 10
    }
    
    if (top < 10) {
      top = rect.bottom + 10
    }
    
    this.popupElement.style.position = 'fixed'
    this.popupElement.style.left = `${left}px`
    this.popupElement.style.top = `${top}px`
    this.popupElement.style.zIndex = '10000'
  }

  destroy() {
    this.close()
  }
}

export function createThemeSelectorPopup(themeManager) {
  return new ThemeSelectorPopup(themeManager)
}
