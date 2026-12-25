<script setup lang="ts">
/**
 * The AVC Motion tab (S3): the inter prediction of a P or B frame,
 * made visible. The vector map renders at FRAME resolution (one
 * image pixel per pixel) — partitions tint by their list (L0 amber =
 * copied from the past, like DEFLATE's match-writes; L1 sky), motion
 * arrows draw at pixel-true scale (mv/4 pixels, quarter-pel phase
 * preserved at high zoom), skip partitions dim, bipred partitions
 * draw BOTH arrows. Cells fill in as the timeline walks the avc:mb
 * steps; the macroblock under the cursor is outlined; clicking a
 * cell jumps to its decode.
 *
 * Below the map: the selected macroblock's anatomy — each partition's
 * reference (index and POC), mv in ¼px and px, mvd, and the MVP
 * derivation's A/B/C candidates with the rule that produced the
 * prediction (median / first match / direct). Clicking a partition
 * (row or chip) PINS it — the interpolation view and the landing
 * canvas follow the pin, so scrolling the mouse off the row never
 * changes the derivation mid-read (auto, the default, previews the
 * hover). The DPB strip lists the reference pictures this frame
 * predicts from (thumbnails in list order, POC labels, the current
 * picture marked); the pinned MB's partitions overlay the reference
 * picture at their exact sub-pel landing positions.
 */
import { computed, ref, shallowRef, watch } from 'vue'

import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import AutoFollowChip from '@/components/AutoFollowChip.vue'
import type { AvcMbModes } from '@/lib/avc/reconstruct'
import { chromaInterpolationTrace, lumaInterpolationTrace, sampleOfRef } from '@/lib/avc/motion'
import type { AvcMbPartition } from '@/lib/avc/motion'
import { useFileStore } from '@/stores/file-store'
import { useViewStore } from '@/stores/view-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const viewStore = useViewStore()
const timeline = useTimelineStore()

const model = computed(() => fileStore.activeAvcFrame)

/** The map renders at frame resolution — motion arrows at
 *  pixel-true scale. */
const mapW = computed(() => (model.value ? model.value.frame.mbW * 16 : 0))
const mapH = computed(() => (model.value ? model.value.frame.mbH * 16 : 0))

/** The inter macroblocks (raster order) with their step indices. */
const interMbs = computed(() => {
  const m = model.value
  if (!m) return []
  const stepOf = new Map<number, number>()
  for (const s of m.mbSteps) stepOf.set(s.mbIndex, s.stepIndex)
  const out: { mb: AvcMbModes; stepIndex: number }[] = []
  for (const mb of m.modes) {
    if (!mb.inter) continue
    const step = stepOf.get(mb.mbIndex)
    if (step === undefined) continue
    out.push({ mb, stepIndex: step })
  }
  return out
})

const modesByMb = computed(() => {
  const map = new Map<number, AvcMbModes>()
  for (const mb of model.value?.modes ?? []) map.set(mb.mbIndex, mb)
  return map
})

/** The macroblock the cursor is on (its avc:mb / residual reads). */
const currentMb = computed<AvcMbModes | null>(() => {
  const step = timeline.currentStep
  if (!step || (step.type !== 'avc:mb' && step.type !== 'avc:cavlc' && step.type !== 'avc:cabac')) return null
  return modesByMb.value.get(step.mbIndex) ?? null
})

/** The fill extent: the last avc:mb step at or before the cursor. */
const fillMb = computed<AvcMbModes | null>(() => {
  const m = model.value
  if (!m) return null
  const cur = timeline.current
  let lo = 0
  let hi = m.mbSteps.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (m.mbSteps[mid]!.stepIndex <= cur) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found >= 0 ? modesByMb.value.get(m.mbSteps[found]!.mbIndex) ?? null : null
})

/** The decoded extent (raster prefix) for paint-time clipping. */
function decodedExtent(): { rows: number; cols: number } {
  const mb = fillMb.value
  if (!mb) return { rows: 0, cols: 0 }
  return { rows: mb.mbRow, cols: mb.mbCol + 1 }
}

const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>( null)
/** The CLICKED macroblock (pinned for the anatomy + landing views);
 *  null = follow the timeline's decoding MB. */
const pinnedMb = ref<number | null>(null)

/** The fills map — the partition LISTS as OPAQUE, integer-aligned
 *  rectangles at frame resolution, pre-rendered ONCE into an
 *  offscreen canvas. ONLY the fills: no borders, no arrows (those
 *  are vector overlays per paint — anything hairline-ish baked into
 *  pixels here antialiases into dark seams when the map rescales,
 *  and the first version of this panel baked its 0.25-px strokeRects
 *  and 0.5-px arrows in exactly that way). Bipred partitions split
 *  left/right amber/sky; skip partitions use the dim variant. */
const mapCanvas = computed<HTMLCanvasElement | null>(() => {
  const m = model.value
  if (!m || mapW.value === 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = mapW.value
  canvas.height = mapH.value
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const L0 = '#451a03' // amber-950
  const L1 = '#082f49' // sky-950
  const L0_DIM = '#292524' // stone-800
  const L1_DIM = '#1e3a5f'
  for (const { mb } of interMbs.value) {
    const dim = mb.inter?.skip ?? false
    for (const rect of partitionRects(mb)) {
      const p = rect.part
      const l1 = p.l1
      if (l1 && p.list === 0) {
        // Bipred: the left half carries L0's color, the right L1's
        // (integer-aligned at the block grid).
        const halfW = Math.ceil(rect.w / 2)
        ctx.fillStyle = dim ? L0_DIM : L0
        ctx.fillRect(rect.x, rect.y, halfW, rect.h)
        ctx.fillStyle = dim ? L1_DIM : L1
        ctx.fillRect(rect.x + halfW, rect.y, rect.w - halfW, rect.h)
      } else if (p.list === 1) {
        ctx.fillStyle = dim ? L1_DIM : L1
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h)
      } else {
        ctx.fillStyle = dim ? L0_DIM : L0
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h)
      }
    }
  }
  return canvas
})

/** The motion arrows, flattened ONCE per frame into typed arrays
 *  (the §7 rule — the per-cursor paint loop must never touch the
 *  reactive model). One arrow per (partition, list), pixel-true
 *  length (mv/4). Stride 7: x0, y0, x1, y1, mbRow, mbCol, dim —
 *  the position fields let the paint clip to the decoded raster
 *  prefix (decode order is raster order). */
const vectors = computed(() => {
  const m = model.value
  if (!m) return null
  const a0: number[] = []
  const a1: number[] = []
  const b: number[] = []
  for (const { mb } of interMbs.value) {
    const dim = mb.inter?.skip ?? false
    for (const rect of partitionRects(mb)) {
      const p = rect.part
      const cx = rect.x + rect.w / 2
      const cy = rect.y + rect.h / 2
      // The partition boundary rect (a vector overlay — the paint
      // strokes it batched, at constant screen width).
      b.push(rect.x, rect.y, rect.w, rect.h, mb.mbRow, mb.mbCol)
      if (p.list === 0 || p.l1) a0.push(cx, cy, cx + p.mvX / 4, cy + p.mvY / 4, mb.mbRow, mb.mbCol, dim ? 1 : 0)
      if (p.list === 1 || p.l1) {
        const lx = p.list === 1 ? p.mvX : p.l1!.mvX
        const ly = p.list === 1 ? p.mvY : p.l1!.mvY
        a1.push(cx, cy, cx + lx / 4, cy + ly / 4, mb.mbRow, mb.mbCol, dim ? 1 : 0)
      }
    }
  }
  return {
    l0: new Float32Array(a0),
    l1: new Float32Array(a1),
    bounds: new Float32Array(b),
  }
})

watch([() => timeline.current, mapCanvas], () => zoomable.value?.repaint())

/** The MB the anatomy shows: the pinned one, else the cursor's. */
const anatomyMb = computed<AvcMbModes | null>(() => {
  if (pinnedMb.value !== null) return modesByMb.value.get(pinnedMb.value) ?? null
  return currentMb.value
})

/** One partition's geometry (the arrows' centers and the landing
 *  canvas's rectangles). */
function partitionRects(mb: AvcMbModes): { x: number; y: number; w: number; h: number; part: AvcMbPartition }[] {
  const out: { x: number; y: number; w: number; h: number; part: AvcMbPartition }[] = []
  if (!mb.inter) return out
  for (const p of mb.inter.partitions) {
    const px = (p.raster % 4) * 4
    const py = Math.floor(p.raster / 4) * 4
    out.push({ x: mb.mbCol * 16 + px, y: mb.mbRow * 16 + py, w: p.w4 * 4, h: p.h4 * 4, part: p })
  }
  return out
}

function paintContent(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const m = model.value
  const map = mapCanvas.value
  const vecs = vectors.value
  if (!m || !map || !vecs) return
  const w = mapW.value
  const h = mapH.value
  const zoom = vp.zoom || 1
  // Undecoded macroblocks: the dark placeholder.
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  // The decoded raster prefix: whole rows plus the partial row,
  // blitted from the pre-rendered fills map (one drawImage per row).
  const { rows, cols } = decodedExtent()
  if (rows > 0) ctx.drawImage(map, 0, 0, w, rows * 16, 0, 0, w, rows * 16)
  if (cols > 0) ctx.drawImage(map, 0, rows * 16, cols * 16, 16, 0, rows * 16, cols * 16, 16)
  // The partition boundaries — vector overlays, ONE batched path
  // over all decoded partitions (stroking each rect separately, or
  // baking the borders into the fills bitmap, were the two shapes
  // this tab already shipped and dropped: separate strokes lag,
  // baked hairlines antialias into dark seams on rescale).
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)'
  ctx.lineWidth = 1 / zoom
  ctx.beginPath()
  {
    const b = vecs.bounds
    let any = false
    for (let i = 0; i < b.length; i += 6) {
      const mbRow = b[i + 4]!
      const mbCol = b[i + 5]!
      if (mbRow > rows || (mbRow === rows && mbCol >= cols)) continue
      // The four edges of the rect, as one sub-path.
      ctx.rect(b[i]!, b[i + 1]!, b[i + 2]!, b[i + 3]!)
      any = true
    }
    if (any) ctx.stroke()
  }
  // The motion arrows — VECTOR overlays, drawn per paint (never
  // baked into the bitmap: a baked hairline antialiases into dark
  // seams when the map rescales). Batched: ONE path per color over
  // all arrows (the canvas tessellates a batched path in C — the
  // pixel-grid precedent), with CONSTANT SCREEN width (lineWidth in
  // image units = px / zoom) and screen-sized arrowheads, exactly
  // like the pixel grid stays 1 screen pixel at any zoom.
  const lw = 1.5 / zoom
  const head = 5 / zoom
  const drawBatch = (arr: Float32Array, bright: string, dimColor: string): void => {
    for (const [color, wantDim] of [[bright, 0], [dimColor, 1]] as const) {
      ctx.strokeStyle = color
      ctx.lineWidth = lw
      ctx.beginPath()
      let any = false
      for (let i = 0; i < arr.length; i += 7) {
        if (arr[i + 6]! !== wantDim) continue
        const mbRow = arr[i + 4]!
        const mbCol = arr[i + 5]!
        if (mbRow > rows || (mbRow === rows && mbCol >= cols)) continue
        const x0 = arr[i]!
        const y0 = arr[i + 1]!
        const x1 = arr[i + 2]!
        const y1 = arr[i + 3]!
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
  drawBatch(vecs.l0, '#f59e0b', 'rgba(100, 116, 139, 0.55)')
  drawBatch(vecs.l1, '#38bdf8', 'rgba(100, 116, 139, 0.55)')
  // The cursor's macroblock (the white outline).
  const cur = currentMb.value
  if (cur) {
    ctx.strokeStyle = '#f8fafc'
    ctx.lineWidth = 1.25 / zoom
    ctx.strokeRect(cur.mbCol * 16, cur.mbRow * 16, 16, 16)
  }
  // The pinned macroblock (the amber outline).
  const pin = pinnedMb.value !== null ? modesByMb.value.get(pinnedMb.value) : null
  if (pin && pin !== cur) {
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 1.25 / zoom
    ctx.strokeRect(pin.mbCol * 16, pin.mbRow * 16, 16, 16)
  }
}

function paintMinimapContent(ctx: CanvasRenderingContext2D): void {
  const map = mapCanvas.value
  if (!map) return
  ctx.drawImage(map, 0, 0)
}

function onImageClick({ x, y }: { x: number; y: number }): void {
  const m = model.value
  if (!m) return
  const col = Math.floor(x / 16)
  const row = Math.floor(y / 16)
  if (row < 0 || row >= m.frame.mbH || col < 0 || col >= m.frame.mbW) return
  const idx = row * m.frame.mbW + col
  const mb = modesByMb.value.get(idx)
  if (!mb) return
  // Clicking an inter MB pins it (the anatomy + landing views
  // follow the pin); clicking again unpins.
  if (pinnedMb.value === idx) {
    pinnedMb.value = null
  } else {
    pinnedMb.value = idx
    timeline.pause()
    const step = m.mbSteps.find((s) => s.mbIndex === idx)
    if (step) timeline.goTo(step.stepIndex)
  }
}

/** The hovered macroblock (the hover readout). */
const hovered = computed<AvcMbModes | null>(() => {
  const m = model.value
  const hv = hoverPos.value
  if (!m || !hv) return null
  const col = Math.floor(hv.x / 16)
  const row = Math.floor(hv.y / 16)
  if (row < 0 || row >= m.frame.mbH || col < 0 || col >= m.frame.mbW) return null
  return modesByMb.value.get(row * m.frame.mbW + col) ?? null
})

/** The DPB strip entries (this frame's reference lists). */
const refs = computed(() => model.value?.refs ?? null)

/** The reference of one list slot (for the anatomy rows). */
function refPoc(list: 0 | 1, refIdx: number): number | null {
  const r = refs.value
  if (!r) return null
  const arr = list === 0 ? r.list0 : r.list1
  return arr[refIdx]?.poc ?? null
}

/** Clicking a DPB thumbnail pins that reference as the Image tab's
 *  view and switches there (the plan's "clicking pins the ref in the
 *  Image tab"): the Image tab's ref-role chips show the same pin —
 *  the frame chip there comes back. */
function pinRefInImageTab(list: 0 | 1, refIdx: number): void {
  fileStore.pinAvcRef(list, refIdx)
  viewStore.setTab('image')
}

/** A partition's reference-list entry — the picture its prediction
 *  reads. null when NO prediction is derived from a reference: a
 *  DIRECT sub whose list is not used (refIdx −1 — LIST_NOT_USED;
 *  §8.4.11.2 infers the prediction sample as 128), or a list slot
 *  the buffer has no picture for. */
function refEntryOf(p: AvcMbPartition): AvcLanding | null {
  const r = refs.value
  if (!r || p.refIdx < 0) return null
  const entry = (p.list === 1 ? r.list1 : r.list0)[p.refIdx]
  if (!entry?.frame) return null
  return { list: p.list === 1 ? 1 : 0, frame: entry }
}

/** The sub-block selection: what the interpolation view (and the
 *  landing canvas's solid rect) derive for. A click PINS a
 *  sub-block — the pin survives the mouse leaving the row, the
 *  landing canvas, and the timeline moving (the reported bug:
 *  reading the second sub-block's tall interpolation form while
 *  hovering its row, scrolling moved the cursor off the row, the
 *  selection snapped back to sub-block 0's short form, the scroll
 *  root lost its height and threw the reader back up — unable to
 *  read the very content they scrolled to). Hover only PREVIEWS
 *  while auto follows (§4.1: clicking a concrete row or chip pins;
 *  clicking auto is the only way back). */
const hoveredPartition = ref<number | null>(null)
const pinnedPartition = ref<{ mbIndex: number; i: number } | null>(null)
// A new sample's partitions are its own — the pin never leaks
// across samples (the mbIndex would name a different macroblock).
watch(model, () => {
  pinnedPartition.value = null
})

/** The pin, validated against the current anatomy (null = auto:
 * nothing pinned). Tied to the macroblock it was pinned on — the
 * anatomy moving elsewhere releases it (a partition index on a
 * macroblock it doesn't belong to would be a lie). */
const pinnedPartitionIndex = computed<number | null>(() => {
  const pin = pinnedPartition.value
  if (pin === null) return null
  const mb = anatomyMb.value
  if (!mb?.inter || mb.mbIndex !== pin.mbIndex || pin.i >= mb.inter.partitions.length) return null
  return pin.i
})

function pinPartition(i: number): void {
  const mb = anatomyMb.value
  if (!mb?.inter) return
  pinnedPartition.value = { mbIndex: mb.mbIndex, i }
}

/** The auto default: the FIRST sub-block with an actual prediction
 *  to show, never index 0 for its own sake — a sub-block whose
 *  slot resolves to nothing (a DIRECT sub with an unused list)
 *  must not make the default view the empty one. */
const autoPartitionIndex = computed(() => {
  const mb = anatomyMb.value
  if (!mb?.inter) return 0
  const parts = mb.inter.partitions
  for (let i = 0; i < parts.length; i++) {
    if (refEntryOf(parts[i]!)) return i
  }
  return 0
})

const selectedPartitionIndex = computed(
  () => pinnedPartitionIndex.value ?? hoveredPartition.value ?? autoPartitionIndex.value,
)

/** The anatomy MB's selected partition's rect (the geometry the
 *  landing and interpolation views share). */
const selectedRect = computed(() => {
  const mb = anatomyMb.value
  if (!mb?.inter) return null
  const rects = partitionRects(mb)
  const i = Math.min(selectedPartitionIndex.value, rects.length - 1)
  return rects[i] ?? null
})

/** The interpolation view: the derivation of the selected
 *  partition's TOP-LEFT prediction sample — the six-tap Wiener at
 *  the exact quarter-pel phase, from the partition's own reference
 *  picture. The trace is computed by the decoder's motion library
 *  (lumaInterpolationTrace mirrors mcLumaBlock; pinned by a test),
 *  so the view cannot lie about the arithmetic. */
const interpTrace = computed(() => {
  const mb = anatomyMb.value
  const rect = selectedRect.value
  if (!mb?.inter || !rect) return null
  const entry = refEntryOf(rect.part)
  if (!entry) return null
  const pic = entry.frame.frame
  const trace = lumaInterpolationTrace(pic, rect.x, rect.y, rect.part.mvX, rect.part.mvY)
  if (!trace) return null
  return { trace, pic, part: rect.part, rect, list: entry.list, poc: entry.frame.poc ?? null }
})

/** The chroma half of the interpolation view: Cb and Cr are 4:2:0
 *  half-resolution planes, so the selected partition's top-left chroma
 *  sample sits at (rect.x/2, rect.y/2) and reads the 2×2 eighth-pel
 *  bilinear. Computed by the decoder's own motion library (pinned
 *  against mcChromaBlock), never a separate approximation. */
const chromaTraces = computed(() => {
  const t = interpTrace.value
  if (!t) return null
  const x = t.rect.x >> 1
  const y = t.rect.y >> 1
  return {
    cb: chromaInterpolationTrace(t.pic, 'cb', x, y, t.part.mvX, t.part.mvY),
    cr: chromaInterpolationTrace(t.pic, 'cr', x, y, t.part.mvX, t.part.mvY),
  }
})

/** Why the interpolation slot shows its deactivated placeholder —
 *  the honest reason, from the record (the slot NEVER unmounts on
 *  an inter macroblock: it deactivates and names why — §4.2). */
const interpNoTraceReason = computed<string | null>(() => {
  const mb = anatomyMb.value
  const rect = selectedRect.value
  if (!mb?.inter || !rect) return null
  const p = rect.part
  if (p.refIdx < 0) {
    return 'this sub-block is DIRECT-derived and uses neither list — the derived reference index is LIST_NOT_USED (−1); §8.4.11.2 infers every prediction sample as 128, no filter runs'
  }
  return `list ${p.list === 1 ? 1 : 0}'s slot ${p.refIdx} has no picture in the buffer — no samples to read`
})

/** The interpolation grid: the reference samples around the
 *  landing (7×7 — the six-tap reads 2 samples on each side of the
 *  phase, the quarter-pel lerp partner one further). The cells the
 *  trace's taps actually read are highlighted. */
const GRID_EXTENT = 7 // x−2 .. x+4 (same in y)
const interpGrid = computed(() => {
  const t = interpTrace.value
  if (!t) return null
  const { trace, pic } = t
  const hot = new Set<string>()
  const collect = (taps: { x: number; y: number }[]): void => {
    for (const tap of taps) hot.add(`${tap.x},${tap.y}`)
  }
  for (const term of trace.terms) {
    if (term.kind === 'sample') hot.add(`${term.x},${term.y}`)
    else if (term.kind === 'sixtap') collect(term.taps)
    else {
      for (const col of term.columns) collect(col.taps)
    }
  }
  const cells: { x: number; y: number; value: number; hot: boolean; floor: boolean }[][] = []
  for (let dy = -2; dy <= 4; dy++) {
    const row: { x: number; y: number; value: number; hot: boolean; floor: boolean }[] = []
    for (let dx = -2; dx <= 4; dx++) {
      const x = trace.refX + dx
      const y = trace.refY + dy
      row.push({ x, y, value: sampleOfRef(pic, x, y), hot: hot.has(`${x},${y}`), floor: x === trace.refX && y === trace.refY })
    }
    cells.push(row)
  }
  return cells
})

/** The DPB thumbnails: each reference picture painted (luma,
 *  grayscale) — the strip shows the real pictures, not just POC
 *  chips. The refs THIS frame's partitions actually read carry the
 *  ring. */
const dpbThumbs = computed(() => {
  const r = refs.value
  const m = model.value
  if (!r || !m) return null
  const usedL0 = new Set<number>()
  const usedL1 = new Set<number>()
  for (const mb of m.mbs) {
    if (!mb.inter) continue
    for (const p of mb.inter.partitions) {
      if (p.list === 0) usedL0.add(p.refIdx)
      else usedL1.add(p.refIdx)
      if (p.l1) usedL1.add(p.l1.refIdx)
    }
  }
  const paint = (entry: (typeof r.list0)[number]): { url: string; poc: number; used: boolean } | null => {
    const pic = entry?.frame
    if (!pic) return null
    const w = pic.mbW * 16
    const h = pic.mbH * 16
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(w, h)
    for (let i = 0; i < w * h; i++) {
      const v = pic.y[i]!
      const o = i * 4
      img.data[o] = img.data[o + 1] = img.data[o + 2] = v
      img.data[o + 3] = 255
    }
    ctx.putImageData(img, 0, 0)
    // Downscale into the thumbnail (smoothing — the thumb is a
    // miniature, not a sample inspection).
    const tw = 96
    const th = Math.max(24, Math.round((tw * h) / w))
    const small = document.createElement('canvas')
    small.width = tw
    small.height = th
    const sctx = small.getContext('2d')
    if (!sctx) return null
    sctx.imageSmoothingEnabled = true
    sctx.drawImage(canvas, 0, 0, tw, th)
    return { url: small.toDataURL(), poc: entry.poc, used: true }
  }
  const list0 = r.list0.map(paint)
  const list1 = (r.list1 ?? []).map(paint)
  const markUsed = (arr: ({ url: string; poc: number; used: boolean } | null)[], set: Set<number>): void => {
    arr.forEach((e, i) => {
      if (e) e.used = set.has(i)
    })
  }
  markUsed(list0, usedL0)
  markUsed(list1, usedL1)
  return { list0, list1 }
})

/** The landing canvas's LINKED hover: the cursor over a landing
 *  rect selects that partition (the anatomy row, the landing's
 *  solid/dashed, and the interpolation view follow — the same
 *  selection the table's hover drives, both directions). */
function onLandingHover(pos: { x: number; y: number } | null): void {
  const mb = anatomyMb.value
  if (!mb?.inter || !pos) {
    hoveredPartition.value = null
    return
  }
  const hit = partitionRects(mb).findIndex((rect) => {
    const part = rect.part
    // A bipred partition lands TWICE (its list-0 and list-1
    // positions) — either counts.
    const mvs: [number, number][] = [[part.mvX, part.mvY]]
    if (part.l1) mvs.push([part.l1.mvX, part.l1.mvY])
    return mvs.some(([mvX, mvY]) => {
      const x = rect.x + mvX / 4
      const y = rect.y + mvY / 4
      return pos.x >= x && pos.x < x + rect.w && pos.y >= y && pos.y < y + rect.h
    })
  })
  hoveredPartition.value = hit >= 0 ? hit : null
}


/** A macroblock's selected partition's landing: the reference-list
 *  entry it reads (null for intra MBs — they reference nothing). */
type AvcLanding = { list: 0 | 1; frame: typeof model.value extends never ? never : NonNullable<typeof refs.value>['list0'][number] }

function landingOf(mb: AvcMbModes): AvcLanding | null {
  if (!mb.inter) return null
  const parts = mb.inter.partitions
  const p = parts[Math.min(selectedPartitionIndex.value, parts.length - 1)]
  return p ? refEntryOf(p) : null
}

/** The landing the cursor implies: the anatomy MB's selected
 *  partition — null on intra MBs and on row/header steps (no
 *  macroblock under the cursor). */
const landingRef = computed<AvcLanding | null>(() => {
  const mb = anatomyMb.value
  return mb ? landingOf(mb) : null
})

/** The STICKY landing: the last one the cursor actually selected.
 *  The landing canvas must NEVER unmount — it disappearing when the
 *  cursor crosses an intra MB or a row step is extreme CLS (and
 *  every remount resets the zoom/pan). Instead the view
 *  DEACTIVATES (§4.2): the last landing stays, dimmed, with a note
 *  naming why. */
const lastLanding = shallowRef<AvcLanding | null>(null)
watch(landingRef, (r) => {
  if (r) lastLanding.value = r
}, { immediate: true })
// A new sample's landing state is its own — the sticky never leaks
// the previous sample's reference picture.
watch(model, () => {
  lastLanding.value = landingRef.value
})

/** What the landing view shows: the live landing, else the sticky
 *  one, else the frame's first inter MB's landing (so the view has
 *  something even before the cursor reaches an inter macroblock). */
const shownLanding = computed<AvcLanding | null>(
  () =>
    landingRef.value ??
    lastLanding.value ??
    (() => {
      const first = interMbs.value[0]
      return first ? landingOf(first.mb) : null
    })(),
)
/** Whether the landing follows the cursor (false = deactivated:
 *  dimmed, the note names why). */
const landingActive = computed(() => landingRef.value !== null)

/** The landing view's caption — NEVER empty while the view is shown
 *  (§4.2: the line renders always, so text appearing between states
 *  never pushes the canvas; each state names itself honestly). */
const landingNote = computed(() => {
  if (canvasView.value !== 'landing') return ''
  if (landingActive.value) {
    return 'the anatomy macroblock’s partitions on its reference picture — source position + mv/4, quarter-pel exact (dashed = unselected)'
  }
  if (anatomyMb.value && !anatomyMb.value.inter) {
    return 'this macroblock is intra-coded — it references nothing; the last landing stays, dimmed'
  }
  if (anatomyMb.value?.inter && landingRef.value === null) {
    return 'the selected sub-block uses no reference (LIST_NOT_USED — its prediction is inferred as 128); the last landing stays, dimmed'
  }
  return 'the cursor is between macroblocks (a row or header step) — the last landing stays, dimmed'
})

const landingZoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)

/** The reference picture, dimmed and tinted — pre-rendered into an
 *  offscreen canvas ONCE per reference (putImageData IGNORES the
 *  canvas transform — it writes device pixels at (0,0) regardless
 *  of zoom/pan, which is exactly the "image stuck top-left"
 *  symptom; drawImage respects the transform, so the picture goes
 *  through an offscreen canvas and gets drawn, not put). */
const landingPicture = computed<HTMLCanvasElement | null>(() => {
  const f = shownLanding.value?.frame?.frame
  if (!f) return null
  const w = f.mbW * 16
  const h = f.mbH * 16
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const img = ctx.createImageData(w, h)
  for (let i = 0; i < w * h; i++) {
    const v = f.y[i]!
    const o = i * 4
    img.data[o] = (v * 0.6) | 0
    img.data[o + 1] = (v * 0.6 + 20) | 0
    img.data[o + 2] = (v * 0.6 + 45) | 0
    img.data[o + 3] = 255
  }
  ctx.putImageData(img, 0, 0)
  return canvas
})

function paintLanding(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const mb = anatomyMb.value
  const pic = landingPicture.value
  if (!pic) return
  const zoom = vp.zoom || 1
  // The reference picture, dimmed — drawn (transform-respecting).
  ctx.drawImage(pic, 0, 0)
  // Deactivated (an intra MB under the cursor, or a row/header
  // step): the last landing stays, DIMMED — the canvas never
  // disappears (§4.2); the note below names why.
  if (!mb?.inter || !landingActive.value) {
    ctx.fillStyle = 'rgba(2, 6, 23, 0.55)'
    ctx.fillRect(0, 0, pic.width, pic.height)
    return
  }
  // The anatomy MB's partitions at their landing positions: source
  // position + mv/4, quarter-pel exact (fractional coordinates —
  // zoom in to see the sub-pel offset).
  const parts = mb.inter.partitions
  const sel = Math.min(selectedPartitionIndex.value, parts.length - 1)
  for (const [i, rect] of partitionRects(mb).entries()) {
    const p = rect.part
    const l1 = p.l1
    const draw = (mvX: number, mvY: number, color: string, dx: number): void => {
      const x = rect.x + mvX / 4 + dx
      const y = rect.y + mvY / 4
      ctx.strokeStyle = color
      // Constant SCREEN width (image units / zoom) — a fixed image
      // width would thicken with zoom.
      ctx.lineWidth = (i === sel ? 1.5 : 0.9) / zoom
      ctx.setLineDash(i === sel ? [] : [1, 1])
      ctx.strokeRect(x, y, rect.w, rect.h)
      ctx.setLineDash([])
      // The sub-pel phase note at high zoom is in the readout; here
      // a dot marks the exact (fractional) top-left.
      ctx.fillStyle = color
      ctx.fillRect(x - 0.5, y - 0.5, 1, 1)
    }
    if (p.list === 0 || l1) draw(p.mvX, p.mvY, '#f59e0b', 0)
    if (p.list === 1 || l1) {
      const lx = p.list === 1 ? p.mvX : l1!.mvX
      const ly = p.list === 1 ? p.mvY : l1!.mvY
      draw(lx, ly, '#38bdf8', 1)
    }
  }
}

/** The landing canvas's size (the shown reference picture's — from
 *  the sticky landing when the cursor's own MB has none, so the
 *  canvas never unmounts mid-walk). */
const landingW = computed(() => shownLanding.value?.frame?.frame.mbW !== undefined ? shownLanding.value.frame.frame.mbW * 16 : 0)
const landingH = computed(() => shownLanding.value?.frame?.frame.mbH !== undefined ? shownLanding.value.frame.frame.mbH * 16 : 0)

watch([anatomyMb, selectedPartitionIndex, landingPicture], () => landingZoomable.value?.repaint())

/** A partition's quarter-pel phase (its mv mod 4 — the interpolation
 *  taps' position between samples). */
function phaseOf(p: AvcMbPartition): { fx: number; fy: number } {
  const mx = p.list === 1 && !p.l1 ? p.mvX : p.mvX
  const my = p.list === 1 && !p.l1 ? p.mvY : p.mvY
  const fx = ((mx % 4) + 4) % 4
  const fy = ((my % 4) + 4) % 4
  return { fx, fy }
}

function fmtQ(v: number): string {
  return `${v >= 0 ? '' : '−'}${Math.abs(v)} (${(v / 4).toFixed(2)} px)`
}

const RULE_NAMES: Record<string, string> = {
  median: 'median of the three neighbors (more than one uses this reference)',
  'match-a': 'the only neighbor using this reference is A (left)',
  'match-b': 'the only neighbor using this reference is B (above)',
  'match-c': 'the only neighbor using this reference is C (above-right)',
  'only-a': 'neither B nor C available — A alone',
  'median-forced': 'no neighbor matches — the median of the zeros',
  zero: 'the zero-motion shortcut (both neighbors still)',
  direct: 'the direct derivation (B_Direct/B_Skip — no mvd read)',
}

const canvasView = ref<'vector' | 'landing'>('vector')
</script>

<template>
  <!-- The panel SCROLLS: the tab's content (the map, the DPB strip
       with thumbnails, the anatomy with the interpolation view)
       outgrows any fixed column, and a flex-1 canvas in that column
       squeezed to ZERO height (min-h-0 lets flex take it all — a
       real bug: the map became 1px tall the moment the anatomy
       carried a partition table). The canvas gets a FIXED height;
       everything below scrolls. -->
  <div v-if="model && model.refs" data-testid="avc-motion-panel" class="h-full overflow-y-auto p-4">
    <div class="flex min-h-full flex-col gap-3">
    <div class="flex flex-wrap items-baseline justify-between gap-2">
      <h3 class="text-sm font-bold text-slate-200">
        {{ model.refs.isBSlice ? 'B-frame motion' : 'P-frame motion' }}
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          {{ model.frame.mbW }}×{{ model.frame.mbH }} macroblocks — arrows at pixel-true scale — video sample {{ model.sampleIndex + 1 }}
        </span>
      </h3>
      <div class="flex gap-1">
        <button
          v-for="v of (['vector', 'landing'] as const)"
          :key="v"
          type="button"
          class="rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
          :class="canvasView === v ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
          :data-testid="`avc-motion-view-${v}`"
          @click="canvasView = v"
        >
          {{ v === 'vector' ? 'vector map' : 'reference landing' }}
        </button>
      </div>
    </div>

    <!-- The canvas: a FIXED height (the scroll root can't feed a
         flex-1 child — it would collapse). -->
    <div class="flex h-[45vh] min-h-[240px]">
      <!-- v-show, NOT v-if: the vector canvas stays mounted across
           view switches so its zoom survives (the §4.3 rule — a
           remount re-fits). ZoomableCanvas ignores the 0×0 size a
           display:none container reports, keeping the viewport. -->
      <ZoomableCanvas
        v-show="canvasView === 'vector'"
        ref="zoomable"
        :image-width="mapW"
        :image-height="mapH"
        :paint="paintContent"
        :paint-minimap="paintMinimapContent"
        @image-click="onImageClick"
        @image-hover="hoverPos = $event"
      />
      <!-- v-if, NOT v-show: mounting a ZoomableCanvas while display:none
           measures a zero-size container (the fit lands on a broken
           viewport) — the landing canvas must mount at the moment it
           becomes visible. Its zoom is transient (each landing is a new
           reference picture), so remounting costs nothing. -->
      <ZoomableCanvas
        v-if="canvasView === 'landing' && landingW > 0"
        ref="landingZoomable"
        :image-width="landingW"
        :image-height="landingH"
        :paint="paintLanding"
        @image-hover="onLandingHover"
      />
    </div>
    <!-- The landing caption — rendered for the WHOLE landing view
         (never conditionally per step: text appearing must not push
         the canvas — §4.2), naming what is shown or why it is
         deactivated. -->
    <p v-if="canvasView === 'landing'" class="font-mono text-[11px] text-slate-500" data-testid="avc-motion-landing-note">
      {{ landingNote }}
    </p>

    <p class="font-mono text-[11px] text-slate-500" data-testid="avc-motion-readout">
      <template v-if="hovered && hovered.inter">
        MB ({{ hovered.mbRow }},{{ hovered.mbCol }}):
        {{ hovered.inter.skip ? 'P_Skip' : hovered.inter.partition }}{{
          hovered.inter.partitions.length > 1 ? ` — ${hovered.inter.partitions.length} partitions` : ''
        }}<template v-if="hovered.inter.partitions[0]">
          , first mv ({{ fmtQ(hovered.inter.partitions[0]!.mvX) }}, {{ fmtQ(hovered.inter.partitions[0]!.mvY) }})
        </template>
        — click to pin
      </template>
      <template v-else-if="currentMb && currentMb.inter">
        decoding MB ({{ currentMb.mbRow }},{{ currentMb.mbCol }}) — {{ currentMb.inter.skip ? 'P_Skip' : currentMb.inter.partition }}
      </template>
      <template v-else-if="currentMb">decoding MB ({{ currentMb.mbRow }},{{ currentMb.mbCol }}) — intra-coded</template>
      <template v-else>no macroblocks decoded yet</template>
    </p>

    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span class="flex items-center gap-1 text-[11px] text-slate-400">
        <span class="size-3 rounded-[1px] border border-black/30 bg-amber-500" /> list 0 (the past)
      </span>
      <span class="flex items-center gap-1 text-[11px] text-slate-400">
        <span class="size-3 rounded-[1px] border border-black/30 bg-sky-400" /> list 1 (the future — B frames)
      </span>
      <span class="flex items-center gap-1 text-[11px] text-slate-400">
        <span class="size-3 rounded-[1px] border border-black/30 bg-slate-500/40" /> skip (no residual, dimmed arrows)
      </span>
    </div>

    <!-- The DPB strip: this frame's reference pictures. Clicking a
         thumbnail PINS that reference as the Image tab's view and
         switches there (the plan's "clicking pins the ref in the
         Image tab") — the ref-role chips in the Image tab are the
         same pin. -->
    <div class="flex flex-wrap items-start gap-2" data-testid="avc-motion-dpb">
      <span class="mt-6 text-[10px] uppercase tracking-wider text-slate-600">list 0</span>
      <template v-for="(r, i) of model.refs.list0" :key="`l0-${i}`">
        <div
          class="flex cursor-pointer flex-col items-center rounded border px-1 pb-1 pt-0.5 transition-colors hover:border-amber-500"
          :class="dpbThumbs?.list0[i]?.used ? 'border-amber-700 bg-amber-950/20' : 'border-slate-700 bg-slate-800/40'"
          :data-testid="`avc-motion-dpb-l0-${i}`"
          :title="`list-0 reference picture ${i} (POC ${r.poc})${dpbThumbs?.list0[i]?.used ? ' — read by this frame\'s partitions (the ring)' : ' — in the buffer, not referenced by any partition'} · video sample ${r.sampleIndex + 1}; click to show it in the Image tab`"
          @click="pinRefInImageTab(0, i)"
        >
          <img v-if="dpbThumbs?.list0[i]?.url" :src="dpbThumbs!.list0[i]!.url" alt="" class="h-auto w-24 rounded-sm" >
          <span class="font-mono text-[10px]" :class="dpbThumbs?.list0[i]?.used ? 'text-amber-300' : 'text-slate-500'">ref {{ i }} · POC {{ r.poc }}</span>
        </div>
      </template>
      <template v-if="model.refs.isBSlice">
        <span class="ml-2 mt-6 text-[10px] uppercase tracking-wider text-slate-600">list 1</span>
        <template v-for="(r, i) of model.refs.list1" :key="`l1-${i}`">
          <div
            class="flex cursor-pointer flex-col items-center rounded border px-1 pb-1 pt-0.5 transition-colors hover:border-sky-500"
            :class="dpbThumbs?.list1[i]?.used ? 'border-sky-700 bg-sky-950/20' : 'border-slate-700 bg-slate-800/40'"
            :data-testid="`avc-motion-dpb-l1-${i}`"
            :title="`list-1 reference picture ${i} (POC ${r.poc})${dpbThumbs?.list1[i]?.used ? ' — read by this frame\'s partitions (the ring)' : ' — in the buffer, not referenced by any partition'} · video sample ${r.sampleIndex + 1}; click to show it in the Image tab`"
            @click="pinRefInImageTab(1, i)"
          >
            <img v-if="dpbThumbs?.list1[i]?.url" :src="dpbThumbs!.list1[i]!.url" alt="" class="h-auto w-24 rounded-sm" >
            <span class="font-mono text-[10px]" :class="dpbThumbs?.list1[i]?.used ? 'text-sky-300' : 'text-slate-500'">ref {{ i }} · POC {{ r.poc }}</span>
          </div>
        </template>
      </template>
      <span class="ml-auto mt-6 font-mono text-[10px] text-slate-500">this picture: POC {{ model.refs.currentPoc }}</span>
    </div>

    <!-- The anatomy: the pinned (or decoding) macroblock. ONE card —
         an intra macroblock DEACTIVATES the body (the same frame, a
         note naming why, a stable min-height), it never collapses
         the card away (a one-line intra box here once shrank the
         scroll root mid-read and threw the reader back up). -->
    <div v-if="anatomyMb" class="rounded-xl border border-slate-700/70 bg-slate-900/50 p-3" data-testid="avc-motion-anatomy">
      <div class="mb-2 flex items-baseline justify-between">
        <h4 class="text-[12px] font-semibold text-slate-300">
          MB ({{ anatomyMb.mbRow }},{{ anatomyMb.mbCol }})
          — <template v-if="anatomyMb.inter">{{ anatomyMb.inter.skip ? 'P_Skip' : anatomyMb.inter.partition }}</template><template v-else>intra-coded</template>
          <span v-if="pinnedMb !== null" class="ml-1 text-[10px] font-normal text-amber-500">(pinned — click the map again to unpin)</span>
        </h4>
        <span class="font-mono text-[10px] text-slate-500">qp {{ anatomyMb.qpY }}</span>
      </div>
      <template v-if="anatomyMb.inter">
      <!-- The table keeps a four-row minimum (the common partition
           counts 1–4): a 16×16 MB's single row must not shrink the
           card under an 8×8 MB's four (rare 4×4 sub-splits grow past
           it — honest data, explicitly walked to). -->
      <div class="min-h-[9rem] overflow-x-auto">
        <table class="w-full border-collapse font-mono text-[10px]">
          <thead>
            <tr class="text-left text-slate-500">
              <th class="border-b border-slate-700 px-2 py-1">part</th>
              <th class="border-b border-slate-700 px-2 py-1">list</th>
              <th class="border-b border-slate-700 px-2 py-1">ref</th>
              <th class="border-b border-slate-700 px-2 py-1">mv (¼px)</th>
              <th class="border-b border-slate-700 px-2 py-1">mvd</th>
              <th class="border-b border-slate-700 px-2 py-1">mvp rule</th>
              <th class="border-b border-slate-700 px-2 py-1">A</th>
              <th class="border-b border-slate-700 px-2 py-1">B</th>
              <th class="border-b border-slate-700 px-2 py-1">C</th>
              <th class="border-b border-slate-700 px-2 py-1">phase</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(p, i) of anatomyMb.inter.partitions"
              :key="i"
              class="cursor-pointer"
              :class="
                pinnedPartitionIndex === i
                  ? 'bg-sky-600 text-white'
                  : selectedPartitionIndex === i
                    ? 'bg-sky-950/40 text-sky-100 ring-1 ring-inset ring-sky-500'
                    : 'text-slate-400 hover:bg-slate-800/40'
              "
              :title="pinnedPartitionIndex === i ? 'pinned — click auto to follow the hover again' : 'click to pin this sub-block — the interpolation view follows the pin, so scrolling never changes it'"
              @click="pinPartition(i)"
              @mouseenter="hoveredPartition = i"
              @mouseleave="hoveredPartition = null"
            >
              <td class="px-2 py-1" :class="p.list === 0 || p.l1 ? 'text-amber-400' : 'text-sky-400'">{{ p.w4 * 4 }}×{{ p.h4 * 4 }}@{{ p.raster }}</td>
              <td class="px-2 py-1">{{ p.list === 0 && p.l1 ? '0+1 (bipred)' : p.list === 1 ? '1' : '0' }}</td>
              <td class="px-2 py-1">
                <template v-if="p.refIdx < 0"><span class="text-slate-500">LIST_NOT_USED (prediction = 128)</span></template>
                <template v-else>{{ p.refIdx }}<span v-if="p.l1"> + {{ p.l1.refIdx }}@L1</span><span class="text-slate-600"> (POC {{ refPoc(p.list === 1 ? 1 : 0, p.refIdx) }})</span></template>
              </td>
              <td class="px-2 py-1">{{ p.mvX }},{{ p.mvY }}<span v-if="p.l1" class="text-sky-500"> / {{ p.l1.mvX }},{{ p.l1.mvY }}</span></td>
              <td class="px-2 py-1">{{ p.direct ? '—' : `${p.mvdX},${p.mvdY}` }}<span v-if="p.l1" class="text-sky-500"> / {{ p.l1.mvdX }},{{ p.l1.mvdY }}</span></td>
              <td class="px-2 py-1" :title="RULE_NAMES[p.mvp.rule] ?? p.mvp.rule">{{ p.mvp.rule }}</td>
              <td class="px-2 py-1" :class="p.mvp.a.available ? '' : 'text-slate-700'">{{ p.mvp.a.available ? `${p.mvp.a.mvX},${p.mvp.a.mvY} (r${p.mvp.a.ref})` : 'unavail' }}</td>
              <td class="px-2 py-1" :class="p.mvp.b.available ? '' : 'text-slate-700'">{{ p.mvp.b.available ? `${p.mvp.b.mvX},${p.mvp.b.mvY} (r${p.mvp.b.ref})` : 'unavail' }}</td>
              <td class="px-2 py-1" :class="p.mvp.c.available ? '' : 'text-slate-700'">{{ p.mvp.c.available ? `${p.mvp.c.mvX},${p.mvp.c.mvY} (r${p.mvp.c.ref})` : 'unavail' }}</td>
              <td class="px-2 py-1 text-slate-500">{{ phaseOf(p).fx }}/{{ phaseOf(p).fy }} ¼px</td>
            </tr>
          </tbody>
        </table>
      </div>
      <!-- The sub-block selector (the §4.1 follow/pin pattern):
           concrete chips always pin, the auto chip is the only way
           back, and while auto follows the followed chip carries the
           outline (border + text, no fill) — a manual pin is the
           full fill. Left-aligned, auto leftmost: the count changes
           with the macroblock, so growth must stay leftward (§4.2). -->
      <div class="mt-2 flex flex-wrap items-center gap-1" data-testid="avc-motion-partition-chips">
        <AutoFollowChip
          :active="pinnedPartitionIndex === null"
          active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
          idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
          title="Follow the hovered sub-block, else the first one with a prediction"
          @select="pinnedPartition = null"
        />
        <button
          v-for="(p, i) of anatomyMb.inter.partitions"
          :key="i"
          type="button"
          class="rounded border px-1.5 py-0.5 font-mono text-[10px]"
          :class="
            pinnedPartitionIndex === i
              ? 'border-sky-500 bg-sky-600 text-white'
              : selectedPartitionIndex === i
                ? 'border-sky-500 bg-transparent text-sky-300'
                : 'border-transparent bg-slate-800 text-slate-400 hover:bg-slate-700'
          "
          :data-testid="`avc-motion-partition-chip-${i}`"
          :title="pinnedPartitionIndex === i ? 'pinned — click auto to follow the hover again' : 'pin this sub-block (the interpolation view follows it while you scroll)'"
          @click="pinPartition(i)"
        >
          {{ p.w4 * 4 }}×{{ p.h4 * 4 }}@{{ p.raster }}
        </button>
      </div>
      <p class="mt-2 text-[10px] leading-relaxed text-slate-500">
        mv = mvp + mvd (both in quarter-pels): the prediction comes from the neighbors —
        <span class="text-slate-400">{{ RULE_NAMES[anatomyMb.inter.partitions[0]?.mvp.rule ?? ''] ?? '' }}</span>.
        The phase column is the sub-pel position between reference samples: 0/0 copies whole samples,
        2/2 needs the six-tap half-pel filter, odd phases average the two nearest half-pel positions.
        Click a row (or a chip) to PIN a sub-block — the interpolation view follows the pin,
        not the hover, so scrolling the mouse off the row never changes it mid-read.
      </p>

      <!-- The interpolation view: the derivation of the SELECTED
           partition's top-left prediction sample — the six-tap
           Wiener with the real reference samples at the exact
           quarter-pel phase (computed by the decoder's own motion
           library, pinned against mcLumaBlock by a test). Follows
           the sub-block selection (the pin, else the hover, else
           the first sub-block with a prediction). The slot NEVER
           unmounts on an inter macroblock — a selected sub-block
           without a derivation DEACTIVATES with a note naming why
           (§4.2), and the body's min-height is the TALL form's, so
           switching sub-blocks (a phase-0 copy is three lines; a 2D
           six-tap the full 7×7 grid and its derivation) never moves
           what sits below it (the reported bug: the tall form
           collapsed back to sub-block 0's short copy form the
           moment scrolling moved the mouse off the row, and the
           scroll root threw the reader back up). -->
      <div class="mt-3 rounded-lg border border-slate-700/70 bg-slate-950/40 p-3" data-testid="avc-motion-interpolation">
        <h4 class="mb-2 text-xs font-bold text-slate-300">
          interpolation — partition {{ selectedPartitionIndex }} of {{ anatomyMb!.inter!.partitions.length }}
          <span v-if="interpTrace" class="font-normal text-slate-500">
            ({{ interpTrace.part.w4 * 4 }}×{{ interpTrace.part.h4 * 4 }} at ({{ interpTrace.rect.x }},{{ interpTrace.rect.y }}),
            list {{ interpTrace.list }} ref {{ interpTrace.part.refIdx }}, POC {{ interpTrace.poc }})
          </span>
          <span v-else class="font-normal text-slate-600">— no derivation for this sub-block</span>
        </h4>
        <div class="min-h-[27rem]">
        <template v-if="interpTrace && interpGrid">
        <p v-if="interpTrace.trace.kind === 'copy'" class="text-[11px] text-slate-400">
          phase 0/0 — whole-sample motion in both axes: the prediction sample IS the reference sample
          at ({{ interpTrace.trace.refX }}, {{ interpTrace.trace.refY }}) = {{ interpTrace.trace.result }}.
          No filter runs.
        </p>
        <div v-else class="flex flex-wrap items-start gap-4">
          <!-- The reference samples around the landing: 7×7 cells
               (the six-tap reads two samples each side of the phase;
               the quarter-pel lerp partner one further). The amber
               cells feed the filter(s); the dot marks the fractional
               landing position. -->
          <div class="relative" data-testid="avc-motion-interp-grid">
            <div class="grid" :style="{ gridTemplateColumns: `repeat(${GRID_EXTENT}, 2.1rem)` }">
              <div
                v-for="cell of interpGrid.flat()"
                :key="`${cell.x},${cell.y}`"
                class="flex h-[2.1rem] w-[2.1rem] items-center justify-center border font-mono text-[10px]"
                :class="[
                  cell.hot
                    ? (cell.floor ? 'border-amber-500 bg-amber-950/60 text-amber-200' : 'border-amber-800 bg-amber-950/30 text-amber-300')
                    : 'border-slate-800 bg-slate-900/40 text-slate-600',
                  cell.floor ? 'ring-2 ring-amber-300/70' : '',
                ]"
                :title="`reference sample (${cell.x}, ${cell.y}) = ${cell.value}${cell.floor ? ' — the integer landing sample (the phase-0 position; the block pixel reads here when the fraction is zero)' : ''}`"
              >{{ cell.value }}</div>
            </div>
            <!-- The fractional landing: the sub-pel position between
                 the samples. Anchored at the CENTRE of the landing
                 sample (grid cell index 2 — the block pixel's own
                 integer position in the reference), it slides fx/4
                 of a cell toward the next sample; fx=fy=0 sits
                 exactly ON the landing sample (a pure copy). -->
            <span
              class="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-sky-400 ring-1 ring-sky-200"
              :style="{
                left: `${((2.5 + interpTrace.trace.fx / 4) * 2.1).toFixed(3)}rem`,
                top: `${((2.5 + interpTrace.trace.fy / 4) * 2.1).toFixed(3)}rem`,
              }"
            />
          </div>
          <p class="mt-2 max-w-[15.4rem] text-[10px] leading-relaxed text-slate-500">
            the ringed cell is the integer landing sample ({{ interpTrace.trace.refX }}, {{ interpTrace.trace.refY }}) —
            the sample this block pixel reads at phase 0; the amber cross is the halo the six-tap
            filter reaches around it; the dot is the quarter-pel phase, sliding from the landing
            sample toward the next one.
          </p>
          <!-- The derivation: each term's taps (weight · sample =
               product), the sums, the rounding. -->
          <div class="min-w-[20rem] flex-1 space-y-2 font-mono text-[10px] leading-relaxed">
            <p class="text-slate-400">
              the prediction sample at ({{ interpTrace.rect.x }}, {{ interpTrace.rect.y }}) reads the
              reference at ({{ interpTrace.trace.refX }} + {{ interpTrace.trace.fx }}/4,
              {{ interpTrace.trace.refY }} + {{ interpTrace.trace.fy }}/4) — phase
              {{ interpTrace.trace.fx }}/{{ interpTrace.trace.fy }} ¼px
            </p>
            <div v-for="(term, ti) of interpTrace.trace.terms" :key="ti">
              <p class="text-slate-300">{{ term.label }}</p>
              <template v-if="term.kind === 'sample'">
                <p class="pl-3 text-slate-500">= {{ term.value }} (the whole sample at the cell)</p>
              </template>
              <template v-else-if="term.kind === 'sixtap'">
                <p class="pl-3 text-slate-500">
                  = (<template v-for="(t, i) of term.taps" :key="i"><span :class="i ? '' : ''">{{ i ? ' ' + (t.weight > 0 ? '+ ' : '− ') : '' }}{{ Math.abs(t.weight) }}·{{ t.sample }}</span></template>
                  + 16) &gt;&gt; 5 = ({{ term.sum }} + 16) &gt;&gt; 5 = <span class="text-amber-300">{{ term.value }}</span>
                </p>
              </template>
              <template v-else>
                <p class="pl-3 text-slate-500">each column filters vertically (unclipped):</p>
                <p v-for="col of term.columns" :key="col.x" class="pl-6 text-slate-500">
                  x={{ col.x }}: (Σ products) = {{ col.sum }}
                </p>
                <p class="pl-3 text-slate-500">
                  then the horizontal six-tap over the column sums, (+512) &gt;&gt; 10
                  = ({{ term.sum }} + 512) &gt;&gt; 10 = <span class="text-amber-300">{{ term.value }}</span>
                </p>
              </template>
            </div>
            <p v-if="interpTrace.trace.kind === 'average'" class="text-slate-300">
              prediction = (a + b + 1) &gt;&gt; 1 = ({{ interpTrace.trace.terms.map((t) => (t.kind === 'sample' || t.kind === 'sixtap' ? t.value : t.value)).join(' + ') }} + 1) &gt;&gt; 1
              = <span class="text-sky-300">{{ interpTrace.trace.result }}</span>
            </p>
            <p v-else class="text-slate-300">
              prediction = <span class="text-sky-300">{{ interpTrace.trace.result }}</span>
            </p>
            <p class="text-slate-300">
              chroma — the same motion in eighth-pel units, a 2×2 bilinear on each half-resolution plane:
            </p>
            <div v-if="chromaTraces" class="grid grid-cols-2 gap-2" data-testid="avc-motion-chroma-interpolation">
              <div
                v-for="plane in (['cb', 'cr'] as const)"
                :key="plane"
                class="rounded border border-slate-800 bg-slate-900/50 p-2"
                :data-testid="`avc-motion-chroma-${plane}`"
              >
                <p class="text-slate-400">
                  {{ plane === 'cb' ? 'Cb' : 'Cr' }} — phase
                  {{ chromaTraces[plane].fx }}/{{ chromaTraces[plane].fy }} ⅛px,
                  landing ({{ chromaTraces[plane].refX }}, {{ chromaTraces[plane].refY }})
                </p>
                <div class="mt-1 grid w-fit grid-cols-2 gap-px font-mono text-[9px]">
                  <div
                    v-for="(tap, ti) in chromaTraces[plane].taps"
                    :key="ti"
                    class="flex h-8 w-16 flex-col items-center justify-center rounded-[1px] border border-amber-900/60 bg-amber-950/20"
                    :title="`sample (${tap.x}, ${tap.y}) = ${tap.sample}; weight ${tap.weight}; product ${tap.product}`"
                  >
                    <span class="text-amber-200">{{ tap.sample }}</span>
                    <span class="text-slate-500">× {{ tap.weight }}</span>
                  </div>
                </div>
                <p class="mt-1 text-slate-500">
                  (Σ {{ chromaTraces[plane].sum }} + 32) &gt;&gt; 6 =
                  <span class="text-sky-300">{{ chromaTraces[plane].result }}</span>
                </p>
              </div>
            </div>
            <p class="text-slate-600">
              <template v-if="interpTrace.part.l1">bipred: the list-1 twin's prediction is averaged on top.</template>
              The residual (the DCT tab) adds to this prediction block.
            </p>
          </div>
        </div>
        </template>
        <!-- The deactivated branch: the slot NEVER unmounts (the
             body keeps its min-height), the note names why from
             the record. -->
        <div
          v-else
          class="flex h-full items-center justify-center rounded-lg border border-slate-800 bg-slate-900/30 p-3 text-center"
          data-testid="avc-motion-interpolation-empty"
        >
          <p class="max-w-[36rem] text-[11px] leading-relaxed text-slate-500">{{ interpNoTraceReason }}</p>
        </div>
        </div>
      </div>
      </template>
      <!-- The intra branch: the SAME card frame, the body deactivated
           (dimmed, a stable min-height so the card never collapses
           mid-scroll — the one-line box this replaces once shrank
           the scroll root and threw the reader up). The min-height
           matches the inter body's stable size (the four-row table
           minimum + the interpolation slot's tall-form minimum). -->
      <div
        v-else
        class="flex min-h-[47.25rem] items-center justify-center rounded-lg border border-slate-800 bg-slate-900/30 p-3 text-center"
        data-testid="avc-motion-anatomy-intra"
      >
        <p class="max-w-[36rem] text-[11px] leading-relaxed text-slate-500">
          MB ({{ anatomyMb.mbRow }},{{ anatomyMb.mbCol }}) is intra-coded — it predicts from its own
          frame's neighbors, no motion. The motion anatomy stays here, deactivated, while the cursor
          is on this macroblock.
        </p>
      </div>
    </div>
    </div>
  </div>
  <div v-else class="flex h-full items-center justify-center text-sm text-slate-500">
    <template v-if="model">this frame is intra-coded — nothing predicts from the reference pictures</template>
    <template v-else>open a P or B video sample to see its motion</template>
  </div>
</template>
