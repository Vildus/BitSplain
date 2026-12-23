<script setup lang="ts">
/**
 * The AVC sample's Image tab: the reconstructed frame painted
 * macroblock row by macroblock row as the timeline cursor passes each
 * row's avc:row step. The default view is the DEBLOCKED picture (the
 * final image, like WebP's lossy panel); the pipeline views show the
 * pre-filter reconstruction, the PREDICTION (what the intra modes
 * predict, zero residuals) and the RESIDUAL (the dequantized,
 * inverse-transformed delta — amber/sky error tint at a gain, or the
 * raw modulo-256 view), plus the Y / Cb / Cr planes (the real sample
 * values, grayscale). The right-hand column overlays the macroblock
 * map (the modes or the quantizer, the Macroblocks tab's colors) onto
 * the image at an opacity. The bottom toolbox explains the hovered
 * pixel — the raw samples of the shown stage, or the signed residual
 * delta.
 */
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { residualAutoGain, gainToSlider, sliderToGain, tintFor } from '@/lib/residual-view'
import {
  INTRA_16X16_COLORS,
  INTRA_4X4_COLORS,
  INTRA_CHROMA_COLORS,
  PCM_COLOR,
  qpColor,
} from '@/lib/avc/colors'
import { INTRA_16x16_MODES, INTRA_4x4_MODES, INTRA_CHROMA_MODES } from '@/lib/avc/mb-layer'
import { SLICE_KIND_LABELS } from '@/lib/avc/nal'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => fileStore.activeAvcFrame)

// ---- The reference-picture views (the ref-role chips) ----

/** The track carries inter samples — the ref-chip row's gate. A
 *  FILE-level gate, never per sample: the row must not appear and
 *  disappear as the frame strip opens an I vs a P/B sample (§4.2 —
 *  the info line and the canvas below it must not move); an open I
 *  frame shows the "references nothing" note instead. */
const trackHasInter = computed(() =>
  (mp4.value?.videoTrack?.samples ?? []).some((s) => s.sliceKind === 'P' || s.sliceKind === 'B'),
)

/** The pinned reference (the chips here and the Motion tab's DPB
 *  strip set it via the store; null = the open frame's own picture —
 *  the default). Explicit selection only, no auto chip: nothing but
 *  a click moves it (the frame-strip rule). */
const pinnedRefEntry = computed(() => {
  const pin = fileStore.avcRefView
  const refs = model.value?.refs
  if (!pin || !refs) return null
  const arr = pin.list === 0 ? refs.list0 : refs.list1
  return arr[pin.refIdx] ?? null
})

/** Whether the Image tab shows a REFERENCE picture instead of the
 *  open frame (the view switcher, the residual controls and the
 *  macroblock-map overlay column deactivate — §4.2 — a silently
 *  decoded reference has no pipeline stages and none of THIS frame's
 *  modes; its deblocked final is the whole picture). */
const refViewActive = computed(() => pinnedRefEntry.value !== null)

/** The pinned reference's RGBA — the DEBLOCKED final this frame's
 *  motion compensation reads, composed once per reference picture
 *  (the WeakMap is keyed on the picture object, so re-pinning the
 *  same reference never re-composes). */
const refImageCache = new WeakMap<object, Uint8Array>()
const pinnedRefImage = computed(() => {
  const m = model.value
  const e = pinnedRefEntry.value
  if (!m || !e) return null
  const cached = refImageCache.get(e.frame)
  if (cached) return cached
  const w = m.width
  const h = m.height
  const stride = m.frame.mbW * 16
  const cw = m.frame.mbW * 8
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const [r, g, b] = ycbcrToRgb(
        e.frame.y[y * stride + x]!,
        e.frame.cb[(y >> 1) * cw + (x >> 1)]!,
        e.frame.cr[(y >> 1) * cw + (x >> 1)]!,
      )
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
      out[i + 3] = 255
    }
  }
  refImageCache.set(e.frame, out)
  return out
})

// ---- The playback player (S5) ----

/** The track's presentation order — display frames, the ctts truth.
 *  The player's domain; everything else (the strip, the sidebar) is
 *  decode order. */
const presentationOrder = computed(() => mp4.value?.videoTrack?.presentationOrder ?? [])

/** The playback picture's RGBA — composed once per PICTURE (the
 *  WeakMap is keyed on the raw frame object, so re-showing a frame
 *  never re-composes; the planes are read raw, never through Vue's
 *  reactive proxies — §7). Null when playback shows nothing (the
 *  open frame's own decode is on the canvas). */
const playImageCache = new WeakMap<object, Uint8Array>()
const playbackImage = computed(() => {
  const d = fileStore.avcPlayFrame
  if (d < 0) return null
  const m = model.value
  if (!m) return null
  const sampleIndex = presentationOrder.value[d]
  if (sampleIndex === undefined) return null
  const frame = fileStore.avcPlayPictures.get(sampleIndex)
  if (!frame) return null
  const cached = playImageCache.get(frame)
  if (cached) return cached
  const w = m.width
  const h = m.height
  const stride = frame.mbW * 16
  const cw = frame.mbW * 8
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const [r, g, b] = ycbcrToRgb(
        frame.y[y * stride + x]!,
        frame.cb[(y >> 1) * cw + (x >> 1)]!,
        frame.cr[(y >> 1) * cw + (x >> 1)]!,
      )
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
      out[i + 3] = 255
    }
  }
  playImageCache.set(frame, out)
  return out
})

/** Whether the canvas shows a picture that is NOT the open frame's
 *  own decode — a pinned reference or a playback frame. The view
 *  switcher, the residual controls and the macroblock-map column
 *  deactivate for BOTH (§4.2 — the deactivation set must be
 *  complete): a silently decoded picture has no pipeline stages and
 *  none of the open frame's modes. */
const foreignViewActive = computed(() => refViewActive.value || playbackImage.value !== null)

/** The selected decode window's length (the range selector's input,
 *  1-based start). Initialized to the memory-budgeted default; the
 *  inputs let the user pick more (their call). */
const rangeStartInput = ref(1)
const rangeLengthInput = ref(1)
watch(
  () => fileStore.avcDefaultPlayLength,
  (len) => {
    rangeLengthInput.value = Math.max(1, len)
    rangeStartInput.value = 1
  },
  { immediate: true },
)

/** Decode the selected window (manual — never eager). */
function decodePlayRange(): void {
  const total = presentationOrder.value.length
  if (total === 0) return
  const start = Math.max(1, Math.min(rangeStartInput.value || 1, total)) - 1
  const length = Math.max(1, Math.min(rangeLengthInput.value || 1, total - start))
  rangeStartInput.value = start + 1
  rangeLengthInput.value = length
  void fileStore.decodeAvcPlayRange(start, length)
}

/** One display frame's duration in ms — the REAL gap to the next
 *  display frame's composition timestamp (variable frame rates play
 *  honestly); the sample's own duration stands in for the last. */
function displayDurationMs(d: number): number {
  const track = mp4.value?.videoTrack
  if (!track) return 40
  const cur = track.samples[track.presentationOrder[d]!]
  if (!cur) return 40
  const nextIdx = track.presentationOrder[d + 1]
  const nxt = nextIdx !== undefined ? track.samples[nextIdx] : undefined
  const ticks = nxt
    ? (nxt.timeStart + nxt.compositionOffset) - (cur.timeStart + cur.compositionOffset)
    : cur.duration
  const ts = track.timescale || 1
  return Math.max(20, Math.round((ticks / ts) * 1000))
}

/** The play timer (the WebP/GIF precedent — the component owns it,
 *  so unmounting the tab stops playback). Loops within the decoded
 *  window; a gap (an undecoded frame) stops it honestly. */
let playTimer: ReturnType<typeof setTimeout> | null = null
function stopPlayback(): void {
  if (playTimer !== null) clearTimeout(playTimer)
  playTimer = null
  fileStore.avcPlaySetPlaying(false)
}
function togglePlayback(): void {
  if (fileStore.avcPlayPlaying) {
    stopPlayback()
    return
  }
  const range = fileStore.avcPlayRange
  if (!range) return
  fileStore.avcPlaySetPlaying(true)
  const step = (): void => {
    if (!fileStore.avcPlayPlaying) return
    const r = fileStore.avcPlayRange
    if (!r) return
    const current = fileStore.avcPlayFrame < r.start ? r.start : fileStore.avcPlayFrame
    const next = current + 1 >= r.start + r.length ? r.start : current + 1
    const sampleIndex = presentationOrder.value[next]
    if (sampleIndex === undefined || !fileStore.avcPlayPictures.has(sampleIndex)) {
      stopPlayback()
      return
    }
    fileStore.avcPlayGo(next)
    playTimer = setTimeout(step, displayDurationMs(next))
  }
  // The frame on the canvas shows for ITS OWN duration first —
  // playing never jumps (the scrubbed frame is what you see).
  const first = fileStore.avcPlayFrame < range.start ? range.start : fileStore.avcPlayFrame
  const firstSample = presentationOrder.value[first]
  if (firstSample === undefined || !fileStore.avcPlayPictures.has(firstSample)) {
    stopPlayback()
    return
  }
  playTimer = setTimeout(step, displayDurationMs(first))
}
onUnmounted(stopPlayback)

/** The scrubber's click: pause + show that frame (opening a frame's
 *  decode is the frame STRIP's job — the chip of the sample being
 *  shown carries the playing tint). */
function scrubTo(d: number): void {
  stopPlayback()
  fileStore.avcPlayGo(d)
}

// ---- the frame strip (every sample, the sample table's order) ----

/** The container model — the strip lists the video track's samples,
 *  not just the open one. */
const mp4 = computed(() => {
  const m = fileStore.model
  return m?.kind === 'mp4' ? m : null
})
const frameStripSamples = computed(() => mp4.value?.videoTrack?.samples ?? [])
/** A chunked-async open in flight (far frames): its chip shows the
 *  outline state until the decode completes and the fill moves. */
const pendingSampleIndex = computed(() => fileStore.avcDecodeProgress?.sampleIndex ?? -1)

/** Open a sample from the strip (the Opus lesson: the payload
 *  REPLACES the container steps — same as the sidebar's open). */
function openFromStrip(index: number): void {
  if (index === fileStore.activeAvcSampleIndex) return
  timeline.pause()
  fileStore.openAvcSampleAt(index)
  if (fileStore.activeAvcSampleIndex >= 0) timeline.goTo(0)
}

/** The letter color inside a chip (the open chip is white-on-sky, so
 *  its letter stays legible). */
function stripLetterClass(s: { index: number; sliceKind?: string }): string {
  if (s.index === fileStore.activeAvcSampleIndex) return 'text-sky-100'
  if (!s.sliceKind) return 'text-slate-500'
  return s.sliceKind === 'I' ? 'text-sky-400' : s.sliceKind === 'B' ? 'text-violet-300' : 'text-slate-300'
}

/** Keep the open chip in view (mount + every open — a 2 000-frame
 *  strip scrolls). */
const stripRef = ref<HTMLElement | null>(null)
watch(
  () => fileStore.activeAvcSampleIndex,
  async (idx) => {
    if (idx < 0 || !stripRef.value) return
    await nextTick()
    stripRef.value.querySelector<HTMLElement>(`[data-chip="${idx}"]`)?.scrollIntoView?.({
      inline: 'nearest',
      block: 'nearest',
    })
  },
  { immediate: true, flush: 'post' },
)

type ViewMode = 'filtered' | 'image' | 'prediction' | 'residual' | 'y' | 'cb' | 'cr'
/** The final (post-loop-filter) picture by default — the WebP
 *  convention: the image you actually get. */
const viewMode = ref<ViewMode>('filtered')

/** YCbCr → RGB, BT.601 limited range (the video-range conversion —
 *  the samples are studio-swing Y [16..235] and the display follows). */
function ycbcrToRgb(y: number, cb: number, cr: number): [number, number, number] {
  const yy = 1.164 * (y - 16)
  return [
    Math.round(Math.max(0, Math.min(255, yy + 1.596 * (cr - 128)))),
    Math.round(Math.max(0, Math.min(255, yy - 0.391 * (cb - 128) - 0.813 * (cr - 128)))),
    Math.round(Math.max(0, Math.min(255, yy + 2.018 * (cb - 128)))),
  ]
}

/** The full-frame RGBA, composed once per frame model (the row reveal
 *  is PixelCanvas's incremental job — this never re-runs per step).
 *  Every PICTURE stage is composed: the deblocked final, the
 *  pre-filter reconstruction, and the prediction. */
const pixelCache = new WeakMap<
  object,
  { image: Uint8Array; filtered: Uint8Array; prediction: Uint8Array; y: Uint8Array; cb: Uint8Array; cr: Uint8Array }
>()
const planes = computed(() => {
  const m = model.value
  if (!m) return null
  const cached = pixelCache.get(m)
  if (cached) return cached
  const { frame, frameFiltered, prediction } = m
  const w = m.width
  const h = m.height
  const cw = frame.mbW * 8
  const gray = (v: number) => Math.max(0, Math.min(255, Math.round((v - 16) * 255 / 219)))
  const compose = (src: typeof frame): Uint8Array => {
    const out = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4
        const [r, g, b] = ycbcrToRgb(
          src.y[y * src.mbW * 16 + x]!,
          src.cb[(y >> 1) * cw + (x >> 1)]!,
          src.cr[(y >> 1) * cw + (x >> 1)]!,
        )
        out[i] = r
        out[i + 1] = g
        out[i + 2] = b
        out[i + 3] = 255
      }
    }
    return out
  }
  const image = compose(frame)
  const filtered = compose(frameFiltered)
  const pred = compose(prediction)
  const yPlane = new Uint8Array(w * h * 4)
  const cbPlane = new Uint8Array(w * h * 4)
  const crPlane = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const gy = gray(frame.y[y * frame.mbW * 16 + x]!)
      yPlane[i] = gy
      yPlane[i + 1] = gy
      yPlane[i + 2] = gy
      yPlane[i + 3] = 255
      const gc = gray(frame.cb[(y >> 1) * cw + (x >> 1)]!)
      cbPlane[i] = gc
      cbPlane[i + 1] = gc
      cbPlane[i + 2] = gc
      cbPlane[i + 3] = 255
      const gcr = gray(frame.cr[(y >> 1) * cw + (x >> 1)]!)
      crPlane[i] = gcr
      crPlane[i + 1] = gcr
      crPlane[i + 2] = gcr
      crPlane[i + 3] = 255
    }
  }
  const out = { image, filtered, prediction: pred, y: yPlane, cb: cbPlane, cr: crPlane }
  pixelCache.set(m, out)
  return out
})

/** The residual view's display: the error tint (amber/sky at a gain)
 *  or the raw modulo-256 grayscale — the LUMA delta, like WebP's
 *  lossy residual view. */
const residualMode = ref<'error' | 'raw'>('error')
/** The error view's gain: auto (p99 normalization) or manual slider. */
const gainIsAuto = ref(true)
const gainSlider = ref(50)

/** The auto-gain over the luma residual (the true signed deltas). */
const residualGainAuto = computed(() => {
  const m = model.value
  if (!m) return 1
  return residualAutoGain(m.residual.y.length, (i) => m.residual.y[i]!)
})

// The thumb always shows the truth: while auto is active (including
// on first opening the residual view), park it at the auto gain's
// position.
watch(
  residualGainAuto,
  (auto) => {
    if (gainIsAuto.value) gainSlider.value = gainToSlider(auto)
  },
  { immediate: true },
)

/** The effective gain; clicking auto also parks the slider thumb at
 *  the auto position, so the control always shows the truth. */
const residualGain = computed(() =>
  gainIsAuto.value ? residualGainAuto.value : sliderToGain(gainSlider.value),
)

function useAutoGain(): void {
  gainIsAuto.value = true
  gainSlider.value = gainToSlider(residualGainAuto.value)
}

const residualPixels = computed(() => {
  const m = model.value
  if (!m) return new Uint8Array(0)
  const w = m.width
  const h = m.height
  const stride = m.frame.mbW * 16
  const out = new Uint8Array(w * h * 4)
  // The raw mode: the luma delta modulo 256 (the academic view —
  //  small +δ ≈ black, small −δ ≈ saturated, PNG/WebP's convention).
  if (residualMode.value === 'raw') {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4
        const d = m.residual.y[y * stride + x]! & 0xff
        out[i] = d
        out[i + 1] = d
        out[i + 2] = d
        out[i + 3] = 255
      }
    }
    return out
  }
  // The error view: the diverging tint over the signed delta.
  const gain = residualGain.value
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const [r, g, b] = tintFor(m.residual.y[y * stride + x]!, gain)
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
      out[i + 3] = 255
    }
  }
  return out
})

const pixels = computed(() => {
  // A playback picture (or a pinned reference) is shown AS IS — no
  // view switcher, no mode overlays (those belong to the open
  // frame's own picture).
  if (playbackImage.value) return playbackImage.value
  if (pinnedRefImage.value) return pinnedRefImage.value
  const p = planes.value
  if (!p) return new Uint8Array(0)
  let base: Uint8Array
  if (viewMode.value === 'filtered') base = p.filtered
  else if (viewMode.value === 'prediction') base = p.prediction
  else if (viewMode.value === 'residual') return residualPixels.value
  else if (viewMode.value === 'y') base = p.y
  else if (viewMode.value === 'cb') base = p.cb
  else if (viewMode.value === 'cr') base = p.cr
  else base = p.image
  if (overlay.value === 'off' || overlay.value === 'vectors') return base
  return blendOverlay(base)
})

// ---- The macroblock map overlay (the WebP lossy treatment) ----

type Overlay = 'off' | 'luma' | 'chroma' | 'qp' | 'vectors'
const overlay = ref<Overlay>('off')
/** The overlay blend strength (quantized to 5% steps, like WebP's). */
const overlayOpacityPct = ref(50)
const overlayOpacity = computed(() => (Math.round(overlayOpacityPct.value / 5) * 5) / 100)

/** The overlay column deactivates (never disappears — no layout
 *  shift) in the residual view (the amber/sky tint is its own
 *  message) and in a reference view (the modes belong to the open
 *  frame, not to the picture shown). */
const overlayInactive = computed(() => viewMode.value === 'residual' || foreignViewActive.value)

const OVERLAY_LABELS: Record<Overlay, string> = {
  off: 'off',
  luma: 'luma modes',
  chroma: 'chroma modes',
  qp: 'quantizer',
  vectors: 'vectors',
}

/** The vector overlay's colors — the Motion tab's map: list 0 amber
 *  (copied from the past), list 1 sky, skip dimmed, intra a faint
 *  slate (predicts from its own frame — copied from nowhere). The
 *  legend swatches; the paint uses the same values as rgb() strings. */
const VEC_L0: readonly [number, number, number] = [245, 158, 11]
const VEC_L1: readonly [number, number, number] = [56, 189, 248]
const VEC_DIM: readonly [number, number, number] = [100, 116, 139]
const VEC_INTRA: readonly [number, number, number] = [71, 85, 105]

/** Blend the macroblock map over a base image — at the same
 *  resolution the Macroblocks tab shows: I_4x4 macroblocks color
 *  each 4×4 sub-block by its own mode, I_8x8 each quadrant, the rest
 *  per macroblock. The VECTORS overlay is NOT here: it is a canvas
 *  overlay (`vectorsOverlayPaint`) — hairlines must never bake into
 *  the pixel buffer (§6: they antialias into dark seams at other
 *  zooms — the first version of this overlay shipped exactly that
 *  and looked wrong at every zoom but 1:1). */
function blendOverlay(base: Uint8Array): Uint8Array {
  const m = model.value
  if (!m) return base
  const t = overlayOpacity.value
  const out = new Uint8Array(base.length)
  out.set(base)
  const blend = (color: readonly [number, number, number], x0: number, y0: number, w: number, h: number): void => {
    for (let y = y0; y < Math.min(y0 + h, m.height); y++) {
      for (let x = x0; x < Math.min(x0 + w, m.width); x++) {
        const o = (y * m.width + x) * 4
        out[o] = base[o]! * (1 - t) + color[0] * t
        out[o + 1] = base[o + 1]! * (1 - t) + color[1] * t
        out[o + 2] = base[o + 2]! * (1 - t) + color[2] * t
      }
    }
  }
  for (const mb of m.modes) {
    const x0 = mb.mbCol * 16
    const y0 = mb.mbRow * 16
    if (overlay.value === 'qp') {
      blend(qpColor(mb.qpY), x0, y0, 16, 16)
      continue
    }
    if (mb.kind === 'pcm') {
      blend(PCM_COLOR, x0, y0, 16, 16)
      continue
    }
    if (overlay.value === 'chroma') {
      blend(INTRA_CHROMA_COLORS[mb.chroma] ?? [71, 85, 105], x0, y0, 16, 16)
      continue
    }
    if (mb.kind === '16x16') {
      blend(INTRA_16X16_COLORS[mb.luma[0] ?? 0] ?? [71, 85, 105], x0, y0, 16, 16)
    } else if (mb.kind === '8x8') {
      for (let b8 = 0; b8 < 4; b8++) {
        blend(
          INTRA_4X4_COLORS[mb.luma[b8] ?? 0] ?? [71, 85, 105],
          x0 + (b8 % 2) * 8,
          y0 + Math.floor(b8 / 2) * 8,
          8,
          8,
        )
      }
    } else {
      for (let raster = 0; raster < 16; raster++) {
        blend(
          INTRA_4X4_COLORS[mb.luma[raster] ?? 0] ?? [71, 85, 105],
          x0 + (raster % 4) * 4,
          y0 + Math.floor(raster / 4) * 4,
          4,
          4,
        )
      }
    }
  }
  return out
}

// ---- The vectors overlay's paint (a PixelCanvas vector overlay) ----

/** The overlay's data, flattened ONCE per frame model into typed
 *  arrays (the §7 rule — the per-frame paint loop never walks the
 *  reactive model). `arrows` stride 7: x0, y0, x1, y1, mbRow, list
 *  (0 = L0 amber, 1 = L1 sky), dim (skip). `rects` stride 6: x, y,
 *  w, h, kind (0 = L0, 1 = L1, 2 = intra), dim. `rowSteps` gates the
 *  reveal (the vectors appear with their macroblock rows). */
const vectorsFlat = computed(() => {
  const m = model.value
  if (!m) return null
  const a: number[] = []
  const b: number[] = []
  for (const mb of m.modes) {
    const x0 = mb.mbCol * 16
    const y0 = mb.mbRow * 16
    const inter = mb.inter
    if (!inter) {
      b.push(x0, y0, 16, 16, 2, 0)
      continue
    }
    for (const p of inter.partitions) {
      const px = x0 + (p.raster % 4) * 4
      const py = y0 + Math.floor(p.raster / 4) * 4
      const pw = p.w4 * 4
      const ph = p.h4 * 4
      const dim = inter.skip ? 1 : 0
      // The list tint — bipred splits left/right like the Motion
      // tab's fills.
      if (p.l1 && p.list === 0) {
        const half = Math.ceil(pw / 2)
        b.push(px, py, half, ph, 0, dim)
        b.push(px + half, py, pw - half, ph, 1, dim)
      } else if (p.list === 0) {
        b.push(px, py, pw, ph, 0, dim)
      } else {
        b.push(px, py, pw, ph, 1, dim)
      }
      // The arrow from the partition's centre, pixel-true (mv/4).
      const cx = px + pw / 2
      const cy = py + ph / 2
      if (p.list === 0 || p.l1) a.push(cx, cy, cx + p.mvX / 4, cy + p.mvY / 4, mb.mbRow, 0, dim)
      if (p.list === 1 || p.l1) {
        const lx = p.list === 1 ? p.mvX : p.l1!.mvX
        const ly = p.list === 1 ? p.mvY : p.l1!.mvY
        a.push(cx, cy, cx + lx / 4, cy + ly / 4, mb.mbRow, 1, dim)
      }
    }
  }
  return { arrows: new Float32Array(a), rects: new Float32Array(b), rowSteps: m.rows.map((r) => r.stepIndex) }
})

/** The vectors overlay's paint — a VECTOR overlay on PixelCanvas,
 *  never baked into the pixel buffer (§6: a baked hairline
 *  antialiases into seams the moment the zoom changes; the first
 *  version of this overlay shipped baked and looked wrong at every
 *  zoom but 1:1). The tints batch into one fill per kind; the arrows
 *  into ONE path per color with CONSTANT SCREEN width and
 *  screen-sized arrowheads — the Motion tab's exact treatment. */
const vectorsOverlayPaint = computed<((ctx: CanvasRenderingContext2D, vp: { zoom: number }) => void) | null>(() => {
  if (overlay.value !== 'vectors' || refViewActive.value) return null
  const flat = vectorsFlat.value
  if (!flat) return null
  const t = overlayOpacity.value
  return (ctx, vp) => {
    const zoom = vp.zoom || 1
    // The revealed row prefix — the vectors appear with their rows
    // (the same gate the scanline reveal uses).
    let decodedRows = 0
    for (const s of flat.rowSteps) {
      if (s <= timeline.current) decodedRows++
      else break
    }
    // The partition tints: one batched fill per kind, at a fraction
    // of the overlay strength (the picture must stay readable).
    const r = flat.rects
    const KIND_COLORS = ['rgb(245, 158, 11)', 'rgb(56, 189, 248)', 'rgb(71, 85, 105)'] as const
    for (let kind = 0; kind < 3; kind++) {
      ctx.fillStyle = KIND_COLORS[kind]
      ctx.globalAlpha = t * (kind === 2 ? 0.5 : 0.35)
      ctx.beginPath()
      let any = false
      for (let i = 0; i < r.length; i += 6) {
        if (r[i + 4] !== kind) continue
        if (Math.floor(r[i + 1]! / 16) >= decodedRows) continue
        ctx.rect(r[i]!, r[i + 1]!, r[i + 2]!, r[i + 3]!)
        any = true
      }
      if (any) ctx.fill()
    }
    // The arrows: one batched path per color, constant SCREEN width,
    // screen-sized arrowheads (the pixel-grid precedent — the canvas
    // tessellates a batched path in C).
    const a = flat.arrows
    const lw = 1.5 / zoom
    const head = 5 / zoom
    const drawBatch = (list: number, bright: string, dimColor: string): void => {
      for (const [color, wantDim] of [
        [bright, 0],
        [dimColor, 1],
      ] as const) {
        ctx.strokeStyle = color
        ctx.globalAlpha = t
        ctx.lineWidth = lw
        ctx.beginPath()
        let any = false
        for (let i = 0; i < a.length; i += 7) {
          if (a[i + 5] !== list || a[i + 6] !== wantDim) continue
          if (a[i + 4]! >= decodedRows) continue
          const x0 = a[i]!
          const y0 = a[i + 1]!
          const x1 = a[i + 2]!
          const y1 = a[i + 3]!
          ctx.moveTo(x0, y0)
          ctx.lineTo(x1, y1)
          // Arrowhead: two short lines back from the tip, skipped
          // when the arrow is too short on SCREEN to carry one.
          const dx = x1 - x0
          const dy = y1 - y0
          const len = Math.hypot(dx, dy)
          if (len * zoom > head * 2.5) {
            const ux = (dx / len) * head
            const uy = (dy / len) * head
            const px = (-uy / head) * (head * 0.45)
            const py = (ux / head) * (head * 0.45)
            ctx.moveTo(x1, y1)
            ctx.lineTo(x1 - ux + px, y1 - uy + py)
            ctx.moveTo(x1, y1)
            ctx.lineTo(x1 - ux - px, y1 - uy - py)
          }
          any = true
        }
        if (any) ctx.stroke()
      }
    }
    drawBatch(0, '#f59e0b', 'rgba(100, 116, 139, 0.55)')
    drawBatch(1, '#38bdf8', 'rgba(100, 116, 139, 0.55)')
    ctx.globalAlpha = 1
  }
})

/** The active overlay's legend entries (the sub-block modes stay on
 *  the Macroblocks tab — this column is compact). */
const OVERLAY_LEGENDS: Record<Exclude<Overlay, 'off'>, { color: readonly [number, number, number]; label: string }[]> = {
  luma: [
    ...INTRA_16x16_MODES.map((name, i) => ({ color: INTRA_16X16_COLORS[i]!, label: `I_16x16 ${name}` })),
    { color: INTRA_4X4_COLORS[2]!, label: 'I_NxN (4×4 sub-blocks)' },
    { color: PCM_COLOR, label: 'I_PCM' },
  ],
  chroma: INTRA_CHROMA_MODES.map((name, i) => ({ color: INTRA_CHROMA_COLORS[i]!, label: `chroma ${name}` })),
  qp: [],
  vectors: [
    { color: VEC_L0, label: 'list 0 — copied from the past' },
    { color: VEC_L1, label: 'list 1 — copied from the future (B)' },
    { color: VEC_DIM, label: 'skip — no residual, dimmed' },
    { color: VEC_INTRA, label: 'intra — predicts from its own frame' },
  ],
}

/** The frame carries inter macroblocks — the vectors overlay's gate
 *  (an I frame has no motion to draw; its option deactivates). */
const hasInter = computed(() => model.value?.modes.some((mb) => mb.inter) ?? false)

/** The frame's qp range (the qp overlay's legend). */
const qpRange = computed(() => {
  const modes = model.value?.modes ?? []
  if (modes.length === 0) return null
  let lo = 52
  let hi = -1
  for (const mb of modes) {
    lo = Math.min(lo, mb.qpY)
    hi = Math.max(hi, mb.qpY)
  }
  return lo <= hi ? { lo, hi } : null
})

const info = computed(() => ({
  width: model.value?.width ?? 0,
  height: model.value?.height ?? 0,
  bitDepth: 8,
  colorType: 2 as const,
  interlaced: false,
}))

/** Scanline-likes for PixelCanvas: one per pixel row, gated by its
 *  MACROBLOCK row's completion step (16 pixel rows reveal together).
 *  A pinned REFERENCE picture is a finished picture — it decoded
 *  silently before this frame opened — so every row is present from
 *  step 0; the row-reveal walk belongs to the open frame's decode. */
const scanlines = computed(() => {
  const m = model.value
  if (!m) return []
  if (foreignViewActive.value) {
    return Array.from({ length: m.height }, (_, rowIndex) => ({
      pass: 0,
      rowIndex,
      filteredStart: rowIndex * m.width * 4 - 1,
      filteredEnd: (rowIndex + 1) * m.width * 4,
      stepIndex: 0,
      filterType: 0,
    }))
  }
  const rowStep = new Map<number, number>()
  for (const r of m.rows) rowStep.set(r.mbRow, r.stepIndex)
  return Array.from({ length: m.height }, (_, rowIndex) => {
    const step = rowStep.get(Math.floor(rowIndex / 16)) ?? Number.MAX_SAFE_INTEGER
    return {
      pass: 0,
      rowIndex,
      filteredStart: rowIndex * m.width * 4 - 1,
      filteredEnd: (rowIndex + 1) * m.width * 4,
      stepIndex: step,
      filterType: 0,
    }
  })
})

const completedCount = computed(() => {
  let count = 0
  for (const s of scanlines.value) {
    if (s.stepIndex > timeline.current) break
    count++
  }
  return count
})

const hover = ref<{ x: number; y: number } | null>(null)

/** One-line honest descriptions of the intra prediction recipes
 *  (§8.3.1.2 / §8.3.2.2 / §8.3.4) — the hover toolbox's explanations. */
const MODE_DESCRIPTIONS: Record<string, readonly string[]> = {
  luma4: [
    'the row above, copied down',
    'the column left, copied right',
    'the rounded mean of the neighbors above and left',
    'the 135° diagonal interpolation from above and above-right',
    'the 45° diagonal interpolation through the above-left corner',
    'the vertical-right mix of the left and above-right diagonals',
    'the horizontal-down mix through the above-left corner',
    'the vertical-left mix of the above-left diagonals',
    'the horizontal-up interpolation from the left column',
  ],
  luma16: [
    'the rounded mean of the row above and the column left',
    'the row above, copied down',
    'the column left, copied right',
    'a linear ramp (H + V − DC) fit to the edges',
  ],
  chroma: [
    'the rounded mean of the neighbors above and left',
    'the column left, copied right',
    'the row above, copied down',
    'a linear ramp (H + V − DC) fit to the edges',
  ],
}

/** The hovered pixel's full explanation (WebP's bottom toolbox
 *  treatment): the owning macroblock and sub-block, the luma
 *  predictor's name and recipe, the sample swatches (the active
 *  view's stage) with the L/T/TL neighbors the prediction drew from,
 *  and the prediction math — predicted + residual = the pre-filter
 *  sample, the deblocked final beside. The residual view reports the
 *  signed deltas instead (its canvas shows the luma one). */
const hoverInfo = computed(() => {
  const m = model.value
  const h = hover.value
  if (!m || !h) return null
  if (h.x < 0 || h.y < 0 || h.x >= m.width || h.y >= m.height) return null
  // A pinned reference picture: report its own raw samples (the
  // samples motion compensation copied from). No prediction math —
  // this frame's modes do not describe that picture, and its own
  // decode walk is the ▸ on its chip.
  if (refViewActive.value) {
    const e = pinnedRefEntry.value!
    const pin = fileStore.avcRefView!
    const stride = m.frame.mbW * 16
    const cw = m.frame.mbW * 8
    const idx = h.y * stride + h.x
    const cIdx = (h.y >> 1) * cw + (h.x >> 1)
    return {
      kind: 'ref' as const,
      px: h.x,
      py: h.y,
      list: pin.list,
      refIdx: pin.refIdx,
      poc: e.poc,
      sampleIndex: e.sampleIndex,
      y: e.frame.y[idx]!,
      cb: e.frame.cb[cIdx]!,
      cr: e.frame.cr[cIdx]!,
      rgb: ycbcrToRgb(e.frame.y[idx]!, e.frame.cb[cIdx]!, e.frame.cr[cIdx]!),
    }
  }
  // Not yet revealed at the cursor: nothing to explain yet.
  const row = m.rows[Math.floor(h.y / 16)]
  if (!row || row.stepIndex > timeline.current) return null

  const mb = m.modes.find((v) => v.mbIndex === Math.floor(h.y / 16) * m.frame.mbW + Math.floor(h.x / 16))
  const stride = m.frame.mbW * 16
  const idx = h.y * stride + h.x
  const cw = m.frame.mbW * 8
  const cIdx = (h.y >> 1) * cw + (h.x >> 1)
  // The prediction math, from the exposed planes: predicted +
  // residual = the pre-filter sample, by construction.
  const predLuma = m.prediction.y[idx]!
  const residual = m.residual.y[idx]!
  const preLuma = m.frame.y[idx]!
  const finalLuma = m.frameFiltered.y[idx]!
  // The neighbors the prediction drew from (the reconstruction, pre
  //  filter — that is what intra prediction reads).
  const left = h.x > 0 ? m.frame.y[idx - 1]! : null
  const top = h.y > 0 ? m.frame.y[idx - stride]! : null
  const topLeft = h.x > 0 && h.y > 0 ? m.frame.y[idx - stride - 1]! : null

  // The luma predictor of the hovered sub-block.
  let modeName: string
  let modeDesc: string
  let sub: number | null = null
  if (!mb || mb.kind === 'pcm') {
    modeName = 'I_PCM'
    modeDesc = 'raw sample bytes — no prediction'
  } else if (mb.kind === '16x16') {
    modeName = INTRA_16x16_MODES[mb.luma[0] ?? 0] ?? '?'
    modeDesc = MODE_DESCRIPTIONS.luma16[mb.luma[0] ?? 0] ?? ''
  } else if (mb.kind === '8x8') {
    const quad = ((h.y % 16) >= 8 ? 2 : 0) + ((h.x % 16) >= 8 ? 1 : 0)
    modeName = INTRA_4x4_MODES[mb.luma[quad] ?? 0] ?? '?'
    modeDesc = MODE_DESCRIPTIONS.luma4[mb.luma[quad] ?? 0] ?? ''
  } else {
    sub = Math.floor((h.y % 16) / 4) * 4 + Math.floor((h.x % 16) / 4)
    modeName = INTRA_4x4_MODES[mb.luma[sub] ?? 0] ?? '?'
    modeDesc = MODE_DESCRIPTIONS.luma4[mb.luma[sub] ?? 0] ?? ''
  }
  const chromaMode = mb && mb.kind !== 'pcm' ? mb.chroma : null
  const chromaName = chromaMode === null ? null : INTRA_CHROMA_MODES[chromaMode] ?? '?'
  const chromaDesc = chromaMode === null ? null : MODE_DESCRIPTIONS.chroma[chromaMode] ?? ''

  if (viewMode.value === 'residual') {
    return {
      kind: 'delta' as const,
      px: h.x,
      py: h.y,
      y: m.residual.y[idx]!,
      cb: m.residual.cb[cIdx]!,
      cr: m.residual.cr[cIdx]!,
      mbRow: Math.floor(h.y / 16),
      mbCol: Math.floor(h.x / 16),
      predLuma,
      residual,
      preLuma,
    }
  }
  // The shown stage's samples (the display RGB of the hovered pixel
  //  is a conversion of these — the readout gives the samples).
  const src = viewMode.value === 'filtered' ? m.frameFiltered : viewMode.value === 'prediction' ? m.prediction : m.frame
  return {
    kind: 'samples' as const,
    px: h.x,
    py: h.y,
    mbRow: Math.floor(h.y / 16),
    mbCol: Math.floor(h.x / 16),
    sub,
    modeName,
    modeDesc,
    chromaName,
    chromaDesc,
    y: src.y[idx]!,
    cb: src.cb[cIdx]!,
    cr: src.cr[cIdx]!,
    rgb: ycbcrToRgb(src.y[idx]!, src.cb[cIdx]!, src.cr[cIdx]!),
    left,
    top,
    topLeft,
    predLuma,
    residual,
    preLuma,
    finalLuma,
  }
})

/** Clicking a pixel jumps to its macroblock row's completion — the
 *  row the pixel belongs to (the pixel's own decode, WebP's rule).
 *  A pinned REFERENCE picture has no steps in this scope (it decoded
 *  silently) — the click does nothing there. */
function onPixelClick(pixel: { x: number; y: number }): void {
  const m = model.value
  if (!m || refViewActive.value) return
  const row = m.rows[Math.floor(pixel.y / 16)]
  if (row) {
    timeline.pause()
    timeline.goTo(row.stepIndex)
  }
}

const VIEW_LABELS: Record<ViewMode, string> = {
  filtered: 'final',
  image: 'pre-filter',
  prediction: 'prediction',
  residual: 'residual',
  y: 'Y',
  cb: 'Cb',
  cr: 'Cr',
}
const VIEW_TITLES: Record<ViewMode, string> = {
  filtered: 'The final picture — after the deblocking filter (what a decoder outputs)',
  image: 'The constructed samples before the deblocking filter — the reconstruction stage',
  prediction: 'What the intra modes predict with zero residuals — prediction + residual is the reconstruction',
  residual: 'How wrong the predictions were — the dequantized, inverse-transformed delta (the luma delta, amber +/sky −)',
  y: 'The luma plane as grayscale (the real Y sample values)',
  cb: 'The Cb plane as grayscale, upsampled for display (the real half-resolution samples)',
  cr: 'The Cr plane as grayscale, upsampled for display (the real half-resolution samples)',
}
/** The caption line under the canvas: what the current view shows. */
const VIEW_CAPTIONS: Record<ViewMode, string> = {
  filtered: 'the final picture — after the deblocking filter',
  image: 'the reconstructed samples — before the deblocking filter',
  prediction: 'the prediction — what the intra modes predict, zero residuals (prediction + residual = the pre-filter picture)',
  residual: 'the residual — the luma delta the transform coding carries (amber +/sky −; the chroma deltas on hover)',
  y: 'the luma plane (grayscale, the real Y sample values)',
  cb: 'the Cb plane (grayscale, the real half-resolution samples)',
  cr: 'the Cr plane (grayscale, the real half-resolution samples)',
}
/** The caption line under the canvas: what the current view shows.
 *  A pinned reference names ITS picture — it is not one of the open
 *  frame's pipeline stages. */
const caption = computed(() => {
  const e = pinnedRefEntry.value
  const pin = fileStore.avcRefView
  if (e && pin) {
    return `the reference picture — list ${pin.list} slot ${pin.refIdx} (POC ${e.poc}, video sample ${e.sampleIndex + 1}), the deblocked final this frame's motion compensation reads`
  }
  if (playbackImage.value) {
    const d = fileStore.avcPlayFrame
    const sampleIndex = presentationOrder.value[d]
    const sample = sampleIndex !== undefined ? mp4.value?.videoTrack?.samples[sampleIndex] : undefined
    return `the playback picture — display frame ${d + 1} of ${presentationOrder.value.length} (video sample ${(sampleIndex ?? 0) + 1}${sample?.sliceKind ? `, a ${sample.sliceKind} frame` : ''}), the deblocked final; the timeline still shows the open sample's decode, and the strip chip of this frame opens its own steps`
  }
  return VIEW_CAPTIONS[viewMode.value]
})
</script>

<template>
  <div v-if="model" data-testid="avc-image-panel" class="flex h-full flex-col gap-3 p-4">
    <!-- A single image: the size info on the left of the caption line,
         the view switcher RIGHT-aligned beside it (the standard image
         panel layout — a left chip row is for multi-image files). The
         residual controls appear at the far LEFT of the stable chips —
         appearing controls grow left, the chips never move. -->
    <div class="flex min-h-0 flex-1 gap-3">
      <div class="flex min-w-0 flex-1 flex-col gap-2">
        <!-- The playback player (the S5 player block, above everything —
             the WebP/GIF precedent): the video plays over this canvas in
             DISPLAY order (the ctts composition offsets), from pictures
             decoded SILENTLY on request — never eagerly. The decode
             window is a RANGE the user picks (the default fits a
             picture-memory budget; a longer window is their call, noted
             honestly); the scrubber covers the window's display frames
             and shows each frame for its REAL duration; clicking a
             strip chip (the sample being shown carries the outline
             tint) opens that frame's own decode and stops playback.
             Always rendered for an AVC track — its inner rows never
             appear/disappear (§4.2), only their content changes. -->
        <div
          v-if="mp4?.videoTrack?.avcC"
          class="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-900/40 p-2"
          data-testid="avc-player"
        >
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
            <span class="font-bold text-slate-200">Playback</span>
            <span class="text-slate-500">
              {{ presentationOrder.length.toLocaleString() }} display frames (ctts order) · video only — audio is not decoded
            </span>
            <!-- The range selector + the manual decode button: appearing
                 controls grow LEFT of the stable text (ml-auto). -->
            <span class="ml-auto flex flex-wrap items-center gap-1">
              <label class="flex items-center gap-1 text-slate-500" title="The first display frame to decode (1-based, display order)">
                start
                <input
                  v-model.number="rangeStartInput"
                  type="number"
                  min="1"
                  :max="presentationOrder.length"
                  class="w-14 rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-slate-300"
                  data-testid="avc-play-range-start"
                />
              </label>
              <label class="flex items-center gap-1 text-slate-500" title="How many display frames to decode — the default fits a ~160 MiB picture budget; more is your call (the planes are held in memory)">
                frames
                <input
                  v-model.number="rangeLengthInput"
                  type="number"
                  min="1"
                  :max="presentationOrder.length"
                  class="w-14 rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-slate-300"
                  data-testid="avc-play-range-length"
                />
              </label>
              <button
                type="button"
                data-testid="avc-play-decode"
                class="rounded border border-slate-700 px-2 py-0.5 text-slate-300 transition-colors hover:bg-slate-800"
                title="Decode the selected display-frame range SILENTLY (no steps, no scope change — only cached pictures). Never automatic: nothing decodes until you ask."
                @click="decodePlayRange"
              >decode {{ rangeLengthInput.toLocaleString() }} frames</button>
            </span>
          </div>
          <!-- The progress / status line: always rendered (an empty
               span keeps the layout stable, §4.2). -->
          <p class="min-h-[16px] text-[11px]" data-testid="avc-play-status">
            <span v-if="fileStore.avcPlayProgress" class="text-sky-300">
              decoding {{ fileStore.avcPlayProgress.done }} of {{ fileStore.avcPlayProgress.total }} display frames…
            </span>
            <span v-else-if="fileStore.avcPlayError" class="text-rose-400">
              {{ fileStore.avcPlayError }}
            </span>
            <span v-else-if="fileStore.avcPlayRange" class="text-slate-500">
              {{ fileStore.avcPlayPictures.size }} picture{{ fileStore.avcPlayPictures.size === 1 ? '' : 's' }} decoded
            </span>
            <span v-else class="text-slate-600">
              no frames decoded yet — pick a range and decode to play (decoding is silent and manual)
            </span>
          </p>
          <!-- The controls + scrubber: always rendered, dimmed with a
               note until a window exists (never disappears — §4.2). -->
          <div
            class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] transition-opacity"
            :class="fileStore.avcPlayRange ? '' : 'pointer-events-none opacity-30'"
            :title="fileStore.avcPlayRange ? undefined : 'no decode window yet — decode a range first'"
          >
            <span class="font-mono text-slate-400" data-testid="avc-play-position">
              <template v-if="fileStore.avcPlayFrame >= 0">display frame {{ fileStore.avcPlayFrame + 1 }}</template>
              <template v-else>—</template>
            </span>
            <span class="ml-auto flex items-center gap-1">
              <button
                type="button"
                class="rounded border border-slate-700 px-2 py-0.5 text-slate-400 transition-colors hover:bg-slate-800"
                title="Previous display frame"
                @click="scrubTo(Math.max((fileStore.avcPlayFrame < 0 ? fileStore.avcPlayRange!.start : fileStore.avcPlayFrame) - 1, fileStore.avcPlayRange!.start))"
              >◀</button>
              <button
                type="button"
                data-testid="avc-play-toggle"
                class="rounded border border-slate-700 px-3 py-0.5 transition-colors"
                :class="fileStore.avcPlayPlaying ? 'bg-sky-600 text-white' : 'text-slate-300 hover:bg-slate-800'"
                :title="fileStore.avcPlayPlaying ? 'Pause' : 'Play the window in display order, each frame for its real duration'"
                @click="togglePlayback"
              >{{ fileStore.avcPlayPlaying ? '❚❚' : '▶' }}</button>
              <button
                type="button"
                class="rounded border border-slate-700 px-2 py-0.5 text-slate-400 transition-colors hover:bg-slate-800"
                title="Next display frame"
                @click="scrubTo(Math.min((fileStore.avcPlayFrame < 0 ? fileStore.avcPlayRange!.start : fileStore.avcPlayFrame) + 1, fileStore.avcPlayRange!.start + fileStore.avcPlayRange!.length - 1))"
              >▶|</button>
            </span>
            <!-- The scrubber: one cell per display frame of the decoded
                 window — decoded frames filled, undecoded (a gap from a
                 partial decode) hollow, the shown frame ringed. -->
            <div class="flex w-full flex-wrap gap-[2px]" data-testid="avc-play-scrubber">
              <button
                v-for="d in fileStore.avcPlayRange ? fileStore.avcPlayRange.length : 0"
                :key="fileStore.avcPlayRange ? fileStore.avcPlayRange.start + (d - 1) : d"
                type="button"
                class="relative h-5 min-w-[14px] flex-1 rounded-[3px] border transition-colors"
                :class="
                  fileStore.avcPlayFrame === (fileStore.avcPlayRange!.start + d - 1)
                    ? 'border-sky-400 bg-sky-950/60'
                    : fileStore.avcPlayPictures.has(presentationOrder[fileStore.avcPlayRange!.start + d - 1] ?? -1)
                      ? 'border-slate-700 bg-slate-800 hover:bg-slate-700'
                      : 'border-slate-800 bg-slate-900'
                "
                :data-testid="`avc-play-frame-${(fileStore.avcPlayRange?.start ?? 0) + d - 1}`"
                :title="`display frame ${(fileStore.avcPlayRange?.start ?? 0) + d}: video sample ${(presentationOrder[(fileStore.avcPlayRange?.start ?? 0) + d - 1] ?? 0) + 1}, shows for ${displayDurationMs((fileStore.avcPlayRange?.start ?? 0) + d - 1)} ms; click to show it (the sample's strip chip opens its decode)`"
                @click="scrubTo((fileStore.avcPlayRange?.start ?? 0) + d - 1)"
              >
                <span
                  class="absolute inset-x-0 bottom-0 rounded-b-[2px] bg-sky-700/70"
                  :style="{ height: `${Math.min(100, (displayDurationMs((fileStore.avcPlayRange?.start ?? 0) + d - 1) / 500) * 100)}%` }"
                />
              </button>
            </div>
          </div>
        </div>
        <!-- The frame strip: every sample in the SAMPLE TABLE's order
             (the stts decode order — B videos DISPLAY in a different
             order, via ctts composition offsets; a presentation-order
             strip is the S5 player's job). The kind letter comes from
             each slice header. Always rendered while a sample is open
             (never appears/disappears per step — §4.2). The OPEN
             sample carries the full sky fill (§4.1 — concrete chips
             pin); a chunked-async open in flight shows the outline
             until the decode lands; I chips keep the sky border
             (sky = keyframe, everywhere). -->
        <div v-if="frameStripSamples.length > 1" class="flex items-center gap-2" data-testid="avc-image-frame-strip">
          <span class="shrink-0 text-[10px] uppercase tracking-wider text-slate-600">frames</span>
          <div ref="stripRef" class="flex min-w-0 flex-1 gap-1 overflow-x-auto pb-0.5">
            <button
              v-for="s in frameStripSamples"
              :key="s.index"
              type="button"
              :data-chip="s.index"
              :data-testid="`avc-image-frame-chip-${s.index}`"
              class="shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
              :class="[
                s.index === fileStore.activeAvcSampleIndex
                  ? 'border-sky-400 bg-sky-600 text-white'
                  : s.index === pendingSampleIndex
                    ? 'border-sky-400 bg-sky-950/40 text-sky-300'
                    : s.index === fileStore.avcPlaySampleIndex
                      ? 'border-sky-400 text-sky-200 hover:border-sky-500'
                      : s.idr
                        ? 'border-sky-800 text-sky-300 hover:border-sky-600 hover:bg-sky-950/40'
                        : 'border-slate-700 text-slate-400 hover:border-slate-600 hover:bg-slate-800',
              ]"
              :title="`video sample ${s.index + 1} — ${s.sliceKind ? SLICE_KIND_LABELS[s.sliceKind] : 'inter-coded'}${s.idr ? (s.sync ? ' · a sync sample — an IDR, a clean random-access point' : ' · an IDR — a random-access point the container\'s sync table does not list') : ''}${s.index === fileStore.avcPlaySampleIndex ? ' · the frame the player is showing' : ''}; click to open its decode`"
              @click="openFromStrip(s.index)"
            >{{ s.index + 1 }}<span v-if="s.sliceKind" class="ml-1" :class="stripLetterClass(s)">{{ s.sliceKind }}</span></button>
          </div>
        </div>
        <!-- The reference-role chips (a P or B frame): the open
             frame's own picture plus one chip per reference-list
             slot, in the Motion tab's list colors (L0 amber, L1
             sky). Clicking a chip PINS that reference as the view —
             explicit selection only, no auto chip (the frame-strip
             rule: nothing but a click moves it); the ▸ segment opens
             the reference SAMPLE's own decode instead (replacing the
             timeline scope). The row's gate is the TRACK (any inter
             sample), never the open frame: an I frame shows the
             note instead, and nothing below moves (§4.2). -->
        <div v-if="trackHasInter" class="flex flex-wrap items-center gap-1" data-testid="avc-ref-chips">
          <span class="shrink-0 text-[10px] uppercase tracking-wider text-slate-600">predicted from</span>
          <span
            v-if="!model.refs"
            class="py-0.5 text-[10px] text-slate-600"
            title="An I frame references nothing — it is its own random-access anchor"
          >this frame is intra-coded — it references nothing (its own decode is the anchor)</span>
          <button
            type="button"
            class="shrink-0 rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
            :class="
              !refViewActive
                ? 'border-sky-400 bg-sky-600 text-white'
                : 'border-slate-700 text-slate-400 hover:border-slate-600 hover:bg-slate-800'
            "
            data-testid="avc-ref-chip-frame"
            title="The open frame's own picture — the one this sample's decode is building row by row"
            @click="fileStore.clearAvcRefView()"
          >frame</button>
          <template v-if="model.refs">
          <button
            v-for="(r, i) of model.refs.list0"
            :key="`l0-${i}`"
            type="button"
            class="shrink-0 rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
            :class="
              fileStore.avcRefView?.list === 0 && fileStore.avcRefView.refIdx === i
                ? 'border-amber-500 bg-amber-600 text-white'
                : 'border-amber-800 text-amber-300 hover:border-amber-600 hover:bg-amber-950/40'
            "
            :data-testid="`avc-ref-chip-l0-${i}`"
            :title="`Show the list-0 reference picture ${i} (POC ${r.poc}, video sample ${r.sampleIndex + 1}) — the deblocked final this frame's motion compensation copies from. The ▸ opens that sample's own decode.`"
            @click="fileStore.pinAvcRef(0, i)"
          >L0 {{ i }} · POC {{ r.poc }}<span
              class="ml-1.5 cursor-pointer text-slate-300 hover:text-white"
              title="open this reference sample's own decode (replaces the timeline scope — the frame strip's behavior)"
              @click.stop="openFromStrip(r.sampleIndex)"
            >▸</span></button>
          <button
            v-for="(r, i) of model.refs.list1"
            :key="`l1-${i}`"
            type="button"
            class="shrink-0 rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
            :class="
              fileStore.avcRefView?.list === 1 && fileStore.avcRefView.refIdx === i
                ? 'border-sky-500 bg-sky-600 text-white'
                : 'border-sky-800 text-sky-300 hover:border-sky-600 hover:bg-sky-950/40'
            "
            :data-testid="`avc-ref-chip-l1-${i}`"
            :title="`Show the list-1 reference picture ${i} (POC ${r.poc}, video sample ${r.sampleIndex + 1}) — the deblocked final this frame's motion compensation copies from. The ▸ opens that sample's own decode.`"
            @click="fileStore.pinAvcRef(1, i)"
          >L1 {{ i }} · POC {{ r.poc }}<span
              class="ml-1.5 cursor-pointer text-slate-300 hover:text-white"
              title="open this reference sample's own decode (replaces the timeline scope — the frame strip's behavior)"
              @click.stop="openFromStrip(r.sampleIndex)"
            >▸</span></button>
          </template>
        </div>
        <div class="flex items-center gap-2 text-[11px] text-slate-500">
          <span>
            {{ model.width }}×{{ model.height }},
            {{ model.frame.mbW }}×{{ model.frame.mbH }} macroblocks — video sample {{ model.sampleIndex + 1 }}
          </span>
          <!-- The view switcher deactivates (never disappears — §4.2)
               in a reference view: a silently decoded reference has
               no pipeline stages, its deblocked final is the whole
               picture. -->
          <div
            class="ml-auto flex items-center gap-2 transition-opacity"
            :class="foreignViewActive ? 'pointer-events-none opacity-30' : ''"
            :title="foreignViewActive ? (refViewActive ? 'a reference picture is shown — it decoded silently (as a dependency), so it has no pipeline stages here; its deblocked final is the whole picture' : 'a playback picture is shown — it decoded silently for the player, so it has no pipeline stages here; its deblocked final is the whole picture') : undefined"
            data-testid="avc-view-chips"
          >
            <template v-if="viewMode === 'residual' && residualMode === 'error'">
              <input
                v-model.number="gainSlider"
                type="range"
                min="0"
                max="100"
                class="w-20"
                data-testid="residual-gain"
                :title="`amplify the error tint (currently ×${residualGain.toFixed(1)})`"
                @input="gainIsAuto = false"
              />
              <button
                type="button"
                data-testid="residual-gain-auto"
                class="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] transition-colors"
                :class="gainIsAuto ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                title="Auto-gain: the residual's 99th-percentile delta maps to full intensity"
                @click="useAutoGain"
              >
                auto ×{{ residualGainAuto.toFixed(1) }}
              </button>
            </template>
            <div
              v-if="viewMode === 'residual'"
              class="flex items-center overflow-hidden rounded border border-slate-700"
              data-testid="residual-mode"
            >
              <button
                type="button"
                data-testid="residual-mode-error"
                class="px-1.5 py-0.5 text-[10px] transition-colors"
                :class="residualMode === 'error' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                title="How wrong the predictions were — the signed luma delta as an amber/sky tint at a gain"
                @click="residualMode = 'error'"
              >
                error
              </button>
              <button
                type="button"
                data-testid="residual-mode-raw"
                class="px-1.5 py-0.5 text-[10px] transition-colors"
                :class="residualMode === 'raw' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                title="The luma delta modulo 256 (the academic view — small +δ ≈ black, small −δ ≈ saturated)"
                @click="residualMode = 'raw'"
              >
                raw
              </button>
            </div>
            <div class="flex items-center gap-1">
              <button
                v-for="(label, mode) in VIEW_LABELS"
                :key="mode"
                type="button"
                class="rounded border px-2 py-0.5 text-[11px] transition-colors"
                :class="
                  viewMode === mode
                    ? 'border-sky-500 bg-sky-950/40 text-sky-200'
                    : 'border-slate-700 text-slate-400 hover:bg-slate-800'
                "
                :data-testid="`avc-view-${mode}`"
                :title="VIEW_TITLES[mode as ViewMode]"
                @click="viewMode = mode as ViewMode"
              >{{ label }}</button>
            </div>
          </div>
        </div>
        <PixelCanvas
          :pixels="pixels"
          :info="info"
          :scanlines="scanlines"
          :completed-count="completedCount"
          :byte-range="null"
          :overlay-paint="vectorsOverlayPaint"
          @hover="(p) => (hover = p)"
          @pixel-click="onPixelClick"
        />
        <!-- The caption line: what the current view shows (always
             rendered — an appearing caption must not push anything). -->
        <p class="text-[11px] text-slate-500" data-testid="avc-view-caption">
          {{ caption }}
        </p>
      </div>

      <!-- The macroblock map overlay column (the WebP lossy
           treatment): the mode/qp/vector map over the image at an
           opacity. Always rendered; deactivated (dimmed) in the
           residual view (the amber/sky tint is its own message) and
           in a reference view (the modes belong to the open frame,
           not to the picture shown). -->
      <div
        class="flex w-36 shrink-0 flex-col gap-2 transition-opacity"
        :class="overlayInactive ? 'pointer-events-none opacity-30' : ''"
        :title="
          overlayInactive
            ? refViewActive
              ? 'a reference picture is shown — the macroblock map belongs to the open frame, not to the picture shown'
              : playbackImage
                ? 'a playback picture is shown — the macroblock map belongs to the open frame, not to the picture shown'
                : 'the residual view\'s amber/sky tint is its own message — no macroblock map over it'
            : undefined
        "
        data-testid="avc-overlay-panel"
      >
        <p class="text-[10px] uppercase tracking-wider text-slate-500">macroblock map</p>
        <div class="flex flex-col gap-1">
          <button
            v-for="(label, role) in OVERLAY_LABELS"
            :key="role"
            type="button"
            class="w-full rounded border px-2 py-1 text-left text-[10px] transition-colors"
            :class="[
              overlay === role
                ? 'border-sky-500 bg-sky-950/40 text-sky-200'
                : 'border-slate-800 text-slate-400 hover:bg-slate-800',
              role === 'vectors' && !hasInter ? 'pointer-events-none opacity-30' : '',
            ]"
            :data-testid="`avc-overlay-${role}`"
            :title="
              role === 'vectors' && !hasInter
                ? 'this frame is intra-coded — no motion vectors to draw'
                : role === 'vectors'
                  ? 'Superimpose the motion vectors onto the image — where each block copied from (L0 amber, L1 sky, at pixel-true length; the Motion tab has the sub-pel detail)'
                  : role === 'off'
                    ? 'No overlay'
                    : `Superimpose the macroblocks' ${label} onto the image (the Macroblocks tab's map)`
            "
            @click="overlay = role"
          >
            {{ label }}
          </button>
        </div>
        <label class="flex flex-col gap-1 text-[9px] text-slate-500" title="Overlay blend strength">
          opacity {{ overlayOpacityPct }}%
          <input
            v-model.number="overlayOpacityPct"
            type="range"
            min="0"
            max="100"
            step="5"
            class="accent-sky-500"
            data-testid="avc-overlay-opacity"
            :disabled="overlay === 'off'"
          />
        </label>
        <div
          v-if="overlay !== 'off'"
          class="min-h-0 flex-1 space-y-1 overflow-y-auto text-[9px] text-slate-500"
          data-testid="avc-overlay-legend"
        >
          <template v-if="overlay === 'qp' && qpRange">
            <p class="flex items-center gap-1.5 leading-tight">
              <span
                class="inline-block h-2.5 w-10 shrink-0 rounded-[2px] border border-black/30"
                :style="{ backgroundImage: `linear-gradient(to right, rgb(${qpColor(qpRange.lo).join(',')}), rgb(${qpColor(qpRange.hi).join(',')}))` }"
              />
              qp {{ qpRange.lo }} → {{ qpRange.hi }}
            </p>
          </template>
          <p
            v-for="entry in OVERLAY_LEGENDS[overlay]"
            :key="entry.label"
            class="flex items-center gap-1.5 leading-tight"
          >
            <span
              class="inline-block size-2.5 shrink-0 rounded-[2px] border border-black/30"
              :style="{ backgroundColor: `rgb(${entry.color.join(',')})` }"
            />
            {{ entry.label }}
          </p>
        </div>
      </div>
    </div>

    <!-- The bottom toolbox (WebP's treatment): the hovered pixel — its
         macroblock and sub-block, the luma predictor and its recipe,
         the sample swatches with the L/T/TL neighbors the prediction
         drew from, and the prediction math; the residual view reports
         the signed deltas instead. -->
    <div
      v-if="hoverInfo"
      class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/60 p-3 font-mono text-xs"
      data-testid="avc-hover-toolbox"
    >
      <template v-if="hoverInfo.kind === 'ref'">
        <p class="mb-1 text-slate-300">
          pixel ({{ hoverInfo.px }}, {{ hoverInfo.py }}) — reference picture, list {{ hoverInfo.list }} slot
          {{ hoverInfo.refIdx }} (POC {{ hoverInfo.poc }}, video sample {{ hoverInfo.sampleIndex + 1 }})
        </p>
        <div class="flex flex-wrap items-center gap-x-6 gap-y-1">
          <span class="flex items-center gap-1 text-slate-400">
            <span
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverInfo.rgb.join(',')})` }"
            />
            Y={{ hoverInfo.y }} Cb={{ hoverInfo.cb }} Cr={{ hoverInfo.cr }} (a BT.601 conversion of
            the samples, not the data itself)
          </span>
        </div>
        <p class="mt-1 text-[11px] text-slate-400">
          the samples this frame's motion compensation copies from — the deblocked final of a
          silently decoded reference (it has no steps in this scope; its own decode walk is the ▸
          on its chip)
        </p>
      </template>
      <template v-else-if="hoverInfo.kind === 'delta'">
        <p class="mb-1 text-slate-300">
          pixel ({{ hoverInfo.px }}, {{ hoverInfo.py }}) — macroblock
          ({{ hoverInfo.mbRow }},{{ hoverInfo.mbCol }}) — the residual the transform coding carried
        </p>
        <div class="flex flex-wrap items-center gap-x-6 gap-y-1">
          <span class="flex items-center gap-1 text-slate-400">
            YΔ:
            <span :class="hoverInfo.y >= 0 ? 'text-amber-300' : 'text-sky-300'">
              {{ hoverInfo.y >= 0 ? `+${hoverInfo.y}` : hoverInfo.y }}
            </span>
          </span>
          <span class="flex items-center gap-1 text-slate-400">
            CbΔ:
            <span :class="hoverInfo.cb >= 0 ? 'text-amber-300' : 'text-sky-300'">
              {{ hoverInfo.cb >= 0 ? `+${hoverInfo.cb}` : hoverInfo.cb }}
            </span>
          </span>
          <span class="flex items-center gap-1 text-slate-400">
            CrΔ:
            <span :class="hoverInfo.cr >= 0 ? 'text-amber-300' : 'text-sky-300'">
              {{ hoverInfo.cr >= 0 ? `+${hoverInfo.cr}` : hoverInfo.cr }}
            </span>
          </span>
        </div>
        <p class="mt-1 text-[11px] text-slate-400" data-testid="avc-hover-math">
          predicted luma <span class="text-sky-300">{{ hoverInfo.predLuma }}</span> + residual
          <span :class="hoverInfo.residual >= 0 ? 'text-amber-300' : 'text-sky-300'">
            {{ hoverInfo.residual >= 0 ? `+${hoverInfo.residual}` : hoverInfo.residual }}
          </span>
          = pre-filter luma {{ hoverInfo.preLuma }} — the view tints the luma delta; the readout
          gives all three
        </p>
      </template>
      <template v-else>
        <p class="mb-1 text-slate-300">
          pixel ({{ hoverInfo.px }}, {{ hoverInfo.py }}) — macroblock
          ({{ hoverInfo.mbRow }},{{ hoverInfo.mbCol }})<template v-if="hoverInfo.sub !== null">, sub-block
            {{ hoverInfo.sub }}</template>
          — luma predictor <span class="font-bold text-sky-300">{{ hoverInfo.modeName }}</span>
        </p>
        <p class="mb-1 text-[11px] leading-relaxed text-slate-400" data-testid="avc-hover-explanation">
          {{ hoverInfo.modeDesc }}. Chroma:
          <template v-if="hoverInfo.chromaName">{{ hoverInfo.chromaName }} ({{ hoverInfo.chromaDesc }})</template>
          <template v-else>none — I_PCM carries raw samples</template>.
        </p>
        <div class="flex flex-wrap items-center gap-x-6 gap-y-1">
          <span class="flex items-center gap-1 text-slate-400">
            <span
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverInfo.rgb.join(',')})` }"
            />
            Y={{ hoverInfo.y }} Cb={{ hoverInfo.cb }} Cr={{ hoverInfo.cr }} (a BT.601 conversion of
            the samples, not the data itself)
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            L:
            <span
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverInfo.left ?? 0},${hoverInfo.left ?? 0},${hoverInfo.left ?? 0})` }"
            />
            {{ hoverInfo.left ?? '—' }}
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            T:
            <span
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverInfo.top ?? 0},${hoverInfo.top ?? 0},${hoverInfo.top ?? 0})` }"
            />
            {{ hoverInfo.top ?? '—' }}
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            TL:
            <span
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverInfo.topLeft ?? 0},${hoverInfo.topLeft ?? 0},${hoverInfo.topLeft ?? 0})` }"
            />
            {{ hoverInfo.topLeft ?? '—' }}
          </span>
        </div>
        <p class="mt-1 text-[11px] text-slate-400" data-testid="avc-hover-math">
          predicted luma <span class="text-sky-300">{{ hoverInfo.predLuma }}</span> + residual
          <span :class="hoverInfo.residual >= 0 ? 'text-amber-300' : 'text-sky-300'">
            {{ hoverInfo.residual >= 0 ? `+${hoverInfo.residual}` : hoverInfo.residual }}
          </span>
          = pre-filter luma {{ hoverInfo.preLuma }} — the deblocking filter may have nudged it
          (final {{ hoverInfo.finalLuma }})
        </p>
      </template>
    </div>
  </div>
</template>
