const MONACO_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.45.0/min/vs'
const DEPENDENCY_TIMEOUT = 15000
let startupPromise = null

function dependencyError(message, cause) {
  return new Error(message, cause ? { cause } : undefined)
}

function loadResource(tag, url, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const element = document.createElement(tag)
    let settled = false
    let timeout = null
    const finish = error => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
      element.onload = null
      element.onerror = null
      if (error) {
        element.remove()
        reject(error)
      } else resolve(element)
    }
    const abort = () => finish(dependencyError(`Se canceló la descarga de ${url}.`))
    if (tag === 'script') {
      element.src = url
      element.async = true
    } else {
      element.rel = 'stylesheet'
      element.href = url
      if (url.startsWith(MONACO_BASE)) element.dataset.name = 'vs/editor/editor.main'
    }
    element.dataset.startupDependency = 'true'
    element.onload = () => finish()
    element.onerror = () => finish(dependencyError(`No se pudo descargar ${url}.`))
    timeout = setTimeout(() => finish(dependencyError(`La descarga de ${url} no respondió.`)), DEPENDENCY_TIMEOUT)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    else document.head.appendChild(element)
  })
}

function requireModule(moduleId, { signal } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timeout = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
      if (error) {
        // AMD creates its own script elements. Remove a failed download too.
        for (const script of document.querySelectorAll('script[src]')) {
          const moduleUrl = moduleId === 'vs/editor/editor.main' ? `${MONACO_BASE}/editor/editor.main.js` : moduleId
          if (script.src === moduleUrl) script.remove()
        }
        reject(dependencyError(`No se pudo cargar ${moduleId}.`, error))
      } else resolve(value)
    }
    const abort = () => finish(new Error('Se canceló la descarga'))
    timeout = setTimeout(() => finish(new Error('Tiempo de descarga agotado')), DEPENDENCY_TIMEOUT)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) {
      abort()
      return
    }
    try {
      window.require([moduleId], value => finish(null, value), error => finish(error || new Error('Error del cargador AMD')))
    } catch (error) {
      finish(error)
    }
  })
}

function boundedMonaco(promise, controller) {
  let timeout
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort()
      reject(dependencyError('No se pudo cargar el editor. Comprueba la conexión y vuelve a intentarlo.'))
    }, DEPENDENCY_TIMEOUT)
  })
  return Promise.race([promise, deadline]).then(value => {
    clearTimeout(timeout)
    return value
  }, error => {
    clearTimeout(timeout)
    controller.abort()
    throw error
  })
}

async function loadTerminalLibrary(loader, url, globalName, exportName) {
  // xterm uses UMD. Once Monaco installs define.amd, loading it as a plain
  // script would register an anonymous AMD module instead of its window API.
  await loader.catch(() => {})
  if (typeof window.require === 'function' && window.define?.amd) {
    const exports = await requireModule(url)
    window[globalName] = exportName ? (exports?.[exportName] || exports) : exports
  } else {
    await loadResource('script', url)
  }
  if (!window[globalName]) throw dependencyError(`No se pudo inicializar ${globalName}.`)
}

export function loadStartupDependencies() {
  if (startupPromise) return startupPromise

  const controller = new AbortController()
  const stylesheet = loadResource('link', `${MONACO_BASE}/editor/editor.main.min.css`, { signal: controller.signal })
  const loader = loadResource('script', `${MONACO_BASE}/loader.min.js`, { signal: controller.signal })
  const editor = loader.then(() => {
    if (typeof window.require?.config !== 'function') throw dependencyError('El cargador del editor no está disponible.')
    window.require.config({ paths: { vs: MONACO_BASE } })
    return requireModule('vs/editor/editor.main', { signal: controller.signal })
  }).then(() => {
    if (typeof window.monaco?.editor?.create !== 'function') throw dependencyError('El editor no está disponible.')
    return window.monaco
  })

  startupPromise = boundedMonaco(Promise.all([editor, stylesheet]).then(([monaco]) => monaco), controller)
  window.monacoReady = startupPromise
  // Initialization of the renderer can attach its await after a fast failure.
  // Keep the original rejecting promise available, with an early error handler.
  window.monacoReady.catch(() => {})

  const terminalStylesheet = loadResource('link', 'https://unpkg.com/xterm@5.3.0/css/xterm.css')
  const terminal = loadTerminalLibrary(loader, 'https://unpkg.com/xterm@5.3.0/lib/xterm.js', 'Terminal', 'Terminal')
    .then(() => Promise.all([
      loadTerminalLibrary(loader, 'https://unpkg.com/xterm-addon-fit@0.8.0/lib/xterm-addon-fit.js', 'FitAddon'),
      loadTerminalLibrary(loader, 'https://unpkg.com/xterm-addon-web-links@0.9.0/lib/xterm-addon-web-links.js', 'WebLinksAddon'),
    ]))
  window.terminalReady = Promise.all([terminal, terminalStylesheet]).then(() => window.Terminal)
  window.terminalReady.catch(error => console.warn('[Startup] Terminal no disponible:', error))

  // highlight.js publishes hljs directly and can load independently of AMD.
  Promise.all([
    loadResource('script', 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js'),
    loadResource('link', 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css'),
  ]).catch(error => console.warn('[Startup] Resaltado opcional no disponible:', error))

  return startupPromise
}
