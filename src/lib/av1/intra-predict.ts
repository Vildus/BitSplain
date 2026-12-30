/**
 * AV1 intra prediction, transliterated from libaom's reconintra.c and
 * aom_dsp/intrapred.c. The edge arrays are rebuilt exactly as the
 * reference does: unavailable neighbours keep 127 (above) / 129
 * (left), a present but short edge is replicated, and directional
 * prediction reads the top-right/bottom-left extensions only when the
 * decoder's own reconstruction order has produced them.
 */
import {
  av1BlockSizeHigh,
  av1BlockSizeWide,
  av1DrIntraDerivative,
  av1FilterIntraTaps,
  av1SmoothWeights,
  av1TxSizeHigh,
  av1TxSizeWide,
} from './tables'

export const AV1_INTRA_MODE = {
  DC: 0,
  V: 1,
  H: 2,
  D45: 3,
  D135: 4,
  D113: 5,
  D157: 6,
  D203: 7,
  D67: 8,
  SMOOTH: 9,
  SMOOTH_V: 10,
  SMOOTH_H: 11,
  PAETH: 12,
} as const

const MODE_TO_ANGLE = [0, 90, 180, 45, 135, 113, 157, 203, 67, 0, 0, 0, 0]

export interface Av1Plane {
  data: Uint8Array
  /** Logical visible dimensions; the stride may include decode padding. */
  width: number
  height: number
  stride: number
  /** Reconstructed-sample mask, one byte per aligned pixel. */
  decoded: Uint8Array
  /** MI-aligned reconstruction dimensions. libaom's frame buffers are
   *  aligned to 8 pixels and intra prediction reads the aligned edge,
   *  even when those samples are outside the visible crop. Optional for
   *  standalone tests; the frame decoder always supplies them. */
  alignedWidth?: number
  alignedHeight?: number
}

function decodedWidth(plane: Av1Plane): number {
  return plane.alignedWidth ?? plane.width
}

function decodedHeight(plane: Av1Plane): number {
  return plane.alignedHeight ?? plane.height
}

const clip8 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v)
const round5 = (v: number): number => Math.floor((v + 16) / 32)
const roundPow2 = (v: number, bits: number): number =>
  Math.floor((v + 2 ** (bits - 1)) / 2 ** bits)

function dxForAngle(angle: number): number {
  if (angle > 0 && angle < 90) return av1DrIntraDerivative[angle]!
  if (angle > 90 && angle < 180) return av1DrIntraDerivative[180 - angle]!
  return 1
}

function dyForAngle(angle: number): number {
  if (angle > 90 && angle < 180) return av1DrIntraDerivative[angle - 90]!
  if (angle > 180 && angle < 270) return av1DrIntraDerivative[270 - angle]!
  return 1
}

function readPx(plane: Av1Plane, x: number, y: number): number {
  if (x < 0 || y < 0 || x >= decodedWidth(plane) || y >= decodedHeight(plane)) return 0
  return plane.data[y * plane.stride + x]!
}

function decodedRun(plane: Av1Plane, x: number, y: number, length: number): boolean {
  if (length <= 0) return true
  const width = decodedWidth(plane)
  if (x < 0 || y < 0 || x >= width || y >= decodedHeight(plane)) return false
  const end = Math.min(width, x + length)
  for (let at = x; at < end; at++) {
    if (!plane.decoded[y * width + at]) return false
  }
  return end === x + length
}

function decodedRunVertical(plane: Av1Plane, x: number, y: number, length: number): boolean {
  if (length <= 0) return true
  const width = decodedWidth(plane)
  const height = decodedHeight(plane)
  if (x < 0 || y < 0 || x >= width || y >= height) return false
  const end = Math.min(height, y + length)
  for (let at = y; at < end; at++) {
    if (!plane.decoded[at * width + x]) return false
  }
  return end === y + length
}

/** The top row and left column used by the non-directional predictors. */
export interface Av1IntraBounds {
  x0: number
  y0: number
  x1: number
  y1: number
}

function planeBounds(plane: Av1Plane, bounds?: Av1IntraBounds): Av1IntraBounds {
  return bounds ?? { x0: 0, y0: 0, x1: plane.width, y1: plane.height }
}

function nonDirectionalEdges(
  plane: Av1Plane,
  txX: number,
  txY: number,
  w: number,
  h: number,
  bounds?: Av1IntraBounds,
): { above: number[]; left: number[]; topLeft: number; hasTop: boolean; hasLeft: boolean } {
  const b = planeBounds(plane, bounds)
  const hasTop = txY > b.y0
  const hasLeft = txX > b.x0
  const nTop = hasTop ? Math.max(0, Math.min(w, b.x1 - txX)) : 0
  const nLeft = hasLeft ? Math.max(0, Math.min(h, b.y1 - txY)) : 0
  const above = new Array<number>(w).fill(127)
  const left = new Array<number>(h).fill(129)
  if (hasTop && nTop > 0) {
    for (let i = 0; i < nTop; i++) above[i] = readPx(plane, txX + i, txY - 1)
    for (let i = nTop; i < w; i++) above[i] = above[nTop - 1]!
  } else if (hasLeft && nLeft > 0) {
    above.fill(readPx(plane, txX - 1, txY))
  }
  if (hasLeft && nLeft > 0) {
    for (let i = 0; i < nLeft; i++) left[i] = readPx(plane, txX - 1, txY + i)
    for (let i = nLeft; i < h; i++) left[i] = left[nLeft - 1]!
  } else if (hasTop && nTop > 0) {
    left.fill(readPx(plane, txX, txY - 1))
  }
  let topLeft: number
  if (hasTop && hasLeft) topLeft = readPx(plane, txX - 1, txY - 1)
  else if (hasTop) topLeft = readPx(plane, txX, txY - 1)
  else if (hasLeft) topLeft = readPx(plane, txX - 1, txY)
  else topLeft = 128
  return { above, left, topLeft, hasTop, hasLeft }
}

function paeth(left: number, top: number, topLeft: number): number {
  const base = top + left - topLeft
  const pLeft = Math.abs(base - left)
  const pTop = Math.abs(base - top)
  const pTopLeft = Math.abs(base - topLeft)
  if (pLeft <= pTop && pLeft <= pTopLeft) return left
  return pTop <= pTopLeft ? top : topLeft
}

function predictNonDirectional(
  plane: Av1Plane,
  out: Uint8Array,
  txX: number,
  txY: number,
  txSize: number,
  mode: number,
  bounds?: Av1IntraBounds,
): void {
  const w = av1TxSizeWide[txSize]!
  const h = av1TxSizeHigh[txSize]!
  const b = planeBounds(plane, bounds)
  const { above, left, topLeft, hasTop, hasLeft } = nonDirectionalEdges(plane, txX, txY, w, h, bounds)
  const nTop = hasTop ? Math.max(0, Math.min(w, b.x1 - txX)) : 0
  const nLeft = hasLeft ? Math.max(0, Math.min(h, b.y1 - txY)) : 0
  let dc = 128
  if (hasLeft && hasTop && nLeft > 0 && nTop > 0) {
    let sum = 0
    for (let i = 0; i < w; i++) sum += above[i]!
    for (let i = 0; i < h; i++) sum += left[i]!
    dc = Math.floor((sum + ((w + h) >> 1)) / (w + h))
  } else if (hasLeft && nLeft > 0) {
    let sum = 0
    for (let i = 0; i < h; i++) sum += left[i]!
    dc = Math.floor((sum + (h >> 1)) / h)
  } else if (hasTop && nTop > 0) {
    let sum = 0
    for (let i = 0; i < w; i++) sum += above[i]!
    dc = Math.floor((sum + (w >> 1)) / w)
  }
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      let value: number
      if (mode === AV1_INTRA_MODE.DC) value = dc
      else if (mode === AV1_INTRA_MODE.V) value = above[c]!
      else if (mode === AV1_INTRA_MODE.H) value = left[r]!
      else if (mode === AV1_INTRA_MODE.PAETH) value = paeth(left[r]!, above[c]!, topLeft)
      else {
        const weightsW = av1SmoothWeights.slice(w - 4, w - 4 + w)
        const weightsH = av1SmoothWeights.slice(h - 4, h - 4 + h)
        const scale = 256
        if (mode === AV1_INTRA_MODE.SMOOTH) {
          const below = left[h - 1]!
          const right = above[w - 1]!
          const pred = weightsH[r]! * above[c]! + (scale - weightsH[r]!) * below +
            weightsW[c]! * left[r]! + (scale - weightsW[c]!) * right
          value = roundPow2(pred, 9)
        } else if (mode === AV1_INTRA_MODE.SMOOTH_V) {
          const below = left[h - 1]!
          value = roundPow2(weightsH[r]! * above[c]! + (scale - weightsH[r]!) * below, 8)
        } else {
          const right = above[w - 1]!
          value = roundPow2(weightsW[c]! * left[r]! + (scale - weightsW[c]!) * right, 8)
        }
      }
      out[r * w + c] = clip8(value)
    }
  }
}

export interface Av1IntraEdgeOptions {
  /** seq.enable_intra_edge_filter: enables edge filtering/upsampling. */
  enabled: boolean
  /** 1 when an above/left neighbour uses a smooth intra mode. */
  type: number
}

const INTRA_EDGE_TAPS = [
  [0, 4, 8, 4, 0],
  [0, 5, 6, 5, 0],
  [2, 4, 4, 4, 2],
]

function intraEdgeStrength(bs0: number, bs1: number, delta: number, type: number): number {
  const d = Math.abs(delta)
  const blkWh = bs0 + bs1
  let strength = 0
  if (type === 0) {
    if (blkWh <= 8) {
      if (d >= 56) strength = 1
    } else if (blkWh <= 12) {
      if (d >= 40) strength = 1
    } else if (blkWh <= 16) {
      if (d >= 40) strength = 1
    } else if (blkWh <= 24) {
      if (d >= 8) strength = 1
      if (d >= 16) strength = 2
      if (d >= 32) strength = 3
    } else if (blkWh <= 32) {
      if (d >= 1) strength = 1
      if (d >= 4) strength = 2
      if (d >= 32) strength = 3
    } else {
      if (d >= 1) strength = 3
    }
  } else {
    if (blkWh <= 8) {
      if (d >= 40) strength = 1
      if (d >= 64) strength = 2
    } else if (blkWh <= 16) {
      if (d >= 20) strength = 1
      if (d >= 48) strength = 2
    } else if (blkWh <= 24) {
      if (d >= 4) strength = 3
    } else {
      if (d >= 1) strength = 3
    }
  }
  return strength
}

function useIntraEdgeUpsample(bs0: number, bs1: number, delta: number, type: number): number {
  const d = Math.abs(delta)
  if (d === 0 || d >= 40) return 0
  return type ? (bs0 + bs1 <= 8 ? 1 : 0) : (bs0 + bs1 <= 16 ? 1 : 0)
}

function filterIntraEdgeAt(
  get: (i: number) => number,
  set: (i: number, v: number) => void,
  start: number,
  size: number,
  strength: number,
): void {
  if (!strength) return
  const kernel = INTRA_EDGE_TAPS[strength - 1]!
  const edge = new Array<number>(size)
  for (let i = 0; i < size; i++) edge[i] = get(start + i)
  for (let i = 1; i < size; i++) {
    let sum = 0
    for (let j = 0; j < 5; j++) {
      const k = Math.max(0, Math.min(size - 1, i - 2 + j))
      sum += edge[k]! * kernel[j]!
    }
    set(start + i, (sum + 8) >> 4)
  }
}

function upsampleIntraEdgeAt(
  get: (i: number) => number,
  set: (i: number, v: number) => void,
  size: number,
): void {
  const input = new Array<number>(size + 3)
  input[0] = get(-1)
  input[1] = get(-1)
  for (let i = 0; i < size; i++) input[i + 2] = get(i)
  input[size + 2] = get(size - 1)
  set(-2, input[0]!)
  for (let i = 0; i < size; i++) {
    const s = -input[i]! + 9 * input[i + 1]! + 9 * input[i + 2]! - input[i + 3]!
    set(2 * i - 1, clip8((s + 8) >> 4))
    set(2 * i, input[i + 2]!)
  }
}

function filterIntraEdges(
  plane: Av1Plane,
  txX: number,
  txY: number,
  w: number,
  h: number,
  bounds?: Av1IntraBounds,
): { above: (i: number) => number; left: (i: number) => number; setAbove: (i: number, v: number) => void; setLeft: (i: number, v: number) => void } {
  const b = planeBounds(plane, bounds)
  const hasTop = txY > b.y0
  const hasLeft = txX > b.x0
  const nTop = hasTop ? Math.max(0, Math.min(w, b.x1 - txX)) : 0
  const nLeft = hasLeft ? Math.max(0, Math.min(h, b.y1 - txY)) : 0
  const above = new Array<number>(w + 2).fill(127)
  const left = new Array<number>(h + 2).fill(129)
  const A = (i: number): number => above[i + 1]!
  const L = (i: number): number => left[i + 1]!
  const setA = (i: number, v: number): void => { above[i + 1] = v }
  const setL = (i: number, v: number): void => { left[i + 1] = v }

  if (nLeft > 0) {
    for (let i = 0; i < nLeft; i++) setL(i, readPx(plane, txX - 1, txY + i))
    for (let i = nLeft; i < h; i++) setL(i, L(i - 1))
  } else if (nTop > 0) {
    const value = readPx(plane, txX, txY - 1)
    for (let i = 0; i < h; i++) setL(i, value)
  }
  if (nTop > 0) {
    for (let i = 0; i < nTop; i++) setA(i, readPx(plane, txX + i, txY - 1))
    for (let i = nTop; i < w; i++) setA(i, A(i - 1))
  } else if (nLeft > 0) {
    const value = readPx(plane, txX - 1, txY)
    for (let i = 0; i < w; i++) setA(i, value)
  }
  let topLeft: number
  if (nTop > 0 && nLeft > 0) topLeft = readPx(plane, txX - 1, txY - 1)
  else if (nTop > 0) topLeft = readPx(plane, txX, txY - 1)
  else if (nLeft > 0) topLeft = readPx(plane, txX - 1, txY)
  else topLeft = 128
  setA(-1, topLeft)
  setL(-1, topLeft)
  return { above: A, left: L, setAbove: setA, setLeft: setL }
}

/** libaom's av1_filter_intra_predictor: two rows by four columns are
 *  produced per 7-tap filter, recursively reading the already-filtered
 *  samples in the same buffer. */
export function predictAv1FilterIntra(
  plane: Av1Plane,
  out: Uint8Array,
  txX: number,
  txY: number,
  txSize: number,
  mode: number,
  bounds?: Av1IntraBounds,
): void {
  const w = av1TxSizeWide[txSize]!
  const h = av1TxSizeHigh[txSize]!
  const { above, left } = filterIntraEdges(plane, txX, txY, w, h, bounds)
  const buffer = new Uint8Array((h + 2) * (w + 2))
  const at = (r: number, c: number): number => buffer[r * (w + 2) + c]!
  const set = (r: number, c: number, v: number): void => { buffer[r * (w + 2) + c] = v }
  set(0, 0, above(-1))
  for (let c = 0; c < w; c++) set(0, c + 1, above(c))
  for (let r = 0; r < h; r++) set(r + 1, 0, left(r))
  const taps = av1FilterIntraTaps[mode]!
  for (let r = 1; r < h + 1; r += 2) {
    for (let c = 1; c < w + 1; c += 4) {
      const p0 = at(r - 1, c - 1)
      const p1 = at(r - 1, c)
      const p2 = at(r - 1, c + 1)
      const p3 = at(r - 1, c + 2)
      const p4 = at(r - 1, c + 3)
      const p5 = at(r, c - 1)
      const p6 = at(r + 1, c - 1)
      for (let k = 0; k < 8; k++) {
        const row = k >> 2
        const col = k & 3
        const t = taps[k]!
        const pr = t[0]! * p0 + t[1]! * p1 + t[2]! * p2 + t[3]! * p3 +
          t[4]! * p4 + t[5]! * p5 + t[6]! * p6
        set(r + row, c + col, clip8((pr + 8) >> 4))
      }
    }
  }
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) out[r * w + c] = at(r + 1, c + 1)
  }
}

function predictDirectional(
  plane: Av1Plane,
  out: Uint8Array,
  txX: number,
  txY: number,
  txSize: number,
  mode: number,
  angleDelta: number,
  edge: Av1IntraEdgeOptions,
  bounds?: Av1IntraBounds,
): void {
  const w = av1TxSizeWide[txSize]!
  const h = av1TxSizeHigh[txSize]!
  const angle = MODE_TO_ANGLE[mode]! + angleDelta
  if (angle === 90 || angle === 180) {
    // Keep the reconstruction bounds: a pure vertical/horizontal mode
    // still reads the aligned edge, not just the visible crop.
    predictNonDirectional(
      plane, out, txX, txY, txSize,
      angle === 90 ? AV1_INTRA_MODE.V : AV1_INTRA_MODE.H,
      bounds,
    )
    return
  }
  const needAbove = angle < 180
  const needLeft = angle > 90
  const needTopRight = angle < 90
  const needBottomLeft = angle > 180
  const b = planeBounds(plane, bounds)
  const { hasTop, hasLeft } = nonDirectionalEdges(plane, txX, txY, w, h, bounds)
  const nTop = hasTop ? Math.max(0, Math.min(w, b.x1 - txX)) : 0
  const nLeft = hasLeft ? Math.max(0, Math.min(h, b.y1 - txY)) : 0
  const OFF = 8
  const size = 2 * (w + h + OFF) + 16
  const above = new Array<number>(size).fill(127)
  const left = new Array<number>(size).fill(129)
  const A = (i: number): number => above[i + OFF]!
  const L = (i: number): number => left[i + OFF]!
  const setA = (i: number, v: number): void => { above[i + OFF] = v }
  const setL = (i: number, v: number): void => { left[i + OFF] = v }

  let topRightCount = -1
  if (needTopRight) {
    const available = Math.max(0, Math.min(w, b.x1 - (txX + w)))
    topRightCount = 0
    if (hasTop && available > 0 && decodedRun(plane, txX + w, txY - 1, available)) {
      topRightCount = available
    }
  }
  let bottomLeftCount = -1
  if (needBottomLeft) {
    const available = Math.max(0, Math.min(h, b.y1 - (txY + h)))
    bottomLeftCount = 0
    if (hasLeft && available > 0 && decodedRunVertical(plane, txX - 1, txY + h, available)) {
      bottomLeftCount = available
    }
  }

  if (needAbove) {
    const needed = w + (topRightCount >= 0 ? h : 0)
    if (hasTop && nTop > 0) {
      for (let i = 0; i < nTop; i++) setA(i, readPx(plane, txX + i, txY - 1))
      let i = nTop
      if (topRightCount > 0) {
        for (; i < nTop + topRightCount; i++) setA(i, readPx(plane, txX + i, txY - 1))
      }
      for (; i < needed; i++) setA(i, A(i - 1))
    } else if (hasLeft && nLeft > 0) {
      const value = readPx(plane, txX - 1, txY)
      for (let i = 0; i < needed; i++) setA(i, value)
    }
  }
  if (needLeft) {
    const needed = h + (bottomLeftCount >= 0 ? w : 0)
    if (hasLeft && nLeft > 0) {
      for (let i = 0; i < nLeft; i++) setL(i, readPx(plane, txX - 1, txY + i))
      let i = nLeft
      if (bottomLeftCount > 0) {
        for (; i < nLeft + bottomLeftCount; i++) setL(i, readPx(plane, txX - 1, txY + i))
      }
      for (; i < needed; i++) setL(i, L(i - 1))
    } else if (hasTop && nTop > 0) {
      const value = readPx(plane, txX, txY - 1)
      for (let i = 0; i < needed; i++) setL(i, value)
    }
  }
  let topLeft: number
  if (hasTop && hasLeft) topLeft = readPx(plane, txX - 1, txY - 1)
  else if (hasTop) topLeft = readPx(plane, txX, txY - 1)
  else if (hasLeft) topLeft = readPx(plane, txX - 1, txY)
  else topLeft = 128
  setA(-1, topLeft)
  setL(-1, topLeft)

  let upsampleAbove = 0
  let upsampleLeft = 0
  if (edge.enabled) {
    const needRight = angle < 90
    const needBottom = angle > 180
    if (needAbove && needLeft && w + h >= 24) {
      const s = L(0) * 5 + A(-1) * 6 + A(0) * 5
      const corner = (s + 8) >> 4
      setA(-1, corner)
      setL(-1, corner)
    }
    if (needAbove && nTop > 0) {
      const strength = intraEdgeStrength(w, h, angle - 90, edge.type)
      const nPx = nTop + 1 + (needRight ? h : 0)
      filterIntraEdgeAt(A, setA, -1, nPx, strength)
    }
    if (needLeft && nLeft > 0) {
      const strength = intraEdgeStrength(h, w, angle - 180, edge.type)
      const nPx = nLeft + 1 + (needBottom ? w : 0)
      filterIntraEdgeAt(L, setL, -1, nPx, strength)
    }
    upsampleAbove = useIntraEdgeUpsample(w, h, angle - 90, edge.type)
    if (needAbove && upsampleAbove) {
      upsampleIntraEdgeAt(A, setA, w + (needRight ? h : 0))
    }
    upsampleLeft = useIntraEdgeUpsample(h, w, angle - 180, edge.type)
    if (needLeft && upsampleLeft) {
      upsampleIntraEdgeAt(L, setL, h + (needBottom ? w : 0))
    }
  }

  const dx = dxForAngle(angle)
  const dy = dyForAngle(angle)
  if (angle < 90) {
    const maxBaseX = (w + h - 1) << upsampleAbove
    const fracBits = 6 - upsampleAbove
    const baseInc = 1 << upsampleAbove
    let x = dx
    for (let r = 0; r < h; r++, x += dx) {
      let base = x >> fracBits
      const shift = ((x << upsampleAbove) & 0x3f) >> 1
      if (base >= maxBaseX) {
        for (let rr = r; rr < h; rr++) {
          for (let c = 0; c < w; c++) out[rr * w + c] = A(maxBaseX)
        }
        return
      }
      for (let c = 0; c < w; c++, base += baseInc) {
        out[r * w + c] = base < maxBaseX
          ? round5(A(base) * (32 - shift) + A(base + 1) * shift)
          : A(maxBaseX)
      }
    }
  } else if (angle < 180) {
    const minBaseX = -(1 << upsampleAbove)
    const fracBitsX = 6 - upsampleAbove
    const fracBitsY = 6 - upsampleLeft
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const y = r + 1
        const x = (c << 6) - y * dx
        const baseX = x >> fracBitsX
        if (baseX >= minBaseX) {
          const shift = ((x * (1 << upsampleAbove)) & 0x3f) >> 1
          out[r * w + c] = round5(A(baseX) * (32 - shift) + A(baseX + 1) * shift)
        } else {
          const yy = (r << 6) - (c + 1) * dy
          const baseY = yy >> fracBitsY
          const shift = ((yy * (1 << upsampleLeft)) & 0x3f) >> 1
          out[r * w + c] = round5(L(baseY) * (32 - shift) + L(baseY + 1) * shift)
        }
      }
    }
  } else {
    const maxBaseY = (w + h - 1) << upsampleLeft
    const fracBits = 6 - upsampleLeft
    const baseInc = 1 << upsampleLeft
    let y = dy
    for (let c = 0; c < w; c++, y += dy) {
      let base = y >> fracBits
      const shift = ((y << upsampleLeft) & 0x3f) >> 1
      for (let r = 0; r < h; r++, base += baseInc) {
        if (base < maxBaseY) {
          out[r * w + c] = round5(L(base) * (32 - shift) + L(base + 1) * shift)
        } else {
          for (let rr = r; rr < h; rr++) out[rr * w + c] = L(maxBaseY)
          break
        }
      }
    }
  }
}

/** Produce one transform block's prediction into `out` (row-major). */
export function predictAv1Intra(
  plane: Av1Plane,
  out: Uint8Array,
  txX: number,
  txY: number,
  txSize: number,
  mode: number,
  angleDelta: number,
  edge: Av1IntraEdgeOptions = { enabled: false, type: 0 },
  bounds?: Av1IntraBounds,
): void {
  // V_PRED and H_PRED become directional as soon as an angle delta
  // moves them off 90/180 degrees (libaom's av1_is_directional_mode
  // covers V..D67, not just the diagonal modes).
  if (mode >= AV1_INTRA_MODE.V && mode <= AV1_INTRA_MODE.D67) {
    predictDirectional(plane, out, txX, txY, txSize, mode, angleDelta, edge, bounds)
  } else {
    predictNonDirectional(plane, out, txX, txY, txSize, mode, bounds)
  }
}

/** Mark a reconstructed TU rectangle as available to later predictors. */
export function markAv1Decoded(
  plane: Av1Plane,
  txX: number,
  txY: number,
  w: number,
  h: number,
): void {
  const width = decodedWidth(plane)
  const xEnd = Math.min(width, txX + w)
  const yEnd = Math.min(decodedHeight(plane), txY + h)
  for (let y = txY; y < yEnd; y++) {
    plane.decoded.fill(1, y * width + txX, y * width + xEnd)
  }
}

// Keep the generated block-size tables reachable; future profile work
// uses them for the 128×128 superblock edge cases.
void av1BlockSizeWide
void av1BlockSizeHigh
