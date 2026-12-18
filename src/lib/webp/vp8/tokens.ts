/**
 * The VP8 residual token decoding (RFC 6386 §13.2/13.3, ported from
 * libwebp's GetCoeffs/ParseResiduals — dwebp IS the oracle, so this
 * follows its code shape exactly). Per macroblock: the Y2 DC block
 * (16×16 luma only), 16 luma blocks, then U and V — each block's
 * tokens read through the context-modeled probability tree, with
 * dequantization applied inline (dq[0] for position 0, dq[1] else).
 *
 * The token bools are decoded QUIET (not recorded) — a real file
 * makes millions of them; the EC-tab walk for tokens is a later
 * stage with its own design.
 */
import type { Vp8BoolDecoder } from './bool-decoder'
import { DEFAULT_TOKEN_PROBS } from './tables'

/** Coefficient-position → probability band (RFC 6386 §13.2). */
const K_BANDS = [0, 1, 2, 3, 6, 4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 7, 0]

/** Decode order → natural (row-major) position. */
export const K_ZIGZAG = [0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15]

/** Large-value category extra-bit probabilities (libwebp kCat3..6). */
const K_CAT3 = [173, 148, 140]
const K_CAT4 = [176, 155, 140, 135]
const K_CAT5 = [180, 157, 141, 134, 130]
const K_CAT6 = [254, 254, 243, 230, 196, 177, 153, 140, 133, 130, 129]
const K_CAT3456 = [K_CAT3, K_CAT4, K_CAT5, K_CAT6]

/**
 * The per-block-type probability tables: [blockType][band][ctx][node]
 * with 17 band slots (position 16 is the sentinel, band 0).
 * Block types: 0 = luma 16×16, 1 = Y2, 2 = chroma, 3 = luma 4×4.
 */
export type Vp8Bands = number[][][][]

export function buildBands(tokenProbs: number[][][][]): Vp8Bands {
  const bands: Vp8Bands = []
  for (let t = 0; t < 4; t++) {
    const rows: number[][][] = []
    for (let b = 0; b < 17; b++) {
      const band = K_BANDS[b]!
      rows.push(tokenProbs[t]![band]!.map((ctx) => [...ctx]))
    }
    bands.push(rows)
  }
  return bands
}

/** The default bands (no header updates). */
export function defaultBands(): Vp8Bands {
  return buildBands(
    DEFAULT_TOKEN_PROBS.map((t) => t.map((band) => band.map((ctx) => [...ctx]))),
  )
}

/** One block's dequant pair: [dc, ac] (libwebp's quant_t). */
export type Vp8Dq = readonly [number, number]

/** One decoded token event (a coefficient, a zero run, an EOB) with
 *  its byte span — the raw material for the per-token steps. */
export interface Vp8TokenEvent {
  bitStart: number
  bitEnd: number
  /** 0 = Y2, 1 = Y, 2 = U, 3 = V. */
  plane: number
  block: number
  kind: 'coeff' | 'zero' | 'eob'
  position: number
  value: number
  dequant?: number
}

/** Called after each token event completes (the EC replay uses it to
 *  slice the recording decoder's bools per event). */
export type Vp8TokenEventHook = (event: Vp8TokenEvent) => void

/**
 * Read one block's coefficients, recording a token event per decoded
 * event (EOB gate, zero runs grouped, each coefficient). Returns the
 * position of the last non-zero coefficient plus one (0 = empty
 * block), libwebp-exact.
 */
function getCoeffs(
  dec: Vp8BoolDecoder,
  probs: number[][][],
  ctx: number,
  dq: Vp8Dq,
  n: number,
  out: Int16Array,
  outOff: number,
  events: Vp8TokenEvent[],
  plane: number,
  block: number,
  onEvent?: Vp8TokenEventHook,
): number {
  const pushEvent = (ev: Omit<Vp8TokenEvent, 'bitStart' | 'bitEnd'>, bitStart: number): void => {
    const end = dec.bytePos() * 8
    // Empty when the token's decisions renormalized nothing — no
    // invented single-bit anchor (the coder pulls whole bytes).
    events.push({ ...ev, bitStart, bitEnd: end })
    onEvent?.(events[events.length - 1]!)
  }
  let p = probs[n]![ctx]!
  for (; n < 16; ++n) {
    const gateStart = dec.bytePos() * 8
    if (dec.decision(p[0]!, 'coeffs EOB') === 0) {
      pushEvent({ plane, block, kind: 'eob', position: n, value: 0 }, gateStart)
      return n // previous coeff was last
    }
    // Zero run: consecutive ZERO tokens, each advancing one position.
    const runFirst = n
    const runStart = dec.bytePos() * 8
    let runLen = 0
    while (dec.decision(p[1]!, 'coeffs zero run') === 0) {
      runLen++
      ++n
      p = probs[n]![0]!
      if (n === 16) break
    }
    if (runLen > 0) {
      pushEvent({ plane, block, kind: 'zero', position: runFirst, value: runLen }, runStart)
      if (n === 16) return 16
    }
    // A non-zero coefficient: its magnitude, then its sign.
    const coeffStart = dec.bytePos() * 8
    let v: number
    const pCtx = probs[n + 1]!
    if (dec.decision(p[2]!, 'coeffs magnitude') === 0) {
      v = 1
      p = pCtx[1]!
    } else {
      // The magnitude tree (libwebp GetLargeValue).
      if (dec.decision(p[3]!, 'coeffs magnitude') === 0) {
        if (dec.decision(p[4]!, 'coeffs magnitude') === 0) {
          v = 2
        } else {
          v = 3 + dec.decision(p[5]!, 'coeffs magnitude')
        }
      } else if (dec.decision(p[6]!, 'coeffs magnitude') === 0) {
        if (dec.decision(p[7]!, 'coeffs magnitude') === 0) {
          v = 5 + dec.decision(159, 'coeffs magnitude')
        } else {
          v = 7 + 2 * dec.decision(165, 'coeffs magnitude')
          v += dec.decision(145, 'coeffs magnitude')
        }
      } else {
        const bit1 = dec.decision(p[8]!, 'coeffs category')
        const bit0 = dec.decision(p[9 + bit1]!, 'coeffs category')
        const cat = 2 * bit1 + bit0
        v = 0
        for (const prob of K_CAT3456[cat]!) {
          v += v + dec.decision(prob, 'coeffs extra bits')
        }
        v += 3 + (8 << cat)
      }
      p = pCtx[2]!
    }
    const dequant = dq[n > 0 ? 1 : 0]
    const token = dec.decision(128, 'coeff sign') === 1 ? -v : v
    out[outOff + K_ZIGZAG[n]!] = token * dequant
    pushEvent({ plane, block, kind: 'coeff', position: n, value: token, dequant }, coeffStart)
  }
  return 16
}

/** libwebp NzCodeBits: a 2-bit per-block code (0 none, 1 DC, 2-3 AC). */
function nzCodeBits(nzCoeffs: number, nz: number, dcNz: number): number {
  return ((nzCoeffs << 2) | (nz > 3 ? 3 : nz > 1 ? 2 : dcNz)) >>> 0
}

/** One macroblock's parsed residual data. */
export interface Vp8MbData {
  /** 384 dequantized coefficients: Y2-merged Y (0..255), U (256..319), V (320..383). */
  coeffs: Int16Array
  /** 2-bit per-Y-block codes, row-major (drives the transform choice). */
  nonZeroY: number
  /** 2-bit per-block codes for U (low byte) and V (next byte). */
  nonZeroUV: number
  /** Total non-zero coefficient count (for step descriptions). */
  nzTotal: number
  /** True when the MB has no coefficients at all (filter f_inner gate). */
  allSkip: boolean
  /** The token events, decode order (the per-token steps). */
  events: Vp8TokenEvent[]
}

export interface Vp8NzState {
  /** Per-column "above" nz bytes (mb->nz), persisting across rows. */
  above: Uint8Array
  /** Per-column "above" Y2-DC nz (mb->nz_dc). */
  aboveDc: Uint8Array
  /** The running "left" nz (left_mb->nz), reset per row. */
  left: number
  /** The running "left" Y2-DC nz (left_mb->nz_dc), reset per row. */
  leftDc: number
}

/**
 * Parse one macroblock's residuals (libwebp ParseResiduals, the Y2
 * path included). `isI4x4` picks the luma block type; the tokens
 * come from `dec` (this MB's row's DCT partition).
 */
export function parseResiduals(
  dec: Vp8BoolDecoder,
  bands: Vp8Bands,
  q: { y1: Vp8Dq; y2: Vp8Dq; uv: Vp8Dq },
  isI4x4: boolean,
  nz: Vp8NzState,
  mbX: number,
  onEvent?: Vp8TokenEventHook,
): Vp8MbData {
  const coeffs = new Int16Array(384)
  const dc = new Int16Array(16)
  const events: Vp8TokenEvent[] = []
  let dst = 0
  let first: number
  let acProbs: number[][][]

  // The above/left context bytes, read whole (the C reads mb->nz /
  // left_mb->nz before overwriting them at the end).
  const aboveIn = nz.above[mbX]!
  const leftIn = nz.left

  if (!isI4x4) {
    // The Y2 block: the 16 luma DCs, Walsh–Hadamard coded.
    const ctx = nz.aboveDc[mbX]! + nz.leftDc
    const nzv = getCoeffs(dec, bands[1]!, ctx, q.y2, 0, dc, 0, events, 0, 0, onEvent)
    nz.aboveDc[mbX] = nz.leftDc = nzv > 0 ? 1 : 0
    if (nzv > 1) {
      // more than just the DC → the full transform
      transformWHT(dc, coeffs, 0)
    } else {
      // only the DC is non-zero → the simplified path
      const dc0 = (dc[0]! + 3) >> 3
      for (let i = 0; i < 16; i++) coeffs[i * 16] = dc0
    }
    first = 1
    acProbs = bands[0]!
  } else {
    first = 0
    acProbs = bands[3]!
  }

  // The 16 luma blocks. The tnz/lnz bit dance is libwebp-exact: the
  // above context is per column, the left per row, and both evolve
  // WITHIN the MB as blocks decode (block (y,x)'s above neighbor is
  // (y−1,x), its left neighbor (y,x−1) — crossing into the
  // neighboring MBs at the edges).
  let tnz = aboveIn & 0x0f
  let lnz = leftIn & 0x0f
  let nonZeroY = 0
  let outTNz = 0
  let outLNz = 0
  for (let y = 0; y < 4; ++y) {
    let l = lnz & 1
    let nzCoeffs = 0
    for (let x = 0; x < 4; ++x) {
      const ctx = l + (tnz & 1)
      const nzv = getCoeffs(dec, acProbs, ctx, q.y1, first, coeffs, dst, events, 1, y * 4 + x, onEvent)
      l = nzv > first ? 1 : 0
      tnz = ((tnz >>> 1) | (l << 7)) >>> 0
      nzCoeffs = nzCodeBits(nzCoeffs, nzv, coeffs[dst] !== 0 ? 1 : 0)
      dst += 16
    }
    tnz >>>= 4
    lnz = ((lnz >>> 1) | (l << 7)) >>> 0
    nonZeroY = ((nonZeroY << 8) | nzCoeffs) >>> 0
  }
  outTNz = tnz
  outLNz = lnz >>> 4

  // The chroma blocks (U then V, 2×2 each).
  let nonZeroUV = 0
  for (let ch = 0; ch < 4; ch += 2) {
    let nzCoeffs = 0
    tnz = aboveIn >>> (4 + ch)
    lnz = leftIn >>> (4 + ch)
    for (let y = 0; y < 2; ++y) {
      let l = lnz & 1
      for (let x = 0; x < 2; ++x) {
        const ctx = l + (tnz & 1)
        const nzv = getCoeffs(dec, bands[2]!, ctx, q.uv, 0, coeffs, dst, events, 2 + ch / 2, y * 2 + x, onEvent)
        l = nzv > 0 ? 1 : 0
        tnz = ((tnz >>> 1) | (l << 3)) >>> 0
        nzCoeffs = nzCodeBits(nzCoeffs, nzv, coeffs[dst] !== 0 ? 1 : 0)
        dst += 16
      }
      tnz >>>= 2
      lnz = ((lnz >>> 1) | (l << 5)) >>> 0
    }
    nonZeroUV |= nzCoeffs << (4 * ch)
    outTNz |= (tnz << 4) << ch
    outLNz |= (lnz & 0xf0) << ch
  }
  nz.above[mbX] = outTNz
  nz.left = outLNz

  let nzTotal = 0
  for (let i = 0; i < 384; i++) if (coeffs[i] !== 0) nzTotal++

  return { coeffs, nonZeroY, nonZeroUV, nzTotal, allSkip: (nonZeroY | nonZeroUV) === 0, events }
}

// ---------------------------------------------------------------------------
// The Walsh–Hadamard transform for the Y2 DC block (libwebp
// TransformWHT_C — dequantized in, per-Y-block DCs out).
// ---------------------------------------------------------------------------

function transformWHT(input: Int16Array, out: Int16Array, outOff: number): void {
  const tmp = new Int32Array(16)
  for (let i = 0; i < 4; ++i) {
    const a0 = input[0 + i]! + input[12 + i]!
    const a1 = input[4 + i]! + input[8 + i]!
    const a2 = input[4 + i]! - input[8 + i]!
    const a3 = input[0 + i]! - input[12 + i]!
    tmp[0 + i] = a0 + a1
    tmp[8 + i] = a0 - a1
    tmp[4 + i] = a3 + a2
    tmp[12 + i] = a3 - a2
  }
  let outAt = outOff
  for (let i = 0; i < 4; ++i) {
    const dc = tmp[0 + i * 4]! + 3 // w/ rounder
    const a0 = dc + tmp[3 + i * 4]!
    const a1 = tmp[1 + i * 4]! + tmp[2 + i * 4]!
    const a2 = tmp[1 + i * 4]! - tmp[2 + i * 4]!
    const a3 = dc - tmp[3 + i * 4]!
    out[outAt] = (a0 + a1) >> 3
    out[outAt + 16] = (a3 + a2) >> 3
    out[outAt + 32] = (a0 - a1) >> 3
    out[outAt + 48] = (a3 - a2) >> 3
    outAt += 64
  }
}
