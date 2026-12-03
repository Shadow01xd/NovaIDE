import { createStartup } from './startup.js'
import { loadStartupDependencies } from './startup-dependencies.js'

const startup = createStartup()
try {
  // Start real work immediately. Optional services never hold this gate.
  const editorReady = loadStartupDependencies()
  await Promise.all([editorReady, import('./main.js'), startup.ready])
  window.__editorInstance?.layout()
  await startup.reveal()
} catch (error) {
  console.error('[Startup] Initialization failed:', error)
  startup.fail(error)
}
