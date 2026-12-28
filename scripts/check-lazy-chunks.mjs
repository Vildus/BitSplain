/**
 * Verify the lazy-codec bundle boundary.
 *
 * Run after `vite build --manifest --sourcemap` (npm run check:chunks).
 * The check walks STATIC imports from the loader and workbench entries
 * — the code the browser must fetch before a codec is opened — and
 * fails if an Opus/VP9 decoder module is in that graph. It also checks
 * that the dynamic entries actually contain the decoder code, so a
 * broken empty chunk cannot pass by making the forbidden list vanish.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dist = new URL('../dist/', import.meta.url).pathname
const manifestPath = join(dist, '.vite/manifest.json')
if (!existsSync(manifestPath)) {
  console.error('missing dist/.vite/manifest.json — run: vite build --manifest --sourcemap')
  process.exit(1)
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

const OPUS_DECODER = /\/src\/lib\/opus\/(?!config\.ts$)/
const VP9_ALLOWED_IN_CORE = new Set([
  '/src/lib/vp9/peek.ts',
  '/src/lib/vp9/superframe.ts',
  '/src/lib/vp9/names.ts',
  '/src/lib/vp9/constants.ts',
])
const VP9_MODULE = /\/src\/lib\/vp9\/([^/]+)$/

function sourcesOf(entry) {
  const mapPath = join(dist, `${entry.file}.map`)
  if (!existsSync(mapPath)) return []
  const map = JSON.parse(readFileSync(mapPath, 'utf8'))
  return map.sources.map((source) => source.replace(/^(\.\.\/)+/, '/'))
}

function staticClosure(rootKeys) {
  const seen = new Set()
  const visit = (key) => {
    if (seen.has(key)) return
    const entry = manifest[key]
    if (!entry) return
    seen.add(key)
    for (const imported of entry.imports ?? []) visit(imported)
  }
  for (const key of rootKeys) visit(key)
  return seen
}

const rootKeys = Object.entries(manifest)
  .filter(
    ([, entry]) =>
      entry.isEntry ||
      entry.src === 'src/views/LoaderView.vue' ||
      entry.src === 'src/views/WorkbenchView.vue' ||
      entry.name === 'WorkbenchView',
  )
  .map(([key]) => key)

const initial = staticClosure(rootKeys)
const violations = []
for (const key of initial) {
  const entry = manifest[key]
  for (const source of sourcesOf(entry)) {
    if (OPUS_DECODER.test(source)) violations.push(`${entry.file}: ${source}`)
    const vp9 = VP9_MODULE.exec(source)
    if (vp9 && !VP9_ALLOWED_IN_CORE.has(source)) violations.push(`${entry.file}: ${source}`)
  }
}

const requiredDynamic = [
  'src/lib/opus/opus-codec-entry.ts',
  'src/lib/vp9/vp9-codec-entry.ts',
  'src/components/OpusSidebar.vue',
  'src/components/panels/OpusAudioPanel.vue',
  'src/components/panels/CeltPanel.vue',
  'src/components/panels/SilkPanel.vue',
  'src/components/panels/OpusEcPanel.vue',
  'src/components/panels/Vp9VideoPanel.vue',
  'src/components/panels/Vp9ModesPanel.vue',
  'src/components/panels/Vp9DctPanel.vue',
  'src/components/panels/Vp9EcPanel.vue',
  'src/components/panels/Vp9MotionPanel.vue',
  'src/components/panels/Vp9PlaybackPanel.vue',
]
const missing = requiredDynamic.filter((key) => !manifest[key]?.isDynamicEntry)
if (missing.length > 0) {
  violations.push(`missing dynamic entries: ${missing.join(', ')}`)
}

// The decoder entries must actually contain their decoder, not just a
// thin shell that happens to be dynamically imported.
const decoderProof = [
  ['src/lib/opus/opus-codec-entry.ts', /\/src\/lib\/opus\/decode-pcm\.ts$/],
  ['src/lib/vp9/vp9-codec-entry.ts', /\/src\/lib\/vp9\/video-frame\.ts$/],
]
for (const [key, pattern] of decoderProof) {
  const entry = manifest[key]
  if (!entry) continue
  const closure = staticClosure([key])
  const found = [...closure].some((child) =>
    sourcesOf(manifest[child]).some((source) => pattern.test(source)),
  )
  if (!found) violations.push(`${key}: its static chunk graph has no ${pattern}`)
}

if (violations.length > 0) {
  console.error('lazy codec boundary violated:\n  ' + violations.join('\n  '))
  process.exit(1)
}
console.log(
  `lazy codec boundary OK — ${initial.size} static chunks checked, ` +
    `${requiredDynamic.length} Opus/VP9 dynamic entries present`,
)
