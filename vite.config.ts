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
      // Split v3 cache fixture (summary.msgpack + round-N.msgpack) for the
      // cache_read_summary/cache_read_round mock path.
      const mFix = req.url?.match(/^\/(summary|round-\d+)\.msgpack$/)
      if (mFix) {
        const fs = require('node:fs')
        const p = require('node:path').join(process.env.CS2_FIXTURE_DIR || '/tmp/mir-v3', mFix[1] + '.msgpack')
        if (fs.existsSync(p)) {
          res.setHeader('Content-Type', 'application/octet-stream')
          fs.createReadStream(p).pipe(res)
          return
        }
      }
      // POST /__save-shot?name=x.png — test-page screenshot capture
      if (req.url?.startsWith('/__save-shot') && req.method === 'POST') {
        const fs = require('node:fs')
        const path = require('node:path')
        const name = (req.url.split('name=')[1] || 'shot.png').replace(/[^\w.-]/g, '')
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const out = path.join('/tmp/shots', name)
          fs.mkdirSync('/tmp/shots', { recursive: true })
          const body = Buffer.concat(chunks).toString('utf8')
          const b64 = body.includes('base64,') ? body.split('base64,')[1] : body
          fs.writeFileSync(out, Buffer.from(b64, 'base64'))
          res.writeHead(200, { 'Content-Type': 'text/plain' })
          res.end('saved ' + out)
        })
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
