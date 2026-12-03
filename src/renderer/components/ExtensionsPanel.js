// src/renderer/components/ExtensionsPanel.js
// Tienda de Extensiones conectada a VS Code Marketplace vía IPC

const CATEGORIES = [
  { id: 'featured', label: 'Destacadas', query: '', icon: 'sparkles' },
  { id: 'themes', label: 'Temas', query: 'tag:theme', icon: 'palette' },
  { id: 'languages', label: 'Lenguajes', query: 'category:programming languages', icon: 'code' },
  { id: 'snippets', label: 'Snippets', query: 'tag:snippet', icon: 'braces' },
  { id: 'linters', label: 'Linters', query: 'tag:linters', icon: 'search' },
  { id: 'formatters', label: 'Formato', query: 'category:formatters', icon: 'sliders' },
  { id: 'other', label: 'Otras', query: '', icon: 'settings' }
];

import { icon } from '../utils/icons.js';
import { transitionSurfaceGroup } from '../utils/surface-motion.js';

export class ExtensionsPanel {
  constructor(container, state = {}) {
    this.container = container;
    this.state = state;
    
    // Estado interno
    this.currentCategory = 'featured';
    this.currentQuery = '';
    this.selectedExtension = null;
    this.extensions = [];
    this.installedExtensions = new Map(); // Para almacenar { publisher.name -> info }
    this.loading = false;
    this.searchTimeout = null;
    
    // Elementos DOM cache
    this.elements = {};
    
    // Bindings
    this.handleSearch = this.handleSearch.bind(this);
    this.handleCategoryClick = this.handleCategoryClick.bind(this);
    this.handleExtensionClick = this.handleExtensionClick.bind(this);
    this.handleInstallClick = this.handleInstallClick.bind(this);
    this.handleBackClick = this.handleBackClick.bind(this);
    this.handleClearSearch = this.handleClearSearch.bind(this);
    
    // Inicialización
    this.loadInstalledExtensions();
  }

  async loadInstalledExtensions() {
    try {
      const installed = await window.api.marketplaceInstalled();
      this.installedExtensions.clear();
      installed.forEach(ext => {
        this.installedExtensions.set(ext.id, ext); // id is "publisher.name"
      });
      this.updateInstalledCount();
    } catch (e) {
      console.error('Error loading installed extensions:', e);
    }
  }

  mount() {
    this.render();
    this.cacheElements();
    this.attachEventListeners();
    this.loadCategory('featured');
    return this;
  }

  refresh() {
    this.loadInstalledExtensions().then(() => {
      if (this.currentQuery) {
        this.search(this.currentQuery);
      } else {
        this.loadCategory(this.currentCategory);
      }
    });
  }

  render() {
    this.container.innerHTML = `
      <div class="extension-store">
        <div class="store-header">
          <div class="search-container">
            <div class="search-input-wrapper">
              <span class="search-icon">${icon('search', 14)}</span>
              <input 
                type="text" 
                class="search-input" 
                placeholder="Buscar extensiones…"
                aria-label="Buscar extensiones en Marketplace"
                autocomplete="off"
              />
              <button type="button" class="search-clear" style="display: none;" aria-label="Limpiar búsqueda">${icon('close', 12)}</button>
            </div>
            <div class="search-source">
              <span>Visual Studio Marketplace</span>
            </div>
          </div>
        </div>

        <div class="store-layout">
          <div class="store-sidebar">
            <nav class="sidebar-categories" aria-label="Categorías de extensiones">
              ${CATEGORIES.map(cat => `
                <button 
                  class="category-btn ${cat.id === this.currentCategory ? 'active' : ''}" 
                  data-category="${cat.id}"
                  type="button" aria-pressed="${cat.id === this.currentCategory}"
                >
                  <span class="category-icon">${icon(cat.icon, 12)}</span>
                  <span class="category-label">${cat.label}</span>
                </button>
              `).join('')}
              <button type="button" class="category-btn ${this.currentCategory === 'installed' ? 'active' : ''}" data-category="installed" aria-pressed="${this.currentCategory === 'installed'}">
                <span class="category-icon">${icon('extensions', 12)}</span>
                <span class="category-label">Instaladas</span>
                <span class="installed-count">0</span>
              </button>
            </nav>
          </div>

          <div class="store-content">
            <div class="store-list-view" id="list-view">
              <div class="list-header">
                <h2 class="list-title">Destacadas</h2>
                <div class="list-stats">
                  <span class="extension-count"></span>
                </div>
              </div>
              
              <div class="extensions-grid" id="extensions-grid"></div>

              <div class="loading-skeleton" id="loading-skeleton" style="display: none;" role="status" aria-label="Cargando extensiones">
                ${Array.from({ length: 4 }, () => '<div class="extension-skeleton-row" aria-hidden="true"><span></span><div><i></i><i></i><i></i></div></div>').join('')}
              </div>

              <div class="empty-state" id="empty-state" style="display: none;">
                <div class="empty-icon">${icon('search', 28)}</div>
                <h3>Sin resultados</h3>
                <p class="empty-message"></p>
                <button type="button" class="store-btn empty-reset">Limpiar búsqueda</button>
              </div>
            </div>

            <div class="store-detail-view" id="detail-view" style="display: none;">
              <div class="detail-header">
                <button type="button" class="back-btn">${icon('chevronRight', 14)} Volver</button>
              </div>
              <div class="detail-content" id="detail-content"></div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  cacheElements() {
    this.elements = {
      searchInput: this.container.querySelector('.search-input'),
      searchClear: this.container.querySelector('.search-clear'),
      extensionsGrid: this.container.querySelector('#extensions-grid'),
      loadingSkeleton: this.container.querySelector('#loading-skeleton'),
      emptyState: this.container.querySelector('#empty-state'),
      listView: this.container.querySelector('#list-view'),
      detailView: this.container.querySelector('#detail-view'),
      detailContent: this.container.querySelector('#detail-content'),
      listTitle: this.container.querySelector('.list-title'),
      extensionCount: this.container.querySelector('.extension-count'),
      installedCount: this.container.querySelector('.installed-count'),
      emptyMessage: this.container.querySelector('.empty-message'),
      emptyTitle: this.container.querySelector('.empty-state h3'),
      emptyReset: this.container.querySelector('.empty-reset'),
      backBtn: this.container.querySelector('.back-btn'),
      categoryButtons: this.container.querySelectorAll('.category-btn')
    };
  }

  attachEventListeners() {
    if (this.elements.searchInput) this.elements.searchInput.addEventListener('input', (e) => this.handleSearch(e));
    if (this.elements.searchClear) this.elements.searchClear.addEventListener('click', () => this.handleClearSearch());
    this.elements.emptyReset?.addEventListener('click', () => {
      if (this.elements.emptyState.dataset.mode === 'error') {
        if (this.currentQuery) this.search(this.currentQuery);
        else this.loadCategory(this.currentCategory);
      } else if (this.currentQuery) this.handleClearSearch();
      else this.loadCategory('featured');
    });
    
    this.elements.categoryButtons.forEach(btn => {
      btn.addEventListener('click', (e) => this.handleCategoryClick(e));
    });
    
    if (this.elements.backBtn) this.elements.backBtn.addEventListener('click', () => this.handleBackClick());
    
    if (this.elements.extensionsGrid) {
        this.elements.extensionsGrid.addEventListener('click', (e) => this.handleExtensionClick(e));
        this.elements.extensionsGrid.addEventListener('click', (e) => this.handleInstallClick(e));
        this.elements.extensionsGrid.addEventListener('keydown', (e) => {
          if (e.target.classList.contains('extension-card') && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            this.handleExtensionClick(e);
          }
        });
    }
  }

  handleSearch(event) {
    const query = event.target.value.trim();
    if (this.elements.searchClear) this.elements.searchClear.style.display = query ? 'block' : 'none';
    
    clearTimeout(this.searchTimeout);
    this.searchTimeout = setTimeout(() => {
      if (query) {
        this.search(query);
      } else {
        this.loadCategory(this.currentCategory);
      }
    }, 500);
    
    this.currentQuery = query;
  }

  handleClearSearch() {
    clearTimeout(this.searchTimeout);
    this.elements.searchInput.value = '';
    if (this.elements.searchClear) this.elements.searchClear.style.display = 'none';
    this.currentQuery = '';
    this.loadCategory(this.currentCategory);
  }

  handleCategoryClick(event) {
    clearTimeout(this.searchTimeout);
    const btn = event.currentTarget;
    const category = btn.dataset.category;
    
    this.elements.categoryButtons.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    
    if (this.elements.searchInput) this.elements.searchInput.value = '';
    if (this.elements.searchClear) this.elements.searchClear.style.display = 'none';
    this.currentQuery = '';
    
    this.loadCategory(category);
  }

  handleExtensionClick(event) {
    const card = event.target.closest('.extension-card');
    if (!card || event.target.closest('.install-btn')) return;
    
    const extensionId = card.dataset.extensionId;
    const extension = this.extensions.find(ext => ext._id === extensionId);
    if (extension) {
      this.showDetailReal(extension.publisher.publisherName, extension.extensionName);
    }
  }

  handleInstallClick(event) {
    const btn = event.target.closest('.install-btn');
    if (!btn) return;
    
    event.stopPropagation();
    const extensionId = btn.dataset.extensionId;
    let extension = this.extensions.find(ext => ext._id === extensionId);
    
    if (!extension && this.installedExtensions.has(extensionId)) {
        const info = this.installedExtensions.get(extensionId);
        extension = {
            publisher: { publisherName: info.publisher, displayName: info.publisher },
            extensionName: info.name,
            displayName: info.name,
            versions: [{version: info.version}],
            _id: extensionId
        };
    }
    
    if (extension) {
      this.toggleInstall(extension, btn);
    }
  }

  handleBackClick() {
    this.hideDetail();
  }

  async loadCategory(category) {
    this.currentCategory = category;
    this.elements.categoryButtons.forEach(button => {
      button.classList.toggle('active', button.dataset.category === category);
      button.setAttribute('aria-pressed', String(button.dataset.category === category));
    });
    
    if (category === 'installed') {
      this.showInstalled();
      return;
    }
    
    const categoryInfo = CATEGORIES.find(c => c.id === category);
    this.updateListHeader(categoryInfo?.label || 'Extensiones');
    
    await this.search(categoryInfo?.query || '');
  }

  async showInstalled() {
    this.updateListHeader('Instaladas');
    await this.loadInstalledExtensions();
    
    if (this.installedExtensions.size === 0) {
        this.showEmpty('');
        return;
    }

    this.setLoading(true);
    const exts = Array.from(this.installedExtensions.values()).map(info => {
       return {
           _id: info.id,
           publisher: { publisherName: info.publisher, displayName: info.publisher },
           extensionName: info.name,
           displayName: info.name,
           shortDescription: 'Extensión instalada en este equipo',
           versions: [{ version: info.version }],
           statistics: []
       };
    });
    
    this.setLoading(false);
    this.renderExtensions(exts);
  }

  async search(query) {
    this.setLoading(true);
    try {
      const results = await window.api.marketplaceSearch(query);
      const normalized = results.map(ext => {
          ext._id = `${ext.publisher.publisherName}.${ext.extensionName}`;
          return ext;
      });
      this.setLoading(false);
      if (normalized.length === 0) {
        this.showEmpty(query);
      } else {
        this.renderExtensions(normalized);
        if (this.currentCategory !== 'installed') {
           this.updateListHeader(this.currentQuery ? 'Resultados' : (CATEGORIES.find(category => category.id === this.currentCategory)?.label || 'Extensiones'));
        }
      }
    } catch (error) {
      console.error('Marketplace search failed:', error);
      this.setLoading(false);
      this.showError();
    }
  }

  setLoading(isLoading) {
    this.loading = isLoading;
    this.transitionResults(isLoading ? this.elements.loadingSkeleton : this.elements.extensionsGrid);
    if (!isLoading) {
        transitionSurfaceGroup(this, [this.elements.listView, this.elements.detailView], [this.elements.listView], { display: 'flex' });
    }
  }

  showEmpty(query) {
    this.loading = false;
    transitionSurfaceGroup(this, [this.elements.listView, this.elements.detailView], [this.elements.listView], { display: 'flex' });
    this.transitionResults(this.elements.emptyState);
    this.elements.emptyState.dataset.mode = 'empty';
    const installed = this.currentCategory === 'installed';
    this.elements.emptyTitle.textContent = installed ? 'Sin extensiones instaladas' : 'Sin resultados';
    this.elements.emptyMessage.textContent = installed ? 'Explora el catálogo para añadir temas y herramientas a tu IDE.' : query ? `No se encontraron extensiones para «${query}». Prueba otra búsqueda.` : 'No hay extensiones en esta categoría.';
    this.elements.emptyReset.textContent = this.currentQuery ? 'Limpiar búsqueda' : 'Ver destacadas';
    this.updateExtensionCount(0);
  }

  showError() {
    this.showEmpty('');
    this.elements.emptyState.dataset.mode = 'error';
    this.elements.emptyTitle.textContent = 'Marketplace no disponible';
    this.elements.emptyMessage.textContent = 'No se pudo cargar el catálogo. Revisa tu conexión y vuelve a intentarlo.';
    this.elements.emptyReset.textContent = 'Reintentar';
  }

  transitionResults(target) {
    const { listView, extensionsGrid, loadingSkeleton, emptyState } = this.elements;
    return transitionSurfaceGroup(listView, [extensionsGrid, loadingSkeleton, emptyState].filter(Boolean), target ? [target] : [], {
      displayFor: element => element === extensionsGrid ? 'grid' : element === emptyState ? 'flex' : 'block',
    });
  }

  renderExtensions(extensions) {
    this.extensions = extensions;
    if (this.elements.extensionsGrid) {
        this.elements.extensionsGrid.innerHTML = '';
        extensions.forEach(extension => {
          const card = this.createExtensionCard(extension);
          this.elements.extensionsGrid.appendChild(card);
        });
        this.transitionResults(this.elements.extensionsGrid);
    }
    this.updateExtensionCount(extensions.length);
  }

  getStat(extension, name) {
      if (!extension.statistics) return 0;
      const stat = extension.statistics.find(s => s.statisticName === name);
      return stat ? stat.value : 0;
  }

  async showDetailReal(publisher, name) {
      this.setLoading(true);
      try {
          const extension = await window.api.marketplaceDetails(publisher, name);
          extension._id = `${extension.publisher.publisherName}.${extension.extensionName}`;
          this.setLoading(false);
          this.showDetail(extension);
      } catch (e) {
          this.setLoading(false);
          this.toast('No se pudieron cargar los detalles. Vuelve a intentarlo.', true);
      }
  }

  createExtensionCard(extension) {
    const id = extension._id;
    const isInstalled = this.installedExtensions.has(id);
    
    let iconUrl = '';
    const iconVersion = extension.versions?.[0];
    if (iconVersion && iconVersion.files) {
        const iconFile = iconVersion.files.find(f => f.assetType === 'Microsoft.VisualStudio.Services.Icons.Default');
        if (iconFile) iconUrl = iconFile.source;
    }

    const card = document.createElement('div');
    card.className = `extension-card ${isInstalled ? 'installed' : ''}`;
    card.dataset.extensionId = id;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', `Ver detalles de ${extension.displayName}`);
    
    const downloads = this.getStat(extension, 'install');
    const rating = this.getStat(extension, 'averagerating');
    
    card.innerHTML = `
      <div class="card-icon">
        ${icon('extensions', 22)}
        ${iconUrl ? `<img src="${this.escape(iconUrl)}" alt="" loading="lazy">` : ''}
      </div>
      <div class="card-content">
        <div class="card-header">
          <h3 class="card-name">${this.escape(extension.displayName)}</h3>
          <div class="card-author">${this.escape(extension.publisher.displayName || extension.publisher.publisherName)}</div>
        </div>
        <p class="card-description">${this.escape(extension.shortDescription || '')}</p>
        <div class="card-footer">
          <div class="card-stats">
            ${extension.statistics?.some(stat => stat.statisticName === 'install') ? `<span class="stat-item" title="Instalaciones">
              <span class="stat-icon">${icon('download', 11)}</span>
              <span class="stat-value">${this.fmtNum(downloads)}</span>
            </span>` : ''}
            ${rating ? `<span class="stat-item" title="Valoración">
              <span class="stat-icon">${icon('star', 11)}</span>
              <span class="stat-value">${rating.toFixed(1)}</span>
            </span>` : ''}
          </div>
          <button type="button" class="install-btn ${isInstalled ? 'installed' : ''}" data-extension-id="${this.escape(id)}" aria-label="${isInstalled ? 'Desinstalar' : 'Instalar'} ${this.escape(extension.displayName)}">
            ${isInstalled ? 'Desinstalar' : 'Instalar'}
          </button>
        </div>
      </div>
    `;
    card.querySelector('img')?.addEventListener('error', event => event.target.remove());
    
    return card;
  }

  showDetail(extension) {
    this.selectedExtension = extension;
    const id = extension._id;
    const isInstalled = this.installedExtensions.has(id);
    
    let iconUrl = '';
    const iconVersion = extension.versions?.[0];
    const versionStr = iconVersion ? iconVersion.version : '?';
    if (iconVersion && iconVersion.files) {
        const iconFile = iconVersion.files.find(f => f.assetType === 'Microsoft.VisualStudio.Services.Icons.Default');
        if (iconFile) iconUrl = iconFile.source;
    }

    const downloads = this.getStat(extension, 'install');
    const rating = this.getStat(extension, 'averagerating');

    this.elements.detailContent.innerHTML = `
      <div class="detail-hero">
        <div class="detail-icon">
          ${icon('extensions', 26)}
          ${iconUrl ? `<img src="${this.escape(iconUrl)}" alt="">` : ''}
        </div>
        <div class="detail-info">
          <h1 class="detail-name">${this.escape(extension.displayName)}</h1>
          <div class="detail-meta">
            <span class="detail-author">${this.escape(extension.publisher.displayName || extension.publisher.publisherName)}</span>
            <span class="detail-separator"></span>
            <span class="detail-version">v${this.escape(versionStr)}</span>
            <span class="detail-separator"></span>
            ${rating ? `<span class="detail-rating">${icon('star', 12)} ${rating.toFixed(1)}</span>` : ''}
            <span class="detail-separator"></span>
            ${extension.statistics?.some(stat => stat.statisticName === 'install') ? `<span class="detail-downloads">${this.fmtNum(downloads)} instalaciones</span>` : ''}
          </div>
        </div>
      </div>
      
      <div class="detail-actions">
        <button type="button" class="detail-install-btn ${isInstalled ? 'installed' : ''}" data-extension-id="${this.escape(id)}">
          ${isInstalled ? 'Desinstalar' : 'Instalar extensión'}
        </button>
      </div>
      
      <div class="detail-description">
        <p>${this.escape(extension.shortDescription || '')}</p>
      </div>
      
      ${extension.readmeContent ? `
        <div class="detail-readme">
          <h2>Descripción</h2>
          <div class="readme-content">
            ${extension.readmeContent}
          </div>
        </div>
      ` : ''}
    `;
    this.elements.detailContent.querySelector('img')?.addEventListener('error', event => event.target.remove());
    
    const installBtn = this.elements.detailContent.querySelector('.detail-install-btn');
    installBtn.addEventListener('click', () => {
      this.toggleInstall(extension, installBtn);
    });
    
    transitionSurfaceGroup(this, [this.elements.listView, this.elements.detailView], [this.elements.detailView], { display: 'flex' });
  }

  hideDetail() {
    transitionSurfaceGroup(this, [this.elements.listView, this.elements.detailView], [this.elements.listView], { display: 'flex' });
    this.selectedExtension = null;
  }

  async toggleInstall(extension, button) {
    const id = extension._id;
    const isInstalling = button.disabled;
    if (isInstalling) return;
    
    if (this.installedExtensions.has(id)) {
      // Uninstall
      button.textContent = 'Desinstalando…';
      button.disabled = true;
      
      try {
        await window.api.marketplaceUninstall(extension.publisher.publisherName, extension.extensionName);
        this.installedExtensions.delete(id);
        this.updateInstalledCount();
        
        button.className = 'store-btn store-btn--install install-btn detail-install-btn';
        button.textContent = 'Instalar';
        button.disabled = false;
        
        const card = this.container.querySelector(`[data-extension-id="${id}"]`);
        if (card) {
          card.classList.remove('installed');
          const cardBtn = card.querySelector('.install-btn');
          if (cardBtn) {
            cardBtn.className = 'store-btn store-btn--install install-btn';
            cardBtn.textContent = 'Instalar';
          }
        }
        
        this.toast(`${extension.displayName}: extensión desinstalada`);
        
        // Refrescar si estamos en "installed"
        if (this.currentCategory === 'installed') this.showInstalled();
        
        // REFRESCAR TODOS LOS MANAGERS
        if (window.__themeManager) window.__themeManager.refreshExtensions();
        if (window.__snippetManager) window.__snippetManager.refresh();
        if (window.__iconThemeManager) window.__iconThemeManager.init(); // Reload icons
        
      } catch (error) {
        console.error(error);
        button.textContent = 'Desinstalar';
        button.disabled = false;
        this.toast(`No se pudo desinstalar: ${error.message}`, true);
      }
      
    } else {
      // Install
      button.textContent = 'Instalando…';
      button.disabled = true;
      
      try {
        const version = extension.versions?.[0]?.version;
        const meta = await window.api.marketplaceInstall(extension.publisher.publisherName, extension.extensionName, version);
        
        this.installedExtensions.set(id, meta);
        this.updateInstalledCount();
        
        button.className = 'store-btn store-btn--uninstall installed install-btn detail-install-btn';
        button.textContent = 'Desinstalar';
        button.disabled = false;
        
        const card = this.container.querySelector(`[data-extension-id="${id}"]`);
        if (card) {
          card.classList.add('installed');
          const cardBtn = card.querySelector('.install-btn');
          if (cardBtn) {
            cardBtn.className = 'store-btn store-btn--uninstall installed install-btn';
            cardBtn.textContent = 'Desinstalar';
          }
        }
        
        this.toast(`${extension.displayName}: extensión instalada`);
        
        // REFRESCAR TODOS LOS MANAGERS
        if (window.__themeManager) window.__themeManager.refreshExtensions();
        if (window.__snippetManager) window.__snippetManager.refresh();
        if (window.__iconThemeManager) window.__iconThemeManager.init(); // Reload icons
      } catch (error) {
        console.error(error);
        button.textContent = 'Instalar';
        button.disabled = false;
        this.toast(`No se pudo instalar: ${error.message}`, true);
      }
    }
  }

  updateListHeader(title) {
    this.elements.listTitle.textContent = title;
  }

  updateExtensionCount(count) {
    this.elements.extensionCount.textContent = `${count} ${count === 1 ? 'extensión' : 'extensiones'}`;
  }

  updateInstalledCount() {
    if (this.elements.installedCount) {
      this.elements.installedCount.textContent = this.installedExtensions.size;
    }
  }

  escape(str) {
      if (!str) return '';
      return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  truncate(str, length) {
      if (!str) return '';
      if (str.length <= length) return str;
      return str.substring(0, length) + '...';
  }

  fmtNum(n) {
      if (n >= 1000000) return (n/1000000).toFixed(1)+'M';
      if (n >= 1000) return (n/1000).toFixed(1)+'K';
      return String(n);
  }

  toast(msg, isErr = false) {
      const existing = document.querySelector('.ide-toast');
      if (existing) existing.remove();
      const el = document.createElement('div');
      el.className = `ide-toast${isErr ? ' ide-toast--error' : ''}`;
      el.textContent = msg;
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 3500);
  }
}

export function createExtensionsPanel(container, state) {
    const panel = new ExtensionsPanel(container, state);
    return panel.mount();
}
