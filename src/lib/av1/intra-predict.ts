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
  /** Reconstructed-sample mask, one byte per logical pixel. */
  decoded: Uint8Array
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
  if (x < 0 || y < 0 || x >= plane.width || y >= plane.height) return 0
  return plane.data[y * plane.stride + x]!
}

function decodedRun(plane: Av1Plane, x: number, y: number, length: number): boolean {
  if (length <= 0) return true
  if (x < 0 || y < 0 || x >= plane.width || y >= plane.height) return false
  const end = Math.min(plane.width, x + length)
  for (let at = x; at < end; at++) {
    if (!plane.decoded[y * plane.width + at]) return false
  }
  return end === x + length
}

/** The top row and left column used by the non-directional predictors. */
function nonDirectionalEdges(
  plane: Av1Plane,
  txX: number,
  txY: number,
  w: number,
  h: number,
): { above: number[]; left: number[]; topLeft: number; hasTop: boolean; hasLeft: boolean } {
  const hasTop = txY > 0
  const hasLeft = txX > 0
  const nTop = hasTop ? Math.min(w, plane.width - txX) : 0
  const nLeft = hasLeft ? Math.min(h, plane.height - txY) : 0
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
): void {
  const w = av1TxSizeWide[txSize]!
  const h = av1TxSizeHigh[txSize]!
  const { above, left, topLeft, hasTop, hasLeft } = nonDirectionalEdges(plane, txX, txY, w, h)
  const nTop = hasTop ? Math.min(w, plane.width - txX) : 0
  const nLeft = hasLeft ? Math.min(h, plane.height - txY) : 0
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

function predictDirectional(
  plane: Av1Plane,
  out: Uint8Array,
  txX: number,
  txY: number,
  txSize: number,
  mode: number,
  angleDelta: number,
): void {
  const w = av1TxSizeWide[txSize]!
  const h = av1TxSizeHigh[txSize]!
  const angle = MODE_TO_ANGLE[mode]! + angleDelta
  if (angle === 90 || angle === 180) {
    predictNonDirectional(plane, out, txX, txY, txSize, angle === 90 ? AV1_INTRA_MODE.V : AV1_INTRA_MODE.H)
    return
  }
  const needAbove = angle < 180
  const needLeft = angle > 90
  const needTopRight = angle < 90
  const needBottomLeft = angle > 180
  const { hasTop, hasLeft } = nonDirectionalEdges(plane, txX, txY, w, h)
  const nTop = hasTop ? Math.min(w, plane.width - txX) : 0
  const nLeft = hasLeft ? Math.min(h, plane.height - txY) : 0
  const OFF = 8
  const above = new Array<number>(w + h + 2 * OFF + 8).fill(127)
  const left = new Array<number>(w + h + 2 * OFF + 8).fill(129)
  const A = (i: number): number => above[i + OFF]!
  const L = (i: number): number => left[i + OFF]!
  const setA = (i: number, v: number): void => { above[i + OFF] = v }
  const setL = (i: number, v: number): void => { left[i + OFF] = v }

  let topRightCount = -1
  if (needTopRight) {
    const available = Math.min(w, plane.width - (txX + w))
    topRightCount = 0
    if (hasTop && available > 0 && decodedRun(plane, txX + w, txY - 1, available)) {
      topRightCount = available
    }
  }
  let bottomLeftCount = -1
  if (needBottomLeft) {
    const available = Math.min(h, plane.height - (txY + h))
    bottomLeftCount = 0
    if (hasLeft && available > 0 && decodedRun(plane, txX - 1, txY + h, available)) {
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

  const dx = dxForAngle(angle)
  const dy = dyForAngle(angle)
  const maxBaseX = w + h - 1
  const maxBaseY = w + h - 1
  if (angle < 90) {
    let x = dx
    for (let r = 0; r < h; r++, x += dx) {
      const base = x >> 6
      const shift = (x & 0x3f) >> 1
      if (base >= maxBaseX) {
        for (let rr = r; rr < h; rr++) {
          for (let c = 0; c < w; c++) out[rr * w + c] = A(maxBaseX)
        }
        return
      }
      for (let c = 0; c < w; c++) {
        const b = base + c
        out[r * w + c] = b < maxBaseX
          ? round5(A(b) * (32 - shift) + A(b + 1) * shift)
          : A(maxBaseX)
      }
    }
  } else if (angle < 180) {
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const y = r + 1
        const x = (c << 6) - y * dx
        const baseX = x >> 6
        if (baseX >= -1) {
          const shift = (x & 0x3f) >> 1
          out[r * w + c] = round5(A(baseX) * (32 - shift) + A(baseX + 1) * shift)
        } else {
          const yy = (r << 6) - (c + 1) * dy
          const baseY = yy >> 6
          const shift = (yy & 0x3f) >> 1
          out[r * w + c] = round5(L(baseY) * (32 - shift) + L(baseY + 1) * shift)
        }
      }
    }
  } else {
    let y = dy
    for (let c = 0; c < w; c++, y += dy) {
      const base = y >> 6
      const shift = (y & 0x3f) >> 1
      for (let r = 0; r < h; r++) {
        const b = base + r
        if (b < maxBaseY) {
          out[r * w + c] = round5(L(b) * (32 - shift) + L(b + 1) * shift)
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
): void {
  if (mode === AV1_INTRA_MODE.DC || mode === AV1_INTRA_MODE.V || mode === AV1_INTRA_MODE.H ||
      mode >= AV1_INTRA_MODE.SMOOTH) {
    predictNonDirectional(plane, out, txX, txY, txSize, mode)
  } else {
    predictDirectional(plane, out, txX, txY, txSize, mode, angleDelta)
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
  const xEnd = Math.min(plane.width, txX + w)
  const yEnd = Math.min(plane.height, txY + h)
  for (let y = txY; y < yEnd; y++) {
    plane.decoded.fill(1, y * plane.width + txX, y * plane.width + xEnd)
  }
}

// Keep the generated block-size tables reachable; future profile work
// uses them for the 128×128 superblock edge cases.
void av1BlockSizeWide
void av1BlockSizeHigh
