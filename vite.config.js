import { defineConfig } from 'vite'
export default defineConfig({
  base: './',
  build: {
    // Electron 28 ships Chromium 120, including native top-level await.
    target: 'chrome120',
    outDir: 'dist/renderer',
    rollupOptions: { input: 'index.html' },
  },
  optimizeDeps: {
    esbuildOptions: { define: { global: 'globalThis' } },
  },
})
