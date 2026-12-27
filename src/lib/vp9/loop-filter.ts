/** VP9 loop filter: per-64×64-superblock edge masks (from the
 *  partition/transform/segment state), the sharpness-dependent filter
 *  thresholds, and the 4/8/16-tap deblocking filters.
 *
 * The masks mirror libvpx's vp9_setup_mask + vp9_adjust_mask. They
 * are built once per superblock after reconstruction; filtering is
 * in-place, in the decoder's raster superblock order, then Y, U, V.
 */
import {
  VP9_LF_ABOVE_64X64_TXFORM_MASK,
  VP9_LF_ABOVE_64X64_TXFORM_MASK_UV,
  VP9_LF_ABOVE_BORDER,
  VP9_LF_ABOVE_BORDER_UV,
  VP9_LF_ABOVE_PREDICTION_MASK,
  VP9_LF_ABOVE_PREDICTION_MASK_UV,
  VP9_LF_LEFT_64X64_TXFORM_MASK,
  VP9_LF_LEFT_64X64_TXFORM_MASK_UV,
  VP9_LF_LEFT_BORDER,
  VP9_LF_LEFT_BORDER_UV,
  VP9_LF_LEFT_PREDICTION_MASK,
  VP9_LF_LEFT_PREDICTION_MASK_UV,
  VP9_LF_SIZE_MASK,
  VP9_LF_SIZE_MASK_UV,
  VP9_MODE_LF_LUT,
  VP9_NUM_8X8_BLOCKS_HIGH_LOOKUP,
  VP9_NUM_8X8_BLOCKS_WIDE_LOOKUP,
} from './tables'
import { uvTxSize } from './constants'
import type { Vp9UncompressedHeader } from './uncompressed-header'
import type { Vp9DecodedBlock, Vp9FrameWalkResult } from './block-walk'
import type { Vp9Planes } from './state'

interface Vp9LoopFilterMask {
  leftY: bigint[]
  aboveY: bigint[]
  leftUv: bigint[]
  aboveUv: bigint[]
  intY: bigint
  intUv: bigint
  /** Filter level per luma 8×8 cell (superblock-local 8×8 grid). */
  lflY: Uint8Array
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value
}

function filterLevelFor(
  header: Vp9UncompressedHeader,
  block: Vp9DecodedBlock,
): number {
  const seg = header.segmentation
  let level = header.loopFilter.filterLevel
  if (seg.enabled && seg.featureMask[block.segmentId]?.[1] === 1) {
    const data = seg.featureData[block.segmentId]?.[1] ?? 0
    level = seg.absDelta ? data : level + data
    level = clamp(level, 0, 63)
  }
  if (!header.loopFilter.modeRefDeltaEnabled) return level
  const scale = 1 << (header.loopFilter.filterLevel >> 5)
  const ref = block.refFrame
  const mode = VP9_MODE_LF_LUT[block.mode] ?? 0
  return clamp(
    level +
      (header.loopFilter.refDeltas[ref] ?? 0) * scale +
      (header.loopFilter.modeDeltas[mode] ?? 0) * scale,
    0,
    63,
  )
}

function emptyMask(): Vp9LoopFilterMask {
  return {
    leftY: [0n, 0n, 0n, 0n],
    aboveY: [0n, 0n, 0n, 0n],
    leftUv: [0n, 0n, 0n, 0n],
    aboveUv: [0n, 0n, 0n, 0n],
    intY: 0n,
    intUv: 0n,
    lflY: new Uint8Array(64),
  }
}

function buildMask(
  walk: Vp9FrameWalkResult,
  header: Vp9UncompressedHeader,
  sbRow: number,
  sbCol: number,
  miRows: number,
  miCols: number,
): Vp9LoopFilterMask {
  const mask = emptyMask()
  for (let ly = 0; ly < 8 && sbRow + ly < miRows; ly++) {
    for (let lx = 0; lx < 8 && sbCol + lx < miCols; lx++) {
      const block = walk.miGrid[(sbRow + ly) * miCols + sbCol + lx]
      if (!block) continue
      // Each leaf is processed once, at its top-left MI cell.
      if (block.miRow !== sbRow + ly || block.miCol !== sbCol + lx) continue
      const level = filterLevelFor(header, block)
      if (level === 0) continue
      const shift = ly * 8 + lx
      const w = VP9_NUM_8X8_BLOCKS_WIDE_LOOKUP[block.bsize] ?? 1
      const h = VP9_NUM_8X8_BLOCKS_HIGH_LOOKUP[block.bsize] ?? 1
      const tx = block.txSize
      const size = VP9_LF_SIZE_MASK[block.bsize]!
      const skipInternal = block.skip && block.isInter
      for (let y = 0; y < h && ly + y < 8; y++) {
        for (let x = 0; x < w && lx + x < 8; x++) {
          mask.lflY[(ly + y) * 8 + lx + x] = level
        }
      }
      mask.aboveY[tx] |= VP9_LF_ABOVE_PREDICTION_MASK[block.bsize]! << BigInt(shift)
      mask.leftY[tx] |= VP9_LF_LEFT_PREDICTION_MASK[block.bsize]! << BigInt(shift)
      if (!skipInternal) {
        mask.aboveY[tx] |=
          (size & VP9_LF_ABOVE_64X64_TXFORM_MASK[tx]!) << BigInt(shift)
        mask.leftY[tx] |=
          (size & VP9_LF_LEFT_64X64_TXFORM_MASK[tx]!) << BigInt(shift)
        if (tx === 0) mask.intY |= size << BigInt(shift)
      }

      // Chroma is written by the top-left leaf of each 16×16 luma
      // region only (libvpx's build_masks vs build_y_mask split).
      if ((block.miRow & 1) !== 0 || (block.miCol & 1) !== 0) continue
      const uvShift = (ly >> 1) * 4 + (lx >> 1)
      const uvTx = uvTxSize(block.bsize, tx, 1, 1)
      const uvSize = VP9_LF_SIZE_MASK_UV[block.bsize]!
      mask.aboveUv[uvTx] |=
        VP9_LF_ABOVE_PREDICTION_MASK_UV[block.bsize]! << BigInt(uvShift)
      mask.leftUv[uvTx] |=
        VP9_LF_LEFT_PREDICTION_MASK_UV[block.bsize]! << BigInt(uvShift)
      if (!skipInternal) {
        mask.aboveUv[uvTx] |=
          (uvSize & VP9_LF_ABOVE_64X64_TXFORM_MASK_UV[uvTx]!) << BigInt(uvShift)
        mask.leftUv[uvTx] |=
          (uvSize & VP9_LF_LEFT_64X64_TXFORM_MASK_UV[uvTx]!) << BigInt(uvShift)
        if (uvTx === 0) mask.intUv |= uvSize << BigInt(uvShift)
      }
    }
  }
  return mask
}

function adjustMask(
  mask: Vp9LoopFilterMask,
  sbRow: number,
  sbCol: number,
  miRows: number,
  miCols: number,
): void {
  // 32×32 transforms use the 16×16 filter slot.
  mask.leftY[2] |= mask.leftY[3]!
  mask.aboveY[2] |= mask.aboveY[3]!
  mask.leftUv[2] |= mask.leftUv[3]!
  mask.aboveUv[2] |= mask.aboveUv[3]!

  // A 4×4 edge on a 32×32/64×64 boundary must be at least an 8-tap.
  mask.leftY[1] |= mask.leftY[0]! & VP9_LF_LEFT_BORDER
  mask.leftY[0] &= ~VP9_LF_LEFT_BORDER
  mask.aboveY[1] |= mask.aboveY[0]! & VP9_LF_ABOVE_BORDER
  mask.aboveY[0] &= ~VP9_LF_ABOVE_BORDER
  mask.leftUv[1] |= mask.leftUv[0]! & VP9_LF_LEFT_BORDER_UV
  mask.leftUv[0] &= ~VP9_LF_LEFT_BORDER_UV
  mask.aboveUv[1] |= mask.aboveUv[0]! & VP9_LF_ABOVE_BORDER_UV
  mask.aboveUv[0] &= ~VP9_LF_ABOVE_BORDER_UV

  if (sbRow + 8 > miRows) {
    const rows = miRows - sbRow
    const maskY = (1n << BigInt(rows * 8)) - 1n
    const maskUv = (1n << BigInt(((rows + 1) >> 1) * 4)) - 1n
    for (let i = 0; i < 3; i++) {
      mask.leftY[i] &= maskY
      mask.aboveY[i] &= maskY
      mask.leftUv[i] &= maskUv
      mask.aboveUv[i] &= maskUv
    }
    mask.intY &= maskY
    mask.intUv &= maskUv
    if (rows === 1) {
      mask.aboveUv[1] |= mask.aboveUv[2]!
      mask.aboveUv[2] = 0n
    }
    if (rows === 5) {
      mask.aboveUv[1] |= mask.aboveUv[2]! & 0xff00n
      mask.aboveUv[2] &= ~(mask.aboveUv[2]! & 0xff00n)
    }
  }

  if (sbCol + 8 > miCols) {
    const columns = miCols - sbCol
    const maskY = ((1n << BigInt(columns)) - 1n) * 0x0101010101010101n
    const maskUv = ((1n << BigInt((columns + 1) >> 1)) - 1n) * 0x1111n
    const maskUvInt = ((1n << BigInt(columns >> 1)) - 1n) * 0x1111n
    for (let i = 0; i < 3; i++) {
      mask.leftY[i] &= maskY
      mask.aboveY[i] &= maskY
      mask.leftUv[i] &= maskUv
      mask.aboveUv[i] &= maskUv
    }
    mask.intY &= maskY
    mask.intUv &= maskUvInt
    if (columns === 1) {
      mask.leftUv[1] |= mask.leftUv[2]!
      mask.leftUv[2] = 0n
    }
    if (columns === 5) {
      mask.leftUv[1] |= mask.leftUv[2]! & 0xccccn
      mask.leftUv[2] &= ~(mask.leftUv[2]! & 0xccccn)
    }
  }

  if (sbCol === 0) {
    for (let i = 0; i < 3; i++) {
      mask.leftY[i] &= 0xfefefefefefefefen
      mask.leftUv[i] &= 0xeeeen
    }
  }
}

// ---------------------------------------------------------------------
// Pixel filters (vpx_dsp/loopfilter.c's 8-bit C path).
// ---------------------------------------------------------------------

function clampS8(v: number): number {
  return v < -128 ? -128 : v > 127 ? 127 : v
}

function filterMask(
  limit: number,
  blimit: number,
  p3: number,
  p2: number,
  p1: number,
  p0: number,
  q0: number,
  q1: number,
  q2: number,
  q3: number,
): boolean {
  if (
    Math.abs(p3 - p2) > limit ||
    Math.abs(p2 - p1) > limit ||
    Math.abs(p1 - p0) > limit ||
    Math.abs(q1 - q0) > limit ||
    Math.abs(q2 - q1) > limit ||
    Math.abs(q3 - q2) > limit
  ) {
    return false
  }
  return Math.abs(p0 - q0) * 2 + Math.floor(Math.abs(p1 - q1) / 2) <= blimit
}

function flatMask4(
  thresh: number,
  p3: number,
  p2: number,
  p1: number,
  p0: number,
  q0: number,
  q1: number,
  q2: number,
  q3: number,
): boolean {
  return (
    Math.abs(p1 - p0) <= thresh &&
    Math.abs(q1 - q0) <= thresh &&
    Math.abs(p2 - p0) <= thresh &&
    Math.abs(q2 - q0) <= thresh &&
    Math.abs(p3 - p0) <= thresh &&
    Math.abs(q3 - q0) <= thresh
  )
}

function flatMask5(
  thresh: number,
  p4: number,
  p3: number,
  p2: number,
  p1: number,
  p0: number,
  q0: number,
  q1: number,
  q2: number,
  q3: number,
  q4: number,
): boolean {
  return (
    flatMask4(thresh, p3, p2, p1, p0, q0, q1, q2, q3) &&
    Math.abs(p4 - p0) <= thresh &&
    Math.abs(q4 - q0) <= thresh
  )
}

interface PlaneView {
  data: Uint8Array
  width: number
  height: number
}

function getPixel(plane: PlaneView, x: number, y: number): number {
  const cx = x < 0 ? 0 : x >= plane.width ? plane.width - 1 : x
  const cy = y < 0 ? 0 : y >= plane.height ? plane.height - 1 : y
  return plane.data[cy * plane.width + cx]!
}

function setPixel(plane: PlaneView, x: number, y: number, value: number): void {
  if (x < 0 || y < 0 || x >= plane.width || y >= plane.height) return
  plane.data[y * plane.width + x] = value
}

/** Filter one boundary. `nx,ny` is the step ACROSS the boundary
 *  (towards q); `tx,ty` is the step ALONG it (one of x/y). The
 *  boundary's q0 is at (x,y). */
function filter4At(
  plane: PlaneView,
  x: number,
  y: number,
  nx: number,
  ny: number,
  tx: number,
  ty: number,
  limit: number,
  blimit: number,
  hevThr: number,
): void {
  for (let i = 0; i < 8; i++) {
    const qx = x + tx * i
    const qy = y + ty * i
    const p0 = getPixel(plane, qx - nx, qy - ny)
    const p1 = getPixel(plane, qx - 2 * nx, qy - 2 * ny)
    const q0 = getPixel(plane, qx, qy)
    const q1 = getPixel(plane, qx + nx, qy + ny)
    const p3 = getPixel(plane, qx - 4 * nx, qy - 4 * ny)
    const p2 = getPixel(plane, qx - 3 * nx, qy - 3 * ny)
    const q2 = getPixel(plane, qx + 2 * nx, qy + 2 * ny)
    const q3 = getPixel(plane, qx + 3 * nx, qy + 3 * ny)
    const mask = filterMask(limit, blimit, p3, p2, p1, p0, q0, q1, q2, q3)
    if (!mask) continue
    const hev =
      Math.abs(p1 - p0) > hevThr || Math.abs(q1 - q0) > hevThr
    const ps1 = p1 - 128
    const ps0 = p0 - 128
    const qs0 = q0 - 128
    const qs1 = q1 - 128
    let filter = hev ? clampS8(ps1 - qs1) : 0
    filter = clampS8(filter + 3 * (qs0 - ps0))
    const filter1 = clampS8(filter + 4) >> 3
    const filter2 = clampS8(filter + 3) >> 3
    setPixel(plane, qx, qy, clampS8(qs0 - filter1) + 128)
    setPixel(plane, qx - nx, qy - ny, clampS8(ps0 + filter2) + 128)
    let outer = (filter1 + 1) >> 1
    if (hev) outer = 0
    setPixel(plane, qx + nx, qy + ny, clampS8(qs1 - outer) + 128)
    setPixel(plane, qx - 2 * nx, qy - 2 * ny, clampS8(ps1 + outer) + 128)
  }
}

function filter8At(
  plane: PlaneView,
  x: number,
  y: number,
  nx: number,
  ny: number,
  tx: number,
  ty: number,
  limit: number,
  blimit: number,
  hevThr: number,
): void {
  for (let i = 0; i < 8; i++) {
    const qx = x + tx * i
    const qy = y + ty * i
    const p3 = getPixel(plane, qx - 4 * nx, qy - 4 * ny)
    const p2 = getPixel(plane, qx - 3 * nx, qy - 3 * ny)
    const p1 = getPixel(plane, qx - 2 * nx, qy - 2 * ny)
    const p0 = getPixel(plane, qx - nx, qy - ny)
    const q0 = getPixel(plane, qx, qy)
    const q1 = getPixel(plane, qx + nx, qy + ny)
    const q2 = getPixel(plane, qx + 2 * nx, qy + 2 * ny)
    const q3 = getPixel(plane, qx + 3 * nx, qy + 3 * ny)
    const mask = filterMask(limit, blimit, p3, p2, p1, p0, q0, q1, q2, q3)
    if (!mask) continue
    const flat = flatMask4(1, p3, p2, p1, p0, q0, q1, q2, q3)
    if (!flat) {
      // filter4's effect on this one sample row/column.
      const hev =
        Math.abs(p1 - p0) > hevThr || Math.abs(q1 - q0) > hevThr
      const ps1 = p1 - 128
      const ps0 = p0 - 128
      const qs0 = q0 - 128
      const qs1 = q1 - 128
      let filter = hev ? clampS8(ps1 - qs1) : 0
      filter = clampS8(filter + 3 * (qs0 - ps0))
      const filter1 = clampS8(filter + 4) >> 3
      const filter2 = clampS8(filter + 3) >> 3
      setPixel(plane, qx, qy, clampS8(qs0 - filter1) + 128)
      setPixel(plane, qx - nx, qy - ny, clampS8(ps0 + filter2) + 128)
      let outer = (filter1 + 1) >> 1
      if (hev) outer = 0
      setPixel(plane, qx + nx, qy + ny, clampS8(qs1 - outer) + 128)
      setPixel(plane, qx - 2 * nx, qy - 2 * ny, clampS8(ps1 + outer) + 128)
      continue
    }
    setPixel(plane, qx - 3 * nx, qy - 3 * ny, (p3 + p3 + p3 + 2 * p2 + p1 + p0 + q0 + 4) >> 3)
    setPixel(plane, qx - 2 * nx, qy - 2 * ny, (p3 + p3 + p2 + 2 * p1 + p0 + q0 + q1 + 4) >> 3)
    setPixel(plane, qx - nx, qy - ny, (p3 + p2 + p1 + 2 * p0 + q0 + q1 + q2 + 4) >> 3)
    setPixel(plane, qx, qy, (p2 + p1 + p0 + 2 * q0 + q1 + q2 + q3 + 4) >> 3)
    setPixel(plane, qx + nx, qy + ny, (p1 + p0 + q0 + 2 * q1 + q2 + q3 + q3 + 4) >> 3)
    setPixel(plane, qx + 2 * nx, qy + 2 * ny, (p0 + q0 + q1 + 2 * q2 + q3 + q3 + q3 + 4) >> 3)
  }
}

function filter16At(
  plane: PlaneView,
  x: number,
  y: number,
  nx: number,
  ny: number,
  tx: number,
  ty: number,
  limit: number,
  blimit: number,
  hevThr: number,
): void {
  for (let i = 0; i < 8; i++) {
    const qx = x + tx * i
    const qy = y + ty * i
    const p7 = getPixel(plane, qx - 8 * nx, qy - 8 * ny)
    const p6 = getPixel(plane, qx - 7 * nx, qy - 7 * ny)
    const p5 = getPixel(plane, qx - 6 * nx, qy - 6 * ny)
    const p4 = getPixel(plane, qx - 5 * nx, qy - 5 * ny)
    const p3 = getPixel(plane, qx - 4 * nx, qy - 4 * ny)
    const p2 = getPixel(plane, qx - 3 * nx, qy - 3 * ny)
    const p1 = getPixel(plane, qx - 2 * nx, qy - 2 * ny)
    const p0 = getPixel(plane, qx - nx, qy - ny)
    const q0 = getPixel(plane, qx, qy)
    const q1 = getPixel(plane, qx + nx, qy + ny)
    const q2 = getPixel(plane, qx + 2 * nx, qy + 2 * ny)
    const q3 = getPixel(plane, qx + 3 * nx, qy + 3 * ny)
    const q4 = getPixel(plane, qx + 4 * nx, qy + 4 * ny)
    const q5 = getPixel(plane, qx + 5 * nx, qy + 5 * ny)
    const q6 = getPixel(plane, qx + 6 * nx, qy + 6 * ny)
    const q7 = getPixel(plane, qx + 7 * nx, qy + 7 * ny)
    const mask = filterMask(limit, blimit, p3, p2, p1, p0, q0, q1, q2, q3)
    if (!mask) continue
    const flat = flatMask4(1, p3, p2, p1, p0, q0, q1, q2, q3)
    const flat2 = flatMask5(1, p7, p6, p5, p4, p0, q0, q4, q5, q6, q7)
    if (!(flat && flat2)) {
      if (!flat) {
        const hev =
          Math.abs(p1 - p0) > hevThr || Math.abs(q1 - q0) > hevThr
        const ps1 = p1 - 128
        const ps0 = p0 - 128
        const qs0 = q0 - 128
        const qs1 = q1 - 128
        let filter = hev ? clampS8(ps1 - qs1) : 0
        filter = clampS8(filter + 3 * (qs0 - ps0))
        const filter1 = clampS8(filter + 4) >> 3
        const filter2 = clampS8(filter + 3) >> 3
        setPixel(plane, qx, qy, clampS8(qs0 - filter1) + 128)
        setPixel(plane, qx - nx, qy - ny, clampS8(ps0 + filter2) + 128)
        let outer = (filter1 + 1) >> 1
        if (hev) outer = 0
        setPixel(plane, qx + nx, qy + ny, clampS8(qs1 - outer) + 128)
        setPixel(plane, qx - 2 * nx, qy - 2 * ny, clampS8(ps1 + outer) + 128)
      } else {
        setPixel(plane, qx - 3 * nx, qy - 3 * ny, (p3 + p3 + p3 + 2 * p2 + p1 + p0 + q0 + 4) >> 3)
        setPixel(plane, qx - 2 * nx, qy - 2 * ny, (p3 + p3 + p2 + 2 * p1 + p0 + q0 + q1 + 4) >> 3)
        setPixel(plane, qx - nx, qy - ny, (p3 + p2 + p1 + 2 * p0 + q0 + q1 + q2 + 4) >> 3)
        setPixel(plane, qx, qy, (p2 + p1 + p0 + 2 * q0 + q1 + q2 + q3 + 4) >> 3)
        setPixel(plane, qx + nx, qy + ny, (p1 + p0 + q0 + 2 * q1 + q2 + q3 + q3 + 4) >> 3)
        setPixel(plane, qx + 2 * nx, qy + 2 * ny, (p0 + q0 + q1 + 2 * q2 + q3 + q3 + q3 + 4) >> 3)
      }
      continue
    }
    setPixel(plane, qx - 7 * nx, qy - 7 * ny, (p7 * 7 + p6 * 2 + p5 + p4 + p3 + p2 + p1 + p0 + q0 + 8) >> 4)
    setPixel(plane, qx - 6 * nx, qy - 6 * ny, (p7 * 6 + p6 + p5 * 2 + p4 + p3 + p2 + p1 + p0 + q0 + q1 + 8) >> 4)
    setPixel(plane, qx - 5 * nx, qy - 5 * ny, (p7 * 5 + p6 + p5 + p4 * 2 + p3 + p2 + p1 + p0 + q0 + q1 + q2 + 8) >> 4)
    setPixel(plane, qx - 4 * nx, qy - 4 * ny, (p7 * 4 + p6 + p5 + p4 + p3 * 2 + p2 + p1 + p0 + q0 + q1 + q2 + q3 + 8) >> 4)
    setPixel(plane, qx - 3 * nx, qy - 3 * ny, (p7 * 3 + p6 + p5 + p4 + p3 + p2 * 2 + p1 + p0 + q0 + q1 + q2 + q3 + q4 + 8) >> 4)
    setPixel(plane, qx - 2 * nx, qy - 2 * ny, (p7 * 2 + p6 + p5 + p4 + p3 + p2 + p1 * 2 + p0 + q0 + q1 + q2 + q3 + q4 + q5 + 8) >> 4)
    setPixel(plane, qx - nx, qy - ny, (p7 + p6 + p5 + p4 + p3 + p2 + p1 + p0 * 2 + q0 + q1 + q2 + q3 + q4 + q5 + q6 + 8) >> 4)
    setPixel(plane, qx, qy, (p6 + p5 + p4 + p3 + p2 + p1 + p0 + q0 * 2 + q1 + q2 + q3 + q4 + q5 + q6 + q7 + 8) >> 4)
    setPixel(plane, qx + nx, qy + ny, (p5 + p4 + p3 + p2 + p1 + p0 + q0 + q1 * 2 + q2 + q3 + q4 + q5 + q6 + q7 * 2 + 8) >> 4)
    setPixel(plane, qx + 2 * nx, qy + 2 * ny, (p4 + p3 + p2 + p1 + p0 + q0 + q1 + q2 * 2 + q3 + q4 + q5 + q6 + q7 * 3 + 8) >> 4)
    setPixel(plane, qx + 3 * nx, qy + 3 * ny, (p3 + p2 + p1 + p0 + q0 + q1 + q2 + q3 * 2 + q4 + q5 + q6 + q7 * 4 + 8) >> 4)
    setPixel(plane, qx + 4 * nx, qy + 4 * ny, (p2 + p1 + p0 + q0 + q1 + q2 + q3 + q4 * 2 + q5 + q6 + q7 * 5 + 8) >> 4)
    setPixel(plane, qx + 5 * nx, qy + 5 * ny, (p1 + p0 + q0 + q1 + q2 + q3 + q4 + q5 * 2 + q6 + q7 * 6 + 8) >> 4)
    setPixel(plane, qx + 6 * nx, qy + 6 * ny, (p0 + q0 + q1 + q2 + q3 + q4 + q5 + q6 * 2 + q7 * 7 + 8) >> 4)
  }
}

interface Threshold {
  lim: number
  mblim: number
  hev: number
}

function thresholds(level: number, sharpness: number): Threshold {
  const shift = (sharpness > 0 ? 1 : 0) + (sharpness > 4 ? 1 : 0)
  let lim = level >> shift
  if (sharpness > 0 && lim > 9 - sharpness) lim = 9 - sharpness
  if (lim < 1) lim = 1
  return { lim, mblim: 2 * (level + 2) + lim, hev: level >> 4 }
}

function selectivelyVertical(
  plane: PlaneView,
  x0: number,
  y0: number,
  xCells: number,
  mask16: bigint,
  mask8: bigint,
  mask4: bigint,
  maskInt: bigint,
  lfl0: (x: number) => number,
  lfl1: (x: number) => number,
  sharpness: number,
): void {
  for (let x = 0; x < xCells; x++) {
    const bit0 = 1n << BigInt(x)
    const bit1 = 1n << BigInt(x + xCells)
    const px = x0 + x * 8
    const level0 = lfl0(x)
    const level1 = lfl1(x)
    const thr0 = thresholds(level0, sharpness)
    const thr1 = thresholds(level1, sharpness)

    if ((mask16 & bit0) !== 0n || (mask16 & bit1) !== 0n) {
      if ((mask16 & bit0) !== 0n) {
        // libvpx's dual 16-tap call uses the first row's thresholds
        // for both rows.
        filter16At(plane, px, y0, 1, 0, 0, 1, thr0.lim, thr0.mblim, thr0.hev)
      }
      if ((mask16 & bit1) !== 0n) {
        const t = (mask16 & bit0) !== 0n ? thr0 : thr1
        filter16At(plane, px, y0 + 8, 1, 0, 0, 1, t.lim, t.mblim, t.hev)
      }
    }
    if ((mask8 & bit0) !== 0n || (mask8 & bit1) !== 0n) {
      if ((mask8 & bit0) !== 0n) {
        filter8At(plane, px, y0, 1, 0, 0, 1, thr0.lim, thr0.mblim, thr0.hev)
      }
      if ((mask8 & bit1) !== 0n) {
        filter8At(plane, px, y0 + 8, 1, 0, 0, 1, thr1.lim, thr1.mblim, thr1.hev)
      }
    }
    if ((mask4 & bit0) !== 0n || (mask4 & bit1) !== 0n) {
      if ((mask4 & bit0) !== 0n) {
        filter4At(plane, px, y0, 1, 0, 0, 1, thr0.lim, thr0.mblim, thr0.hev)
      }
      if ((mask4 & bit1) !== 0n) {
        filter4At(plane, px, y0 + 8, 1, 0, 0, 1, thr1.lim, thr1.mblim, thr1.hev)
      }
    }
    if ((maskInt & bit0) !== 0n) {
      filter4At(plane, px + 4, y0, 1, 0, 0, 1, thr0.lim, thr0.mblim, thr0.hev)
    }
    if ((maskInt & bit1) !== 0n) {
      filter4At(plane, px + 4, y0 + 8, 1, 0, 0, 1, thr1.lim, thr1.mblim, thr1.hev)
    }
  }
}

function selectivelyHorizontal(
  plane: PlaneView,
  x0: number,
  y0: number,
  xCells: number,
  mask16: bigint,
  mask8: bigint,
  mask4: bigint,
  maskInt: bigint,
  lfl: (x: number) => number,
  sharpness: number,
): void {
  let x = 0
  while (x < xCells) {
    const bit = 1n << BigInt(x)
    const next = 1n << BigInt(x + 1)
    const any = (mask16 | mask8 | mask4 | maskInt) & bit
    if (any === 0n) {
      x++
      continue
    }
    const level0 = lfl(x)
    const thr0 = thresholds(level0, sharpness)
    const px = x0 + x * 8
    let count = 1
    if ((mask16 & bit) !== 0n) {
      if (x + 1 < xCells && (mask16 & next) !== 0n) {
        // The dual 16-tap call uses the first boundary's thresholds.
        filter16At(plane, px, y0, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        filter16At(plane, px + 8, y0, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        count = 2
      } else {
        filter16At(plane, px, y0, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
      }
    } else if ((mask8 & bit) !== 0n) {
      if (x + 1 < xCells && (mask8 & next) !== 0n) {
        const thr1 = thresholds(lfl(x + 1), sharpness)
        filter8At(plane, px, y0, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        filter8At(plane, px + 8, y0, 0, 1, 1, 0, thr1.lim, thr1.mblim, thr1.hev)
        if ((maskInt & bit) !== 0n) {
          filter4At(plane, px, y0 + 4, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        }
        if ((maskInt & next) !== 0n) {
          filter4At(plane, px + 8, y0 + 4, 0, 1, 1, 0, thr1.lim, thr1.mblim, thr1.hev)
        }
        count = 2
      } else {
        filter8At(plane, px, y0, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        if ((maskInt & bit) !== 0n) {
          filter4At(plane, px, y0 + 4, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        }
      }
    } else if ((mask4 & bit) !== 0n) {
      if (x + 1 < xCells && (mask4 & next) !== 0n) {
        const thr1 = thresholds(lfl(x + 1), sharpness)
        filter4At(plane, px, y0, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        filter4At(plane, px + 8, y0, 0, 1, 1, 0, thr1.lim, thr1.mblim, thr1.hev)
        if ((maskInt & bit) !== 0n) {
          filter4At(plane, px, y0 + 4, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        }
        if ((maskInt & next) !== 0n) {
          filter4At(plane, px + 8, y0 + 4, 0, 1, 1, 0, thr1.lim, thr1.mblim, thr1.hev)
        }
        count = 2
      } else {
        filter4At(plane, px, y0, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        if ((maskInt & bit) !== 0n) {
          filter4At(plane, px, y0 + 4, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
        }
      }
    } else {
      filter4At(plane, px, y0 + 4, 0, 1, 1, 0, thr0.lim, thr0.mblim, thr0.hev)
    }
    x += count
  }
}

function filterPlane(
  plane: PlaneView,
  mask: Vp9LoopFilterMask,
  sbRow: number,
  sbCol: number,
  miRows: number,
  chroma: boolean,
  sharpness: number,
): void {
  const left = chroma ? mask.leftUv : mask.leftY
  const above = chroma ? mask.aboveUv : mask.aboveY
  const int = chroma ? mask.intUv : mask.intY

  if (!chroma) {
    // Vertical: libvpx works in row pairs, x-major within each pair.
    for (let r = 0; r < 8 && sbRow + r < miRows; r += 2) {
      const shift = BigInt(r * 8)
      selectivelyVertical(
        plane,
        sbCol * 8,
        sbRow * 8 + r * 8,
        8,
        (left[2]! >> shift) & 0xffffn,
        (left[1]! >> shift) & 0xffffn,
        (left[0]! >> shift) & 0xffffn,
        (int >> shift) & 0xffffn,
        (x) => mask.lflY[r * 8 + x]!,
        (x) => mask.lflY[(r + 1) * 8 + x]!,
        sharpness,
      )
    }
    // Horizontal: one 8-cell row per call; row 0's top edge is not
    // filtered, but its internal 4×4 edges still are.
    for (let r = 0; r < 8 && sbRow + r < miRows; r++) {
      const shift = BigInt(r * 8)
      const top = sbRow + r === 0
      selectivelyHorizontal(
        plane,
        sbCol * 8,
        sbRow * 8 + r * 8,
        8,
        top ? 0n : (above[2]! >> shift) & 0xffn,
        top ? 0n : (above[1]! >> shift) & 0xffn,
        top ? 0n : (above[0]! >> shift) & 0xffn,
        (int >> shift) & 0xffn,
        (x) => mask.lflY[r * 8 + x]!,
        sharpness,
      )
    }
    return
  }

  // Chroma: 4×4 cells per superblock. Vertical pairs are (cy0,cy1)
  // and (cy2,cy3); horizontal rows advance one chroma row per call.
  for (let pair = 0; pair < 4; pair += 2) {
    if (sbRow + pair * 2 >= miRows) continue
    selectivelyVertical(
      plane,
      sbCol * 4,
      sbRow * 4 + pair * 8,
      4,
      (left[2]! >> BigInt(pair * 4)) & 0xffn,
      (left[1]! >> BigInt(pair * 4)) & 0xffn,
      (left[0]! >> BigInt(pair * 4)) & 0xffn,
      (int >> BigInt(pair * 4)) & 0xffn,
      (x) => mask.lflY[(pair * 2) * 8 + x * 2]!,
      (x) => mask.lflY[((pair + 1) * 2) * 8 + x * 2]!,
      sharpness,
    )
  }
  for (let cy = 0; cy < 4; cy++) {
    if (sbRow + cy * 2 >= miRows) continue
    const shift = BigInt(cy * 4)
    const top = sbRow === 0 && cy === 0
    const skipInt = sbRow + cy * 2 === miRows - 1
    selectivelyHorizontal(
      plane,
      sbCol * 4,
      sbRow * 4 + cy * 8,
      4,
      top ? 0n : (above[2]! >> shift) & 0xfn,
      top ? 0n : (above[1]! >> shift) & 0xfn,
      top ? 0n : (above[0]! >> shift) & 0xfn,
      skipInt ? 0n : (int >> shift) & 0xfn,
      (x) => mask.lflY[(cy * 2) * 8 + x * 2]!,
      sharpness,
    )
  }
}

/** Run the loop filter over a fully reconstructed frame. A zero
 *  filter level leaves every sample untouched. */
export function loopFilterVp9Frame(
  planes: Vp9Planes,
  header: Vp9UncompressedHeader,
  walk: Vp9FrameWalkResult,
): Vp9Planes {
  if (header.loopFilter.filterLevel === 0) return planes
  const miRows = (header.height + 7) >> 3
  const miCols = (header.width + 7) >> 3
  const y: PlaneView = { data: planes.y, width: planes.width, height: planes.height }
  const u: PlaneView = {
    data: planes.u,
    width: (planes.width + 1) >> 1,
    height: (planes.height + 1) >> 1,
  }
  const v: PlaneView = {
    data: planes.v,
    width: (planes.width + 1) >> 1,
    height: (planes.height + 1) >> 1,
  }
  for (let sbRow = 0; sbRow < miRows; sbRow += 8) {
    for (let sbCol = 0; sbCol < miCols; sbCol += 8) {
      const mask = buildMask(walk, header, sbRow, sbCol, miRows, miCols)
      adjustMask(mask, sbRow, sbCol, miRows, miCols)
      filterPlane(y, mask, sbRow, sbCol, miRows, false, header.loopFilter.sharpness)
      filterPlane(u, mask, sbRow, sbCol, miRows, true, header.loopFilter.sharpness)
      filterPlane(v, mask, sbRow, sbCol, miRows, true, header.loopFilter.sharpness)
    }
  }
  return planes
}
