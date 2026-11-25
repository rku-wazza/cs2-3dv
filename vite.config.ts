import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Dev-only fixture server: the ?mocktauri=1 harness fetches the real cache
// blob from /cache-test.bin. Served via middleware so it NEVER lands in the
// bundled app (publicDir copies everything into the build output).
const devFixtures = () => ({
  name: 'dev-fixtures',
  configureServer(server: import('vite').ViteDevServer) {
    server.middlewares.use((req, res, next) => {
      if (req.url?.startsWith('/cache-test.bin')) {
        const fs = require('node:fs')
        res.setHeader('Content-Type', 'application/octet-stream')
        fs.createReadStream('dev-fixtures/cache-test.bin').pipe(res)
        return
      }
      next()
    })
  },
})

export default defineConfig({
  plugins: [react(), devFixtures()],
  publicDir: 'assets',
  build: {
    outDir: 'build/web',
    emptyOutDir: true,
  },
})
