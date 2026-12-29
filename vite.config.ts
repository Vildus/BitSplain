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

/** Codec chunk groups. The dynamic imports in lazy-codecs.ts and
 *  lazyPanel() keep these out of the startup graph; manualChunks only
 *  consolidates each format's many small modules into one decoder file
 *  and one UI file. */
const OPUS_UI = [
  '/src/components/OpusSidebar.vue',
  '/src/components/panels/OpusAudioPanel.vue',
  '/src/components/panels/CeltPanel.vue',
  '/src/components/panels/SilkPanel.vue',
  '/src/components/panels/OpusEcPanel.vue',
]
const VP9_CORE_METADATA = new Set(['peek.ts', 'superframe.ts'])
const VP9_UI_HELPERS = new Set(['colors.ts', 'pipeline-views.ts', 'ec-replay.ts'])
/** AV1 modules the container parsers and step inspector need before
 *  the decoder chunk loads. The sequence-header parser is metadata
 *  (MP4/MKV read dimensions and frame-id widths from it), and the
 *  symbol field-name table is the step log's display vocabulary. */
const AV1_CORE_METADATA = new Set([
  'config.ts',
  'obu.ts',
  'peek.ts',
  'sequence-header.ts',
  'field-names.ts',
  'labels.ts',
])
/** AV1 presentation helpers that belong to the UI chunk, never the
 *  decoder (YUV→RGBA is a canvas concern, not a decode step). */
const AV1_UI_HELPERS = new Set(['display.ts'])
/** Shared UI components the codec panels import. They belong to a
 *  Workbench-side shared chunk, not to whichever codec happened to
 *  import them first (otherwise a format UI chunk absorbs the whole
 *  app) and not to the loader's core (otherwise the initial route
 *  downloads the workbench's canvas stack). */
const WORKBENCH_SHARED_COMPONENTS = [
  '/src/components/PixelCanvas.vue',
  '/src/components/ZoomableCanvas.vue',
  '/src/components/AutoFollowChip.vue',
  '/src/components/SubstepScrubber.vue',
  '/src/components/RgbaThumb.vue',
  '/src/components/panels/MdctOverlapInspector.vue',
]

interface ChunkMeta {
  getModuleInfo(id: string): { importedIds: readonly string[] } | null
}

/** The modules reachable by STATIC imports from the registry/store
 *  roots. This is the loader's core: the decoder registry, the stores,
 *  and every non-lazy format. Computing it from the module graph keeps
 *  Workbench-only helpers (step descriptions, spectra, replay views)
 *  out of the loader, while preventing Rollup from assigning a shared
 *  core module to a codec UI chunk. */
const CORE_ROOTS = [
  fileURLToPath(new URL('./src/stores/file-store.ts', import.meta.url)),
  fileURLToPath(new URL('./src/formats/registry.ts', import.meta.url)),
  fileURLToPath(new URL('./src/formats/lazy-codecs.ts', import.meta.url)),
  fileURLToPath(new URL('./src/samples.ts', import.meta.url)),
]
let coreModules: Set<string> | null = null
function coreGraph(meta: ChunkMeta): Set<string> {
  if (coreModules) return coreModules
  const seen = new Set<string>()
  const stack = [...CORE_ROOTS]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    const info = meta.getModuleInfo(id)
    if (!info) continue
    seen.add(id)
    for (const imported of info.importedIds ?? []) {
      if (!seen.has(imported)) stack.push(imported)
    }
  }
  coreModules = seen
  return seen
}

function codecChunks(id: string, meta: ChunkMeta): string | undefined {
  const path = id.replace(/\\/g, '/').split('?')[0]!

  if (OPUS_UI.some((suffix) => path.endsWith(suffix))) return 'opus-ui'
  if (/\/src\/components\/panels\/Vp9[^/]*\.vue$/.test(path)) return 'vp9-ui'
  if (/\/src\/components\/panels\/Av1[^/]*\.vue$/.test(path)) return 'av1-ui'
  if (WORKBENCH_SHARED_COMPONENTS.some((suffix) => path.endsWith(suffix))) {
    return 'workbench-shared'
  }

  // Tiny metadata shared by a decoder and the Workbench UI. Keep it in
  // the core so it belongs to neither codec's chunk (and each codec
  // stays exactly one decoder + one UI file).
  if (path.endsWith('/src/lib/opus/config.ts')) return 'core'
  if (path.endsWith('/src/lib/vp9/names.ts')) return 'core'

  if (path.includes('/src/lib/opus/')) return 'opus-decoder'
  if (path.includes('/src/lib/av1/')) {
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (AV1_CORE_METADATA.has(name)) return 'core'
    if (AV1_UI_HELPERS.has(name)) return 'av1-ui'
    return 'av1-decoder'
  }
  if (path.includes('/src/lib/vp9/')) {
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (VP9_CORE_METADATA.has(name)) return 'core'
    if (VP9_UI_HELPERS.has(name)) return 'vp9-ui'
    return 'vp9-decoder'
  }

  if (coreGraph(meta).has(id)) return 'core'
  // The stores are shared by the loader, workbench and codec panels;
  // they must never fall into a codec UI chunk.
  if (path.includes('/src/stores/') || path.includes('/src/formats/')) return 'core'

  // A lib module the loader does not need (panel-only replay/spectrum/
  // waveform helpers). Keep it on the Workbench side so a codec UI
  // chunk cannot absorb it, and the loader does not download it.
  if (path.includes('/src/lib/')) return 'workbench-shared'
  return undefined
}

export default defineConfig({
  plugins: [serveSamplesRaw(), vue(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: codecChunks,
      },
    },
  },
})
