import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { defineConfig, type Plugin, type PreviewServer, type ViteDevServer } from 'vite'

/**
 * Serve public/samples/ raw — WITHOUT vite's static middleware.
 *
 * The static layer (sirv) marks `.br`/`.gz` responses with
 * `Content-Encoding: br/gzip` (vitejs/vite#12266), and the browser then
 * transparently decompresses them: fetch() would deliver the sample's
 * *content* instead of the sample itself. Production hosts serve these
 * files raw (GitHub Pages: `application/gzip`, no encoding), so this
 * plugin makes dev and preview behave exactly like production.
 */
function serveSamplesRaw(): Plugin {
  const handler = (root: string) => (req: never, res: never, next: () => void) => {
    const request = req as unknown as { url?: string; method?: string }
    const response = res as unknown as {
      writeHead: (status: number, headers: Record<string, string | number>) => void
      end: (data: Uint8Array) => void
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return next()
    const match = /^\/samples\/([^/?#]+)$/.exec(request.url ?? '')
    if (!match) return next()
    const samplesDir = resolve(root, 'samples')
    const filePath = resolve(samplesDir, decodeURIComponent(match[1]!))
    if (!filePath.startsWith(samplesDir + '/')) return next() // path traversal guard
    try {
      if (!statSync(filePath).isFile()) return next()
    } catch {
      return next()
    }
    const data = readFileSync(filePath)
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'no-cache',
    })
    response.end(data)
  }

  return {
    name: 'serve-samples-raw',
    configureServer(server: ViteDevServer) {
      // Runs before vite's own static middleware, so /samples/* never
      // reaches sirv.
      server.middlewares.use(
        handler(server.config.publicDir) as never,
      )
    },
    configurePreviewServer(server: PreviewServer) {
      server.middlewares.use(
        handler(server.config.publicDir) as never,
      )
    },
  }
}

export default defineConfig({
  plugins: [serveSamplesRaw(), vue(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
})
