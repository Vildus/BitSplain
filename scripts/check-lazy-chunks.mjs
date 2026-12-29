/**
 * Verify the lazy-codec bundle boundary and consolidation.
 *
 * Run after `vite build --manifest --sourcemap` (npm run check:chunks).
 * The check walks STATIC imports from the loader and workbench entries
 * — the code the browser must fetch before a codec is opened — and
 * fails if an Opus/VP9 decoder or format-UI module is in that graph.
 * It also asserts that each codec ships as exactly one decoder chunk
 * and one UI chunk, and that those chunks really contain the modules
 * they are supposed to.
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
])
const AV1_ALLOWED_IN_CORE = new Set([
  '/src/lib/av1/config.ts',
  '/src/lib/av1/obu.ts',
  '/src/lib/av1/peek.ts',
  '/src/lib/av1/sequence-header.ts',
  '/src/lib/av1/field-names.ts',
  '/src/lib/av1/labels.ts',
])
const AV1_UI_HELPERS = new Set(['/src/lib/av1/display.ts'])
const VP9_UI_HELPERS = new Set([
  '/src/lib/vp9/colors.ts',
  '/src/lib/vp9/pipeline-views.ts',
  '/src/lib/vp9/ec-replay.ts',
])
const VP9_MODULE = /\/src\/lib\/vp9\/([^/]+)$/
const AV1_MODULE = /\/src\/lib\/av1\/([^/]+)$/
const OPUS_UI = [
  /\/src\/components\/OpusSidebar\.vue$/,
  /\/src\/components\/panels\/OpusAudioPanel\.vue$/,
  /\/src\/components\/panels\/CeltPanel\.vue$/,
  /\/src\/components\/panels\/SilkPanel\.vue$/,
  /\/src\/components\/panels\/OpusEcPanel\.vue$/,
]
const VP9_UI = /\/src\/components\/panels\/Vp9[^/]*\.vue$/
const AV1_UI = /\/src\/components\/panels\/Av1[^/]*\.vue$/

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

const violations = []
const initial = staticClosure(rootKeys)
for (const key of initial) {
  const entry = manifest[key]
  for (const source of sourcesOf(entry)) {
    if (OPUS_DECODER.test(source)) violations.push(`${entry.file}: ${source}`)
    const vp9 = VP9_MODULE.exec(source)
    if (vp9 && !VP9_ALLOWED_IN_CORE.has(source)) violations.push(`${entry.file}: ${source}`)
    const av1 = AV1_MODULE.exec(source)
    if (av1 && !AV1_ALLOWED_IN_CORE.has(source)) violations.push(`${entry.file}: ${source}`)
    if (
      OPUS_UI.some((pattern) => pattern.test(source)) ||
      VP9_UI.test(source) ||
      AV1_UI.test(source)
    ) {
      violations.push(`${entry.file}: codec UI in the startup graph: ${source}`)
    }
  }
}

function oneChunk(prefix) {
  const keys = Object.keys(manifest).filter(
    (key) => key.startsWith(`_${prefix}-`) || manifest[key].name === prefix,
  )
  if (keys.length !== 1) {
    violations.push(`${prefix}* should be exactly one chunk, found ${keys.length}`)
    return null
  }
  const entry = manifest[keys[0]]
  if (!entry.isDynamicEntry) violations.push(`${keys[0]} is not a dynamic entry`)
  return entry
}

const opusDecoder = oneChunk('opus-decoder')
const opusUi = oneChunk('opus-ui')
const vp9Decoder = oneChunk('vp9-decoder')
const vp9Ui = oneChunk('vp9-ui')
const av1Decoder = oneChunk('av1-decoder')
const av1Ui = oneChunk('av1-ui')

const decoderProof = [
  ['opus decoder', opusDecoder, /\/src\/lib\/opus\/decode-pcm\.ts$/],
  ['vp9 decoder', vp9Decoder, /\/src\/lib\/vp9\/video-frame\.ts$/],
  ['av1 decoder', av1Decoder, /\/src\/lib\/av1\/frame-decoder\.ts$/],
]
for (const [label, entry, pattern] of decoderProof) {
  if (!entry) continue
  if (!sourcesOf(entry).some((source) => pattern.test(source))) {
    violations.push(`${label}: ${entry.file} does not contain ${pattern}`)
  }
}

const uiProof = [
  ['opus UI', opusUi, OPUS_UI],
  ['vp9 UI', vp9Ui, [VP9_UI]],
  ['av1 UI', av1Ui, [AV1_UI, /\/src\/lib\/av1\/display\.ts$/]],
]
for (const [label, entry, patterns] of uiProof) {
  if (!entry) continue
  const sources = sourcesOf(entry)
  for (const pattern of patterns) {
    if (!sources.some((source) => pattern.test(source))) {
      violations.push(`${label}: ${entry.file} does not contain ${pattern}`)
    }
  }
}

// The two files per codec must be distinct: a UI module in the decoder
// chunk (or vice versa) would make the split cosmetic.
for (const [label, entry, isUi] of [
  ['opus decoder', opusDecoder, false],
  ['opus UI', opusUi, true],
  ['vp9 decoder', vp9Decoder, false],
  ['vp9 UI', vp9Ui, true],
  ['av1 decoder', av1Decoder, false],
  ['av1 UI', av1Ui, true],
]) {
  if (!entry) continue
  for (const source of sourcesOf(entry)) {
    const opusUiHit = OPUS_UI.some((pattern) => pattern.test(source))
    const vp9UiHit = VP9_UI.test(source)
    const av1UiHit = AV1_UI.test(source)
    const vp9HelperHit = VP9_UI_HELPERS.has(source)
    const av1HelperHit = AV1_UI_HELPERS.has(source)
    const decoderHit =
      OPUS_DECODER.test(source) ||
      (VP9_MODULE.test(source) && !VP9_ALLOWED_IN_CORE.has(source) && !vp9HelperHit) ||
      (AV1_MODULE.test(source) && !AV1_ALLOWED_IN_CORE.has(source) && !av1HelperHit)
    if (isUi && decoderHit) violations.push(`${label}: decoder module in the UI chunk: ${source}`)
    if (!isUi && (opusUiHit || vp9UiHit || av1UiHit || vp9HelperHit || av1HelperHit)) {
      violations.push(`${label}: UI module in the decoder chunk: ${source}`)
    }
  }
}

if (violations.length > 0) {
  console.error('lazy codec boundary violated:\n  ' + violations.join('\n  '))
  process.exit(1)
}
console.log(
  `lazy codec boundary OK — ${initial.size} static chunks checked; ` +
    'opus-decoder + opus-ui + vp9-decoder + vp9-ui + av1-decoder + av1-ui ' +
      'are each one dynamic chunk',
)