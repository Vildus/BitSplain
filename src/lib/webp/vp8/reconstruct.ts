/**
 * VP8 reconstruction (S4 of the lossy WebP epic), ported from
 * libwebp's ReconstructRow / dec.c / frame_dec.c — dwebp IS the
 * oracle, so every fixed-point operation matches its C exactly:
 *
 * - intra prediction: the 10 luma 4×4 modes, the 16×16 modes and
 *   the chroma 8×8 modes (edge variants of DC at frame borders),
 *   predicted into a per-MB cache with the above/left samples;
 * - the residual transforms: the fixed-point 4×4 IDCT (two variants
 *   for the paired 4×4 blocks), the DC-only and AC3 shortcuts, the
 *   Y2 inverse Walsh–Hadamard;
 * - the in-loop deblocking filter (simple and normal), with
 *   per-segment/is-4×4 strengths from the frame header;
 * - the final YUV → RGBA conversion with libwebp's "fancy" chroma
 *   upsampling and its exact fixed-point color matrix.
 */
import type { Vp8FrameHeader } from './frame-header'
import type { Vp8MbData } from './tokens'

/** The block cache stride (libwebp BPS). */
const BPS = 32
const Y_OFF = BPS * 1 + 8
const U_OFF = Y_OFF + BPS * 16 + BPS
const V_OFF = U_OFF + 16
const YUV_SIZE = BPS * 17 + BPS * 9

/** The 4×4 block corners inside the MB cache (libwebp kScan). */
const K_SCAN = [
  0 + 0 * BPS, 4 + 0 * BPS, 8 + 0 * BPS, 12 + 0 * BPS,
  0 + 4 * BPS, 4 + 4 * BPS, 8 + 4 * BPS, 12 + 4 * BPS,
  0 + 8 * BPS, 4 + 8 * BPS, 8 + 8 * BPS, 12 + 8 * BPS,
  0 + 12 * BPS, 4 + 12 * BPS, 8 + 12 * BPS, 12 + 12 * BPS,
]

const clip8 = (v: number): number => (v & ~0xff) === 0 ? v : v < 0 ? 0 : 255
const clip1 = clip8
const sclip1 = (v: number): number => (v < -128 ? -128 : v > 127 ? 127 : v)
const sclip2 = (v: number): number => (v < -16 ? -16 : v > 15 ? 15 : v)
const abs0 = (v: number): number => (v < 0 ? -v : v)

// ---------------------------------------------------------------------------
// Transforms (libwebp dec.c). All of them ADD to the prediction.
// ---------------------------------------------------------------------------

/** libwebp's AC3 multiply helpers (x * 20091 >> 16) + x and x * 35468 >> 16. */
const mul1 = (a: number): number => (((a * 20091) >> 16) + a) | 0
const mul2 = (a: number): number => ((a * 35468) >> 16) | 0

/** dst[x + y*BPS] = clip(dst + (v >> 3)). */
function store(buf: Uint8Array, off: number, x: number, y: number, v: number): void {
  const at = off + x + y * BPS
  buf[at] = clip8(buf[at]! + (v >> 3))
}

/** One 4×4 IDCT (libwebp TransformOne_C). */
function transformOne(inAt: number, input: Int16Array, buf: Uint8Array, off: number): void {
  const c = new Int32Array(16)
  for (let i = 0; i < 4; ++i) {
    // vertical pass: column i's four results land at C[4i..4i+3]
    const a = input[inAt + i]! + input[inAt + 8 + i]!
    const b = input[inAt + i]! - input[inAt + 8 + i]!
    const cc = mul2(input[inAt + 4 + i]!) - mul1(input[inAt + 12 + i]!)
    const d = mul1(input[inAt + 4 + i]!) + mul2(input[inAt + 12 + i]!)
    c[4 * i] = a + d
    c[4 * i + 1] = b + cc
    c[4 * i + 2] = b - cc
    c[4 * i + 3] = a - d
  }
  for (let i = 0; i < 4; ++i) {
    // horizontal pass: output row i reads C[i], C[4+i], C[8+i], C[12+i]
    const dc = c[i]! + 4
    const a = dc + c[8 + i]!
    const b = dc - c[8 + i]!
    const cc = mul2(c[4 + i]!) - mul1(c[12 + i]!)
    const d = mul1(c[4 + i]!) + mul2(c[12 + i]!)
    store(buf, off, 0, i, a + d)
    store(buf, off, 1, i, b + cc)
    store(buf, off, 2, i, b - cc)
    store(buf, off, 3, i, a - d)
  }
}

/** The AC3 shortcut (only coefficients 0, 1 and 4 non-zero). */
function transformAC3(inAt: number, input: Int16Array, buf: Uint8Array, off: number): void {
  const a = input[inAt]! + 4
  const c4 = mul2(input[inAt + 4]!)
  const d4 = mul1(input[inAt + 4]!)
  const c1 = mul2(input[inAt + 1]!)
  const d1 = mul1(input[inAt + 1]!)
  const rows = [a + d4, a + c4, a - c4, a - d4]
  for (let y = 0; y < 4; y++) {
    const dc = rows[y]!
    store(buf, off, 0, y, dc + d1)
    store(buf, off, 1, y, dc + c1)
    store(buf, off, 2, y, dc - c1)
    store(buf, off, 3, y, dc - d1)
  }
}

/** The DC-only shortcut: one value everywhere. */
function transformDC(inAt: number, input: Int16Array, buf: Uint8Array, off: number): void {
  const dc = input[inAt]! + 4
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) store(buf, off, x, y, dc)
  }
}

/** Apply the right transform per 2-bit code (libwebp DoTransform). */
function doTransform(bits: number, inAt: number, input: Int16Array, buf: Uint8Array, off: number): void {
  switch (bits >>> 30) {
    case 3:
      transformOne(inAt, input, buf, off)
      break
    case 2:
      transformAC3(inAt, input, buf, off)
      break
    case 1:
      transformDC(inAt, input, buf, off)
      break
    default:
      break
  }
}

/** Chroma: two 4×4 blocks (a 2×2 quadrant each), U or V. */
function doUVTransform(bits: number, inAt: number, input: Int16Array, buf: Uint8Array, off: number): void {
  if ((bits & 0xff) !== 0) {
    if ((bits & 0xaa) !== 0) {
      // full transforms, quadrant by quadrant
      transformOne(inAt + 0 * 16, input, buf, off)
      transformOne(inAt + 1 * 16, input, buf, off + 4)
      transformOne(inAt + 2 * 16, input, buf, off + 4 * BPS)
      transformOne(inAt + 3 * 16, input, buf, off + 4 * BPS + 4)
    } else {
      for (let k = 0; k < 4; k++) {
        if (input[inAt + k * 16] !== 0) transformDC(inAt + k * 16, input, buf, off + (k & 1) * 4 + (k >> 1) * 4 * BPS)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Intra prediction (libwebp filters.c / dec.c predictors). All
// predictors write into the MB cache at `off`; boundary samples are
// at off-BPS (above), off-1 (left).
// ---------------------------------------------------------------------------

const avg2 = (a: number, b: number): number => (a + b + 1) >> 1
const avg3 = (a: number, b: number, c: number): number => (a + 2 * b + c + 2) >> 2

/** The 10 luma 4×4 predictors, indexed by the RFC's B_* mode value. */
const predLuma4: ((buf: Uint8Array, off: number) => void)[] = [
  // B_DC_PRED
  (buf, off) => {
    let dc = 4
    for (let i = 0; i < 4; i++) dc += buf[off + i - BPS]! + buf[off - 1 + i * BPS]!
    dc >>= 3
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) buf[off + x + y * BPS] = dc
  },
  // B_TM_PRED
  trueMotion4,
  // B_VE_PRED
  (buf, off) => {
    const top = off - BPS
    const vals = [
      avg3(buf[top - 1]!, buf[top]!, buf[top + 1]!),
      avg3(buf[top]!, buf[top + 1]!, buf[top + 2]!),
      avg3(buf[top + 1]!, buf[top + 2]!, buf[top + 3]!),
      avg3(buf[top + 2]!, buf[top + 3]!, buf[top + 4]!),
    ]
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) buf[off + x + y * BPS] = vals[x]!
  },
  // B_HE_PRED
  (buf, off) => {
    const A = buf[off - 1 - BPS]!, B = buf[off - 1]!, C = buf[off - 1 + BPS]!
    const D = buf[off - 1 + 2 * BPS]!, E = buf[off - 1 + 3 * BPS]!
    const rows = [avg3(A, B, C), avg3(B, C, D), avg3(C, D, E), avg3(D, E, E)]
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) buf[off + x + y * BPS] = rows[y]!
  },
  // B_LD_PRED (down-left)
  (buf, off) => {
    const top = off - BPS
    const A = buf[top]!, B = buf[top + 1]!, C = buf[top + 2]!, D = buf[top + 3]!
    const E = buf[top + 4]!, F = buf[top + 5]!, G = buf[top + 6]!, H = buf[top + 7]!
    const set = (x: number, y: number, v: number) => (buf[off + x + y * BPS] = v)
    set(0, 0, avg3(A, B, C))
    set(1, 0, avg3(B, C, D)); set(0, 1, avg3(B, C, D))
    set(2, 0, avg3(C, D, E)); set(1, 1, avg3(C, D, E)); set(0, 2, avg3(C, D, E))
    set(3, 0, avg3(D, E, F)); set(2, 1, avg3(D, E, F)); set(1, 2, avg3(D, E, F)); set(0, 3, avg3(D, E, F))
    set(3, 1, avg3(E, F, G)); set(2, 2, avg3(E, F, G)); set(1, 3, avg3(E, F, G))
    set(3, 2, avg3(F, G, H)); set(2, 3, avg3(F, G, H))
    set(3, 3, avg3(G, H, H))
  },
  // B_RD_PRED (down-right)
  (buf, off) => {
    const I = buf[off - 1]!, J = buf[off - 1 + BPS]!, K = buf[off - 1 + 2 * BPS]!, L = buf[off - 1 + 3 * BPS]!
    const X = buf[off - 1 - BPS]!
    const top = off - BPS
    const A = buf[top]!, B = buf[top + 1]!, C = buf[top + 2]!, D = buf[top + 3]!
    const set = (x: number, y: number, v: number) => (buf[off + x + y * BPS] = v)
    set(0, 3, avg3(J, K, L))
    set(1, 3, avg3(I, J, K)); set(0, 2, avg3(I, J, K))
    set(2, 3, avg3(X, I, J)); set(1, 2, avg3(X, I, J)); set(0, 1, avg3(X, I, J))
    set(3, 3, avg3(A, X, I)); set(2, 2, avg3(A, X, I)); set(1, 1, avg3(A, X, I)); set(0, 0, avg3(A, X, I))
    set(3, 2, avg3(B, A, X)); set(2, 1, avg3(B, A, X)); set(1, 0, avg3(B, A, X))
    set(3, 1, avg3(C, B, A)); set(2, 0, avg3(C, B, A))
    set(3, 0, avg3(D, C, B))
  },
  // B_VR_PRED (vertical-right)
  (buf, off) => {
    const I = buf[off - 1]!, J = buf[off - 1 + BPS]!, K = buf[off - 1 + 2 * BPS]!
    const X = buf[off - 1 - BPS]!
    const top = off - BPS
    const A = buf[top]!, B = buf[top + 1]!, C = buf[top + 2]!, D = buf[top + 3]!
    const set = (x: number, y: number, v: number) => (buf[off + x + y * BPS] = v)
    set(0, 0, avg2(X, A)); set(1, 2, avg2(X, A))
    set(1, 0, avg2(A, B)); set(2, 2, avg2(A, B))
    set(2, 0, avg2(B, C)); set(3, 2, avg2(B, C))
    set(3, 0, avg2(C, D))
    set(0, 3, avg3(K, J, I))
    set(0, 2, avg3(J, I, X))
    set(0, 1, avg3(I, X, A)); set(1, 3, avg3(I, X, A))
    set(1, 1, avg3(X, A, B)); set(2, 3, avg3(X, A, B))
    set(2, 1, avg3(A, B, C)); set(3, 3, avg3(A, B, C))
    set(3, 1, avg3(B, C, D))
  },
  // B_VL_PRED (vertical-left)
  (buf, off) => {
    const top = off - BPS
    const A = buf[top]!, B = buf[top + 1]!, C = buf[top + 2]!, D = buf[top + 3]!
    const E = buf[top + 4]!, F = buf[top + 5]!, G = buf[top + 6]!, H = buf[top + 7]!
    const set = (x: number, y: number, v: number) => (buf[off + x + y * BPS] = v)
    set(0, 0, avg2(A, B))
    set(1, 0, avg2(B, C)); set(0, 2, avg2(B, C))
    set(2, 0, avg2(C, D)); set(1, 2, avg2(C, D))
    set(3, 0, avg2(D, E)); set(2, 2, avg2(D, E))
    set(0, 1, avg3(A, B, C))
    set(1, 1, avg3(B, C, D)); set(0, 3, avg3(B, C, D))
    set(2, 1, avg3(C, D, E)); set(1, 3, avg3(C, D, E))
    set(3, 1, avg3(D, E, F)); set(2, 3, avg3(D, E, F))
    set(3, 2, avg3(E, F, G))
    set(3, 3, avg3(F, G, H))
  },
  // B_HD_PRED (horizontal-down)
  (buf, off) => {
    const I = buf[off - 1]!, J = buf[off - 1 + BPS]!, K = buf[off - 1 + 2 * BPS]!, L = buf[off - 1 + 3 * BPS]!
    const X = buf[off - 1 - BPS]!
    const top = off - BPS
    const A = buf[top]!, B = buf[top + 1]!, C = buf[top + 2]!
    const set = (x: number, y: number, v: number) => (buf[off + x + y * BPS] = v)
    set(0, 0, avg2(I, X)); set(2, 1, avg2(I, X))
    set(0, 1, avg2(J, I)); set(2, 2, avg2(J, I))
    set(0, 2, avg2(K, J)); set(2, 3, avg2(K, J))
    set(0, 3, avg2(L, K))
    set(3, 0, avg3(A, B, C))
    set(2, 0, avg3(X, A, B))
    set(1, 0, avg3(I, X, A)); set(3, 1, avg3(I, X, A))
    set(1, 1, avg3(J, I, X)); set(3, 2, avg3(J, I, X))
    set(1, 2, avg3(K, J, I)); set(3, 3, avg3(K, J, I))
    set(1, 3, avg3(L, K, J))
  },
  // B_HU_PRED (horizontal-up)
  (buf, off) => {
    const I = buf[off - 1]!, J = buf[off - 1 + BPS]!, K = buf[off - 1 + 2 * BPS]!, L = buf[off - 1 + 3 * BPS]!
    const set = (x: number, y: number, v: number) => (buf[off + x + y * BPS] = v)
    set(0, 0, avg2(I, J))
    set(2, 0, avg2(J, K)); set(0, 1, avg2(J, K))
    set(2, 1, avg2(K, L)); set(0, 2, avg2(K, L))
    set(1, 0, avg3(I, J, K))
    set(3, 0, avg3(J, K, L)); set(1, 1, avg3(J, K, L))
    set(3, 1, avg3(K, L, L)); set(1, 2, avg3(K, L, L))
    set(3, 2, L); set(2, 2, L); set(0, 3, L); set(1, 3, L); set(2, 3, L); set(3, 3, L)
  },
]

/** TrueMotion (4×4): clip(left + top − topLeft). */
function trueMotion4(buf: Uint8Array, off: number): void {
  const top = off - BPS
  const topLeft = buf[top - 1]!
  for (let y = 0; y < 4; y++) {
    const left = buf[off - 1 + y * BPS]!
    for (let x = 0; x < 4; x++) {
      buf[off + x + y * BPS] = clip1(left + buf[top + x]! - topLeft)
    }
  }
}

/** TrueMotion for 8×8 (chroma) and 16×16 (luma). */
function trueMotion(buf: Uint8Array, off: number, size: number): void {
  const top = off - BPS
  const topLeft = buf[top - 1]!
  for (let y = 0; y < size; y++) {
    const left = buf[off - 1 + y * BPS]!
    for (let x = 0; x < size; x++) {
      buf[off + x + y * BPS] = clip1(left + buf[top + x]! - topLeft)
    }
  }
}

/** Fill a square with a constant. */
function put(buf: Uint8Array, off: number, size: number, v: number): void {
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) buf[off + x + y * BPS] = v
}

/**
 * The 16×16 / chroma-8×8 predictors, indexed by the internal pred
 * order (0 DC, 1 TM, 2 VE, 3 HE, 4 DC-no-top, 5 DC-no-left,
 * 6 DC-no-top-left) — CheckMode maps into this range.
 */
function pred16x16(buf: Uint8Array, off: number, mode: number): void {
  switch (mode) {
    case 0: {
      let dc = 16
      for (let i = 0; i < 16; i++) dc += buf[off - 1 + i * BPS]! + buf[off + i - BPS]!
      put(buf, off, 16, dc >> 5)
      break
    }
    case 1:
      trueMotion(buf, off, 16)
      break
    case 2:
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) buf[off + x + y * BPS] = buf[off + x - BPS]!
      }
      break
    case 3:
      for (let y = 0; y < 16; y++) {
        const v = buf[off - 1 + y * BPS]!
        for (let x = 0; x < 16; x++) buf[off + x + y * BPS] = v
      }
      break
    case 4: {
      let dc = 8
      for (let i = 0; i < 16; i++) dc += buf[off - 1 + i * BPS]!
      put(buf, off, 16, dc >> 4)
      break
    }
    case 5: {
      let dc = 8
      for (let i = 0; i < 16; i++) dc += buf[off + i - BPS]!
      put(buf, off, 16, dc >> 4)
      break
    }
    default:
      put(buf, off, 16, 0x80)
  }
}

function predChroma8(buf: Uint8Array, off: number, mode: number): void {
  switch (mode) {
    case 0: {
      let dc = 8
      for (let i = 0; i < 8; i++) dc += buf[off + i - BPS]! + buf[off - 1 + i * BPS]!
      put(buf, off, 8, dc >> 4)
      break
    }
    case 1:
      trueMotion(buf, off, 8)
      break
    case 2:
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) buf[off + x + y * BPS] = buf[off + x - BPS]!
      }
      break
    case 3:
      for (let y = 0; y < 8; y++) {
        const v = buf[off - 1 + y * BPS]!
        for (let x = 0; x < 8; x++) buf[off + x + y * BPS] = v
      }
      break
    case 4: {
      // DC with no top samples: the left column only
      let dc = 4
      for (let i = 0; i < 8; i++) dc += buf[off - 1 + i * BPS]!
      put(buf, off, 8, dc >> 3)
      break
    }
    case 5: {
      // DC with no left samples: the top row only
      let dc = 4
      for (let i = 0; i < 8; i++) dc += buf[off + i - BPS]!
      put(buf, off, 8, dc >> 3)
      break
    }
    default:
      put(buf, off, 8, 0x80)
  }
}

/** Bitstream ymode/chromamode (0 DC, 1 V, 2 H, 3 TM) → the pred
 *  table's internal order (0 DC, 1 TM, 2 VE, 3 HE). */
const YMODE_TO_PRED: Record<number, number> = { 0: 0, 1: 2, 2: 3, 3: 1 }

/** libwebp CheckMode: B_DC_PRED at frame edges picks its variants. */
function checkMode(mbX: number, mbY: number, mode: number): number {
  if (mode === 0) {
    if (mbX === 0) return mbY === 0 ? 6 : 5
    return mbY === 0 ? 4 : 0
  }
  return mode
}

// ---------------------------------------------------------------------------
// The loop filter (libwebp dec.c, ¶15.2 simple + ¶15.3 normal).
// ---------------------------------------------------------------------------

interface FilterInfo {
  fInner: number
  fILevel: number
  fLimit: number
  hevThresh: number
}

/** libwebp PrecomputeFilterStrengths. */
export function computeFilterStrengths(header: Vp8FrameHeader): FilterInfo[][] {
  // [segment][isI4x4]
  const out: FilterInfo[][] = []
  for (let s = 0; s < 4; s++) {
    let baseLevel: number
    if (header.segmentation.enabled) {
      baseLevel = header.segmentation.filter[s] ?? 0
      if (header.segmentation.featureMode !== 1) baseLevel += header.filter.level
    } else {
      baseLevel = header.filter.level
    }
    const row: FilterInfo[] = []
    for (let i4x4 = 0; i4x4 <= 1; i4x4++) {
      let level = baseLevel
      if (header.filter.deltaEnabled) {
        level += header.filter.refDeltas[0] ?? 0
        if (i4x4) level += header.filter.modeDeltas[0] ?? 0
      }
      level = level < 0 ? 0 : level > 63 ? 63 : level
      const info: FilterInfo = { fInner: i4x4, fILevel: 0, fLimit: 0, hevThresh: 0 }
      if (level > 0) {
        let ilevel = level
        if (header.filter.sharpness > 0) {
          if (header.filter.sharpness > 4) ilevel >>= 2
          else ilevel >>= 1
          if (ilevel > 9 - header.filter.sharpness) ilevel = 9 - header.filter.sharpness
        }
        if (ilevel < 1) ilevel = 1
        info.fILevel = ilevel
        info.fLimit = 2 * level + ilevel
        info.hevThresh = level >= 40 ? 2 : level >= 15 ? 1 : 0
      }
      row.push(info)
    }
    out.push(row)
  }
  return out
}

// The filter kernels, all on (plane, off) with a pixel `step`.

function doFilter2(p: Uint8Array, off: number, step: number): void {
  const p1 = p[off - 2 * step]!, p0 = p[off - step]!, q0 = p[off]!, q1 = p[off + step]!
  const a = 3 * (q0 - p0) + sclip1(p1 - q1)
  const a1 = sclip2((a + 4) >> 3)
  const a2 = sclip2((a + 3) >> 3)
  p[off - step] = clip1(p0 + a2)
  p[off] = clip1(q0 - a1)
}

function doFilter4(p: Uint8Array, off: number, step: number): void {
  const p1 = p[off - 2 * step]!, p0 = p[off - step]!, q0 = p[off]!, q1 = p[off + step]!
  const a = 3 * (q0 - p0)
  const a1 = sclip2((a + 4) >> 3)
  const a2 = sclip2((a + 3) >> 3)
  const a3 = (a1 + 1) >> 1
  p[off - 2 * step] = clip1(p1 + a3)
  p[off - step] = clip1(p0 + a2)
  p[off] = clip1(q0 - a1)
  p[off + step] = clip1(q1 - a3)
}

function doFilter6(p: Uint8Array, off: number, step: number): void {
  const p2 = p[off - 3 * step]!, p1 = p[off - 2 * step]!, p0 = p[off - step]!
  const q0 = p[off]!, q1 = p[off + step]!, q2 = p[off + 2 * step]!
  const a = sclip1(3 * (q0 - p0) + sclip1(p1 - q1))
  const a1 = (27 * a + 63) >> 7
  const a2 = (18 * a + 63) >> 7
  const a3 = (9 * a + 63) >> 7
  p[off - 3 * step] = clip1(p2 + a3)
  p[off - 2 * step] = clip1(p1 + a2)
  p[off - step] = clip1(p0 + a1)
  p[off] = clip1(q0 - a1)
  p[off + step] = clip1(q1 - a2)
  p[off + 2 * step] = clip1(q2 - a3)
}

function hev(p: Uint8Array, off: number, step: number, thresh: number): boolean {
  const p1 = p[off - 2 * step]!, p0 = p[off - step]!, q0 = p[off]!, q1 = p[off + step]!
  return abs0(p1 - p0) > thresh || abs0(q1 - q0) > thresh
}

function needsFilter(p: Uint8Array, off: number, step: number, t: number): boolean {
  const p1 = p[off - 2 * step]!, p0 = p[off - step]!, q0 = p[off]!, q1 = p[off + step]!
  return 4 * abs0(p0 - q0) + abs0(p1 - q1) <= t
}

function needsFilter2(p: Uint8Array, off: number, step: number, t: number, it: number): boolean {
  const p3 = p[off - 4 * step]!, p2 = p[off - 3 * step]!, p1 = p[off - 2 * step]!
  const p0 = p[off - step]!, q0 = p[off]!
  const q1 = p[off + step]!, q2 = p[off + 2 * step]!, q3 = p[off + 3 * step]!
  if (4 * abs0(p0 - q0) + abs0(p1 - q1) > t) return false
  return (
    abs0(p3 - p2) <= it && abs0(p2 - p1) <= it && abs0(p1 - p0) <= it &&
    abs0(q3 - q2) <= it && abs0(q2 - q1) <= it && abs0(q1 - q0) <= it
  )
}

/** Simple filter along a VERTICAL edge (runs horizontally, step 1). */
function simpleFilterVEdge(p: Uint8Array, off: number, stride: number, thresh: number): void {
  const thresh2 = 2 * thresh + 1
  for (let i = 0; i < 16; i++) {
    const at = off + i * stride
    if (needsFilter(p, at, 1, thresh2)) doFilter2(p, at, 1)
  }
}

/** Simple filter along a HORIZONTAL edge (runs vertically, step stride). */
function simpleFilterHEdge(p: Uint8Array, off: number, stride: number, thresh: number): void {
  const thresh2 = 2 * thresh + 1
  for (let i = 0; i < 16; i++) {
    const at = off + i
    if (needsFilter(p, at, stride, thresh2)) doFilter2(p, at, stride)
  }
}

/** Normal filter along a 16- or 8-long edge (libwebp FilterLoop26). */
function filterLoop26(p: Uint8Array, off: number, hstride: number, vstride: number, size: number, thresh: number, ithresh: number, hevThresh: number): void {
  const thresh2 = 2 * thresh + 1
  for (let i = 0; i < size; i++) {
    const at = off + i * vstride
    if (needsFilter2(p, at, hstride, thresh2, ithresh)) {
      if (hev(p, at, hstride, hevThresh)) doFilter2(p, at, hstride)
      else doFilter6(p, at, hstride)
    }
  }
}

/** The lighter inner-edge loop (FilterLoop24: DoFilter4, no 6-tap). */
function filterLoop24(p: Uint8Array, off: number, hstride: number, vstride: number, size: number, thresh: number, ithresh: number, hevThresh: number): void {
  const thresh2 = 2 * thresh + 1
  for (let i = 0; i < size; i++) {
    const at = off + i * vstride
    if (needsFilter2(p, at, hstride, thresh2, ithresh)) {
      if (hev(p, at, hstride, hevThresh)) doFilter2(p, at, hstride)
      else doFilter4(p, at, hstride)
    }
  }
}

import { predictInterMb, type Vp8InterMbInfo } from './inter-predict'

// ---------------------------------------------------------------------------
// The row reconstructor.
// ---------------------------------------------------------------------------

export interface Vp8FilterLevel {
  /** Apply the inner (sub-block) edge filters too. */
  fInner: boolean
  fILevel: number
  fLimit: number
  hevThresh: number
}

export interface Vp8InterReconstruct {
  refs: Record<number, import('./inter-predict').Vp8RefFrame>
  mbs: (Vp8InterMbInfo | null)[]
  /** The frame tag's version bits (bit 0 = bilinear). */
  version: number
  /** Version 3: chroma MVs are full-pel. */
  fullPixel: boolean
  /** The per-MB loop-filter levels (the inter rules). */
  mbFilterLevels?: Vp8FilterLevel[]
}

export interface Vp8MbModeInfo {
  isI4x4: boolean
  /** The 16 luma 4×4 modes (B_PRED) or [ymode] (16×16). */
  imodes: number[]
  uvmode: number
  segment: number
}

export interface Vp8ReconstructInput {
  header: Vp8FrameHeader
  mbW: number
  mbH: number
  /** Per-MB mode info, raster order. */
  modeInfo: Vp8MbModeInfo[]
  /** Per-MB residual data, raster order (or null for skip MBs) —
   *  FILLED PROGRESSIVELY: a row is reconstructable as soon as its
   *  macroblocks' tokens have parsed (the decode interleaves). */
  residuals: (Vp8MbData | null)[]
  /** Per-MB bit-skip flags. */
  bitSkips: boolean[]
  /** Inter frames: the reference buffers and per-MB motion (the
   *  inter prediction path replaces the intra predictors). */
  inter?: Vp8InterReconstruct
  /** Inter frames: the per-MB loop-filter strength/mode class (the
   *  inter rules differ from a keyframe's). */
  mbFilterLevels?: Vp8FilterLevel[]
}

export interface Vp8Planes {
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
  yStride: number
  uvStride: number
}

/** The block's reconstruction for its nz CODE (what the decoder
 *  actually applies): 0 = no transform, 1 = the DC-only shortcut,
 *  2 = the AC3 shortcut (≤ 3 coefficients), 3 = the full IDCT.
 *  Shared by the DCT tab's pipeline view and its exactness test. */
export function vp8TransformForCode(
  code: number,
  coeffs: readonly number[],
  prediction: readonly number[],
): number[] {
  if (code === 0) return [...prediction]
  if (code === 1) {
    const add = (coeffs[0]! + 4) >> 3
    return prediction.map((p) => clip8(p + add))
  }
  if (code === 2) {
    // The AC3 shortcut: only coefficients 0, 1 and 4 can be non-zero.
    const a = coeffs[0]! + 4
    const c4 = mul2(coeffs[4]!)
    const d4 = mul1(coeffs[4]!)
    const c1 = mul2(coeffs[1]!)
    const d1 = mul1(coeffs[1]!)
    const rows = [a + d4, a + c4, a - c4, a - d4]
    const out: number[] = []
    for (let y = 0; y < 4; y++) {
      const dc = rows[y]!
      out.push(
        clip8(prediction[y * 4]! + ((dc + d1) >> 3)),
        clip8(prediction[y * 4 + 1]! + ((dc + c1) >> 3)),
        clip8(prediction[y * 4 + 2]! + ((dc - c1) >> 3)),
        clip8(prediction[y * 4 + 3]! + ((dc - d1) >> 3)),
      )
    }
    return out
  }
  return vp8IdctAdd(coeffs, prediction)
}

/** The IDCT of one 4×4 coefficient block, SIGNED and unclamped —
 *  the residual view's engine (what the coefficients contribute
 *  before the prediction is added and the sum is clamped). */
export function vp8IdctResidual(coeffs: readonly number[]): number[] {
  const c = new Int32Array(16)
  const input = Int16Array.from(coeffs)
  for (let i = 0; i < 4; ++i) {
    const a = input[i]! + input[i + 8]!
    const b = input[i]! - input[i + 8]!
    const cc = mul2(input[i + 4]!) - mul1(input[i + 12]!)
    const d = mul1(input[i + 4]!) + mul2(input[i + 12]!)
    c[4 * i] = a + d
    c[4 * i + 1] = b + cc
    c[4 * i + 2] = b - cc
    c[4 * i + 3] = a - d
  }
  const out: number[] = []
  for (let i = 0; i < 4; ++i) {
    const dc = c[i]! + 4
    const a = dc + c[8 + i]!
    const b = dc - c[8 + i]!
    const cc = mul2(c[4 + i]!) - mul1(c[12 + i]!)
    const d = mul1(c[4 + i]!) + mul2(c[12 + i]!)
    out.push((a + d) >> 3, (b + cc) >> 3, (b - cc) >> 3, (a - d) >> 3)
  }
  return out
}

/** The IDCT of one 4×4 coefficient block ADDED to a prediction —
 *  the partial-coefficient view's engine (JPEG's live IDCT analog):
 *  pass zeros as the prediction to see the residual alone. The
 *  coefficients are natural order (position 0 = DC). */
export function vp8IdctAdd(coeffs: readonly number[], prediction: readonly number[]): number[] {
  const buf = new Uint8Array(BPS * 4)
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) buf[y * BPS + x] = prediction[y * 4 + x] ?? 0
  }
  const input = Int16Array.from(coeffs)
  transformOne(0, input, buf, 0)
  const out: number[] = []
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) out.push(buf[y * BPS + x]!)
  }
  return out
}

/**
 * The per-row frame reconstructor: predict + add residuals into the
 * row cache, copy into BOTH plane sets (the pre-filter copy is the
 * honest "what reconstruction produced" — the exact prediction
 * input for the block views), then deblock the filtered set. The
 * full-plane filtering is bit-identical to libwebp's cache rotation
 * (the previous row's bottom rows are already final when the next
 * row's top edge is filtered).
 *
 * Rows are reconstructed IN ORDER, interleaved with their token
 * decodes (the real decoder's order): construct, then per row —
 * parse its tokens into `residuals`, call reconstructRow(row).
 */
export class Vp8FrameReconstructor {
  private readonly mbW: number
  private readonly mbH: number
  private readonly modeInfo: Vp8MbModeInfo[]
  private readonly residuals: (Vp8MbData | null)[]
  private readonly bitSkips: boolean[]
  private readonly yStride: number
  private readonly uvStride: number
  private readonly filterType: number
  private readonly strengths: ReturnType<typeof computeFilterStrengths>
  private readonly inter?: Vp8InterReconstruct
  private readonly mbFilterLevels?: Vp8FilterLevel[]
  /** The row cache's offsets (BPS-stride Y / interleaved U+V). */
  private readonly yOff = Y_OFF
  private readonly uOff = U_OFF
  private readonly vOff = V_OFF
  private readonly yuvB = new Uint8Array(YUV_SIZE)
  /** Per-MB-column top samples (the row above, pre-filter). */
  private topY: Uint8Array
  private topU: Uint8Array
  private topV: Uint8Array

  /** The reconstruction output BEFORE the loop filter (the exact
   *  prediction inputs; the block views verify against it). */
  readonly preFilter: Vp8Planes
  /** The reconstruction output AFTER the loop filter (the image). */
  readonly planes: Vp8Planes

  constructor(input: Vp8ReconstructInput) {
    this.mbW = input.mbW
    this.mbH = input.mbH
    this.modeInfo = input.modeInfo
    this.residuals = input.residuals
    this.bitSkips = input.bitSkips
    this.yStride = 16 * input.mbW
    this.uvStride = 8 * input.mbW
    this.filterType = input.header.filter.level === 0 ? 0 : input.header.filter.type === 1 ? 1 : 2
    this.strengths = computeFilterStrengths(input.header)
    this.inter = input.inter
    this.mbFilterLevels = input.mbFilterLevels
    this.topY = new Uint8Array(16 * input.mbW)
    this.topU = new Uint8Array(8 * input.mbW)
    this.topV = new Uint8Array(8 * input.mbW)
    const mk = (): Vp8Planes => ({
      y: new Uint8Array(this.yStride * 16 * input.mbH),
      u: new Uint8Array(this.uvStride * 8 * input.mbH),
      v: new Uint8Array(this.uvStride * 8 * input.mbH),
      yStride: this.yStride,
      uvStride: this.uvStride,
    })
    this.preFilter = mk()
    this.planes = mk()
  }

  /** Reconstruct + deblock ONE macroblock row (in order). */
  reconstructRow(mbY: number): void {
    const { mbW, mbH, yuvB, yOff, uOff, vOff, modeInfo, residuals, bitSkips, strengths } = this
    const yStride = this.yStride
    const uvStride = this.uvStride
    const topY = this.topY
    const topU = this.topU
    const topV = this.topV
    const filterType = this.filterType
    {
    // The left edge of the cache starts as 129 each row.
    for (let j = 0; j < 16; j++) yuvB[yOff + j * BPS - 1] = 129
    for (let j = 0; j < 8; j++) {
      yuvB[uOff + j * BPS - 1] = 129
      yuvB[vOff + j * BPS - 1] = 129
    }
    if (mbY > 0) {
      yuvB[yOff - 1 - BPS] = yuvB[uOff - 1 - BPS] = yuvB[vOff - 1 - BPS] = 129
    } else {
      // the whole top strip (incl. 4 top-right pixels) is 127
      yuvB.fill(127, yOff - BPS - 1, yOff - BPS - 1 + 16 + 4 + 1)
      yuvB.fill(127, uOff - BPS - 1, uOff - BPS - 1 + 8 + 1)
      yuvB.fill(127, vOff - BPS - 1, vOff - BPS - 1 + 8 + 1)
    }

    for (let mbX = 0; mbX < mbW; mbX++) {
      const mbIdx = mbY * mbW + mbX
      const mi = modeInfo[mbIdx]!
      const res = residuals[mbIdx]

      // Rotate in the left samples from the previously decoded MB.
      if (mbX > 0) {
        for (let j = -1; j < 16; j++) {
          yuvB.copyWithin(yOff + j * BPS - 4, yOff + j * BPS + 12, yOff + j * BPS + 16)
        }
        for (let j = -1; j < 8; j++) {
          yuvB.copyWithin(uOff + j * BPS - 4, uOff + j * BPS + 4, uOff + j * BPS + 8)
          yuvB.copyWithin(vOff + j * BPS - 4, vOff + j * BPS + 4, vOff + j * BPS + 8)
        }
      }

      // Bring the top samples into the cache.
      if (mbY > 0) {
        yuvB.set(topY.subarray(mbX * 16, mbX * 16 + 16), yOff - BPS)
        yuvB.set(topU.subarray(mbX * 8, mbX * 8 + 8), uOff - BPS)
        yuvB.set(topV.subarray(mbX * 8, mbX * 8 + 8), vOff - BPS)
      }

      const coeffs = res ? res.coeffs : null
      let bits = res ? res.nonZeroY : 0
      const interMb = this.inter?.mbs[mbIdx] ?? null

      if (interMb?.isInter) {
        // The reference-frame prediction (the whole MB, or the 16
        // sub-blocks of a SPLITMV) lands in the cache first; the
        // residual transforms then add into it exactly like the
        // 16×16 intra path.
        predictInterMb(
          yuvB,
          yOff,
          uOff,
          vOff,
          BPS,
          mbX,
          mbY,
          interMb,
          this.inter!.refs,
          this.inter!.version,
          this.inter!.fullPixel,
        )
        if (bits !== 0) {
          for (let n = 0; n < 16; n++, bits = (bits << 2) >>> 0) {
            doTransform(bits, n * 16, coeffs!, yuvB, yOff + K_SCAN[n]!)
          }
        }
      } else if (mi.isI4x4) {
        // The 4 top-right pixels (from the next MB's top, or the
        // last top pixel at the right border), replicated below.
        const tr = yOff - BPS + 16
        if (mbY > 0) {
          if (mbX >= mbW - 1) {
            const lastTop = yuvB[yOff - BPS + 15]!
            yuvB.fill(lastTop, tr, tr + 4)
          } else {
            yuvB.set(topY.subarray((mbX + 1) * 16, (mbX + 1) * 16 + 4), tr)
          }
        }
        // replicate the top-right pixels below. Careful: the C
        // indexes a uint32_t* with [BPS], so [k*BPS] is k*4 ROWS
        // down — the rows just above block rows 1..3, which the
        // rightmost blocks' down-left/vertical-left predictors read.
        yuvB.copyWithin(tr + 4 * BPS, tr, tr + 4)
        yuvB.copyWithin(tr + 8 * BPS, tr, tr + 4)
        yuvB.copyWithin(tr + 12 * BPS, tr, tr + 4)

        for (let n = 0; n < 16; n++, bits = (bits << 2) >>> 0) {
          const off = yOff + K_SCAN[n]!
          predLuma4[mi.imodes[n]!]!(yuvB, off)
          if (coeffs) doTransform(bits, n * 16, coeffs, yuvB, off)
        }
      } else {
        // 16×16 luma
        const predFunc = checkMode(mbX, mbY, YMODE_TO_PRED[mi.imodes[0]!] ?? 0)
        pred16x16(yuvB, yOff, predFunc)
        if (bits !== 0) {
          for (let n = 0; n < 16; n++, bits = (bits << 2) >>> 0) {
            doTransform(bits, n * 16, coeffs!, yuvB, yOff + K_SCAN[n]!)
          }
        }
      }

      // Chroma. Inter MBs already have their U/V prediction in the
      // cache (predictInterMb above); intra MBs predict from the
      // reconstructed neighbors.
      {
        const bitsUV = res ? res.nonZeroUV : 0
        if (!interMb?.isInter) {
          const predFunc = checkMode(mbX, mbY, YMODE_TO_PRED[mi.uvmode] ?? 0)
          predChroma8(yuvB, uOff, predFunc)
          predChroma8(yuvB, vOff, predFunc)
        }
        if (coeffs) {
          doUVTransform(bitsUV >>> 0, 16 * 16, coeffs, yuvB, uOff)
          doUVTransform(bitsUV >>> 8, 20 * 16, coeffs, yuvB, vOff)
        }
      }

      // Stash away the bottom row as the next row's top samples.
      if (mbY < mbH - 1) {
        for (let j = 0; j < 16; j++) {
          topY[mbX * 16 + j] = yuvB[yOff + j + 15 * BPS]!
        }
        for (let j = 0; j < 8; j++) {
          topU[mbX * 8 + j] = yuvB[uOff + j + 7 * BPS]!
          topV[mbX * 8 + j] = yuvB[vOff + j + 7 * BPS]!
        }
      }

      // Copy the reconstructed samples to BOTH plane sets (the
      // pre-filter copy is the prediction input; the filtered copy
      // gets deblocked below).
      const yOut = mbY * 16 * yStride + mbX * 16
      const uvOut = mbY * 8 * uvStride + mbX * 8
      for (const target of [this.preFilter, this.planes]) {
        for (let j = 0; j < 16; j++) {
          target.y.set(yuvB.subarray(yOff + j * BPS, yOff + j * BPS + 16), yOut + j * yStride)
        }
        for (let j = 0; j < 8; j++) {
          target.u.set(yuvB.subarray(uOff + j * BPS, uOff + j * BPS + 8), uvOut + j * uvStride)
          target.v.set(yuvB.subarray(vOff + j * BPS, vOff + j *BPS + 8), uvOut + j * uvStride)
        }
      }
    }

    // ---- FilterRow: deblock this MB row on the FILTERED planes ----
    const y = this.planes.y
    const u = this.planes.u
    const v = this.planes.v
    if (this.filterType > 0) {
      for (let mbX = 0; mbX < mbW; mbX++) {
        const mbIdx = mbY * mbW + mbX
        const mi = modeInfo[mbIdx]!
        const res = residuals[mbIdx]
        // Inter frames carry their per-MB levels (the ref/mode delta
        // rules + the INTER hev table); keyframes use the segment
        // table (the keyframe formula).
        let fInner: number
        let limit: number
        let ilevel: number
        let hevThresh: number
        const mbLevels = this.inter?.mbFilterLevels ?? this.mbFilterLevels
        if (mbLevels) {
          const fl = mbLevels[mbIdx]!
          fInner = fl.fInner ? 1 : 0
          limit = fl.fLimit
          ilevel = fl.fILevel
          hevThresh = fl.hevThresh
        } else {
          // f_inner: the is-4x4 default, or "has any coefficients".
          const skip = bitSkips[mbIdx] || (res ? res.allSkip : true)
          const f = strengths[mi.segment]![mi.isI4x4 ? 1 : 0]!
          fInner = f.fInner | (skip ? 0 : 1)
          limit = f.fLimit
          ilevel = f.fILevel
          hevThresh = f.hevThresh
        }
        if (limit === 0) continue
        const yDst = mbY * 16 * yStride + mbX * 16
        const uDst = mbY * 8 * uvStride + mbX * 8
        if (filterType === 1) {
          // simple: luma only, 2-tap
          if (mbX > 0) simpleFilterVEdge(y, yDst, yStride, limit + 4)
          if (fInner) {
            for (let k = 1; k <= 3; k++) {
              simpleFilterVEdge(y, yDst + 4 * k, yStride, limit)
            }
          }
          if (mbY > 0) simpleFilterHEdge(y, yDst, yStride, limit + 4)
          if (fInner) {
            for (let k = 1; k <= 3; k++) {
              simpleFilterHEdge(y, yDst + 4 * k * yStride, yStride, limit)
            }
          }
        } else {
          // normal (complex): luma + both chroma planes
          if (mbX > 0) {
            // the left MB edge (a vertical edge, filtered horizontally)
            filterLoop26(y, yDst, 1, yStride, 16, limit + 4, ilevel, hevThresh)
            filterLoop26(u, uDst, 1, uvStride, 8, limit + 4, ilevel, hevThresh)
            filterLoop26(v, uDst, 1, uvStride, 8, limit + 4, ilevel, hevThresh)
          }
          if (fInner) {
            // the three inner vertical edges (columns 4, 8, 12)
            for (let k = 1; k <= 3; k++) {
              filterLoop24(y, yDst + 4 * k, 1, yStride, 16, limit, ilevel, hevThresh)
            }
            filterLoop24(u, uDst + 4, 1, uvStride, 8, limit, ilevel, hevThresh)
            filterLoop24(v, uDst + 4, 1, uvStride, 8, limit, ilevel, hevThresh)
          }
          if (mbY > 0) {
            // the top MB edge (a horizontal edge, filtered vertically)
            filterLoop26(y, yDst, yStride, 1, 16, limit + 4, ilevel, hevThresh)
            filterLoop26(u, uDst, uvStride, 1, 8, limit + 4, ilevel, hevThresh)
            filterLoop26(v, uDst, uvStride, 1, 8, limit + 4, ilevel, hevThresh)
          }
          if (fInner) {
            // the three inner horizontal edges (rows 4, 8, 12)
            for (let k = 1; k <= 3; k++) {
              filterLoop24(y, yDst + 4 * k * yStride, yStride, 1, 16, limit, ilevel, hevThresh)
            }
            filterLoop24(u, uDst + 4 * uvStride, uvStride, 1, 8, limit, ilevel, hevThresh)
            filterLoop24(v, uDst + 4 * uvStride, uvStride, 1, 8, limit, ilevel, hevThresh)
          }
        }
      }
    }
  }

  }
}

// ---------------------------------------------------------------------------
// YUV → RGBA (libwebp yuv.h + the fancy upsampler, both bit-exact).
// ---------------------------------------------------------------------------

/** libwebp MultHi + VP8Clip8 (YUV_FIX2 = 6). */
const multHi = (v: number, coeff: number): number => (v * coeff) >> 8
const clipYuv = (v: number): number => ((v & ~16383) === 0 ? v >> 6 : v < 0 ? 0 : 255)

const yuvToR = (yy: number, vv: number): number => clipYuv(multHi(yy, 19077) + multHi(vv, 26149) - 14234)
const yuvToG = (yy: number, uu: number, vv: number): number =>
  clipYuv(multHi(yy, 19077) - multHi(uu, 6419) - multHi(vv, 13320) + 8708)
const yuvToB = (yy: number, uu: number): number => clipYuv(multHi(yy, 19077) + multHi(uu, 33050) - 17685)

/**
 * One fancy-upsampler line pair (libwebp UpsampleRgbLinePair logic,
 * u and v handled as plain values — the 32-bit packing in C is
 * bit-identical). Writes RGB into two RGBA rows (alpha 255).
 */
function upsampleLinePair(
  topY: Uint8Array, topYAt: number,
  bottomY: Uint8Array | null, bottomYAt: number,
  topU: Uint8Array, topUAt: number, topV: Uint8Array, topVAt: number,
  curU: Uint8Array, curUAt: number, curV: Uint8Array, curVAt: number,
  rgba: Uint8Array, topDst: number, bottomDst: number,
  len: number,
): void {
  const write = (dstAt: number, y: number, uu: number, vv: number): void => {
    rgba[dstAt] = yuvToR(y, vv)
    rgba[dstAt + 1] = yuvToG(y, uu, vv)
    rgba[dstAt + 2] = yuvToB(y, uu)
    rgba[dstAt + 3] = 255
  }
  let tlU = topU[topUAt]!, tlV = topV[topVAt]!
  let lU = curU[curUAt]!, lV = curV[curVAt]!
  {
    // leftmost pixel: 3:1 toward the current row
    write(topDst, topY[topYAt]!, (3 * tlU + lU + 2) >> 2, (3 * tlV + lV + 2) >> 2)
    if (bottomY) {
      write(bottomDst, bottomY[bottomYAt]!, (3 * lU + tlU + 2) >> 2, (3 * lV + tlV + 2) >> 2)
    }
  }
  const lastPixelPair = (len - 1) >> 1
  for (let x = 1; x <= lastPixelPair; ++x) {
    const tU = topU[topUAt + x]!, tV = topV[topVAt + x]!
    const uvU = curU[curUAt + x]!, uvV = curV[curVAt + x]!
    // the two diagonals (4x4 bilinear with the 9/3/3/1 kernel)
    const avgU = tlU + tU + lU + uvU + 8
    const avgV = tlV + tV + lV + uvV + 8
    const d12U = (avgU + 2 * (tU + lU)) >> 3
    const d12V = (avgV + 2 * (tV + lV)) >> 3
    const d03U = (avgU + 2 * (tlU + uvU)) >> 3
    const d03V = (avgV + 2 * (tlV + uvV)) >> 3
    write(topDst + (2 * x - 1) * 4, topY[topYAt + 2 * x - 1]!, (d12U + tlU) >> 1, (d12V + tlV) >> 1)
    write(topDst + 2 * x * 4, topY[topYAt + 2 * x]!, (d03U + tU) >> 1, (d03V + tV) >> 1)
    if (bottomY) {
      write(bottomDst + (2 * x - 1) * 4, bottomY[bottomYAt + 2 * x - 1]!, (d03U + lU) >> 1, (d03V + lV) >> 1)
      write(bottomDst + (2 * x + 0) * 4, bottomY[bottomYAt + 2 * x]!, (d12U + uvU) >> 1, (d12V + uvV) >> 1)
    }
    tlU = tU
    tlV = tV
    lU = uvU
    lV = uvV
  }
  if ((len & 1) === 0) {
    // rightmost pixel (even widths)
    write(topDst + (len - 1) * 4, topY[topYAt + len - 1]!, (3 * tlU + lU + 2) >> 2, (3 * tlV + lV + 2) >> 2)
    if (bottomY) {
      write(bottomDst + (len - 1) * 4, bottomY[bottomYAt + len - 1]!, (3 * lU + tlU + 2) >> 2, (3 * lV + tlV + 2) >> 2)
    }
  }
}

/**
 * The final conversion: fancy-upsampled YUV → RGBA, cropped to the
 * picture size (libwebp EmitFancyRGB for the whole frame).
 */
export function planesToRgba(planes: Vp8Planes, width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  const { y, u, v, yStride, uvStride } = planes
  const rowY = (r: number): number => r * yStride
  const rowUV = (r: number): number => r * uvStride

  // First line: chroma mirrored at the boundary.
  upsampleLinePair(
    y, rowY(0), null, 0,
    u, rowUV(0), v, rowUV(0),
    u, rowUV(0), v, rowUV(0),
    rgba, 0, 0, width,
  )
  // Row pairs (2r+1, 2r+2) with chroma rows (r, r+1).
  for (let r = 0; 2 * r + 2 <= height - 1; r++) {
    upsampleLinePair(
      y, rowY(2 * r + 1), y, rowY(2 * r + 2),
      u, rowUV(r), v, rowUV(r),
      u, rowUV(r + 1), v, rowUV(r + 1),
      rgba, (2 * r + 1) * width * 4, (2 * r + 2) * width * 4, width,
    )
  }
  // The last row of even-height pictures: chroma mirrored.
  if ((height & 1) === 0) {
    const r = height / 2 - 1
    upsampleLinePair(
      y, rowY(height - 1), null, 0,
      u, rowUV(r), v, rowUV(r),
      u, rowUV(r), v, rowUV(r),
      rgba, (height - 1) * width * 4, 0, width,
    )
  }
  return rgba
}
