/**
 * AAC's inverse filterbank: the reference's folded IMDCT followed by
 * its exact window/overlap state machine. Long windows are 1024/960
 * samples and short windows 128/120; the folded IMDCT emits the same
 * non-redundant N samples FFmpeg's av_tx half-length inverse produces.
 *
 * The window math is kept identical in structure to the reference:
 * long-to-long and short-to-short are the two cases, with the
 * long-start/stop transitions handled as the short case.
 */
export interface AacWindowState {
  saved: Float64Array
  prevWindowSequence: 0 | 1 | 2 | 3
  prevWindowShape: number
}

interface CosTables {
  down: Float64Array
  up: Float64Array
}

const cosCache = new Map<number, CosTables>()
const windowCache = new Map<string, Float64Array>()

function cosTables(n: number): CosTables {
  const hit = cosCache.get(n)
  if (hit) return hit
  const half = n >> 1
  const phase = Math.PI / (4 * n)
  const down = new Float64Array(half * n)
  const up = new Float64Array(half * n)
  for (let i = 0; i < half; i++) {
    const ad = (2 * n - 2 * i - 1) * phase
    const au = (3 * n + 2 * i + 1) * phase
    for (let j = 0; j < n; j++) {
      const a = 2 * j + 1
      down[i * n + j] = Math.cos(a * ad)
      up[i * n + j] = Math.cos(a * au)
    }
  }
  const tables = { down, up }
  cosCache.set(n, tables)
  return tables
}

/**
 * The reference's half-length inverse MDCT: N coefficients → N folded
 * time samples, with scale 1/N/32768 (FFmpeg's float MDCT scale).
 */
export function imdctFolded(
  coeffs: Float64Array,
  coeffOffset: number,
  n: number,
  out: Float64Array,
  outOffset: number,
): void {
  const { down, up } = cosTables(n)
  const half = n >> 1
  const scale = 1 / (n * 32768)
  for (let i = 0; i < half; i++) {
    let d = 0
    let u = 0
    const row = i * n
    for (let j = 0; j < n; j++) {
      const c = coeffs[coeffOffset + j]!
      d += c * down[row + j]!
      u += c * up[row + j]!
    }
    out[outOffset + i] = d * scale
    out[outOffset + i + half] = -u * scale
  }
}

function besselI0(x: number): number {
  // Series I0(x) = Σ ((x/2)^2)^k / (k!)². The KBD alpha values used by
  // AAC keep x below ~13, where this converges quickly and accurately.
  const y = (x * x) / 4
  let term = 1
  let sum = 1
  for (let k = 1; k < 64; k++) {
    term *= y / (k * k)
    sum += term
    if (term < 1e-15 * sum) break
  }
  return sum
}

/** FFmpeg's ff_kbd_window_init(window, alpha, n): the rising half of a
 *  Kaiser-Bessel-derived window, `n` samples. */
function kbdWindow(n: number, alpha: number): Float64Array {
  const key = `kbd:${n}:${alpha}`
  const hit = windowCache.get(key)
  if (hit) return hit
  const half = n >> 1
  const alpha2 = 4 * (alpha * Math.PI / n) * (alpha * Math.PI / n)
  const temp = new Float64Array(half + 1)
  let scale = 0
  for (let i = 0; i <= half; i++) {
    temp[i] = besselI0(Math.sqrt(i * (n - i) * alpha2))
    scale += temp[i]! * (1 + (i > 0 && i < half ? 1 : 0))
  }
  scale = 1 / (scale + 1)
  const out = new Float64Array(n)
  let sum = 0
  for (let i = 0; i <= half; i++) {
    sum += temp[i]!
    out[i] = Math.sqrt(sum * scale)
  }
  for (let i = half + 1; i < n; i++) {
    sum += temp[n - i]!
    out[i] = Math.sqrt(sum * scale)
  }
  windowCache.set(key, out)
  return out
}

function sineWindow(n: number): Float64Array {
  const key = `sine:${n}`
  const hit = windowCache.get(key)
  if (hit) return hit
  const out = new Float64Array(n)
  for (let i = 0; i < n; i++) out[i] = Math.sin((i + 0.5) * (Math.PI / (2 * n)))
  windowCache.set(key, out)
  return out
}

export function aacWindow(n: number, kbd: boolean): Float64Array {
  // Long windows use alpha 4, short windows alpha 6.
  return kbd ? kbdWindow(n, n >= 512 ? 4 : 6) : sineWindow(n)
}

/**
 * FFmpeg's vector_fmul_window: two `len`-sample halves become 2·len
 * output samples using a 2·len window. The source pointers are offset
 * by len inside the helper (its `dst += len`, `src0 += len`, `win += len`).
 */
function vectorFmulWindow(
  dst: Float64Array,
  dstOffset: number,
  src0: Float64Array,
  src0Offset: number,
  src1: Float64Array,
  src1Offset: number,
  win: Float64Array,
  len: number,
): void {
  for (let i = -len, j = len - 1; i < 0; i++, j--) {
    const s0 = src0[src0Offset + len + i]!
    const s1 = src1[src1Offset + j]!
    const wi = win[len + i]!
    const wj = win[len + j]!
    dst[dstOffset + len + i] = s0 * wj - s1 * wi
    dst[dstOffset + len + j] = s0 * wi + s1 * wj
  }
}

export interface AacIcsWindowInfo {
  windowSequence: 0 | 1 | 2 | 3
  windowShape: number
}

/** One frame's overlap-add decomposition. `previous` is the part of
 *  the output contributed by the saved tail (windowed, and zero where
 *  the frame only copies or starts new audio); `current` is the rest.
 *  `previous + current = mixed` for every sample. */
export interface AacOverlapTrace {
  /** Coded channel index (filled by the syntax layer). */
  channel: number
  frameIndex: number
  windowSequence: 0 | 1 | 2 | 3
  previousWindowSequence: 0 | 1 | 2 | 3
  windowShape: number
  previousWindowShape: number
  /** Samples where the previous frame's tail is copied or windowed in. */
  leftContextStart: number
  leftContextEnd: number
  /** The sub-range where the previous tail and the current frame are
   *  genuinely windowed together (the TDAC region). */
  overlapStart: number
  overlapEnd: number
  previous: Float64Array
  current: Float64Array
  mixed: Float64Array
}

interface AacOverlapRegion {
  leftContextStart: number
  leftContextEnd: number
  overlapStart: number
  overlapEnd: number
}

/** Where the previous frame's saved tail enters this frame's output,
 *  for any previous/current window-sequence pair. */
function aacOverlapRegion(
  previousSequence: 0 | 1 | 2 | 3,
  sequence: 0 | 1 | 2 | 3,
  frameLength: 1024 | 960,
): AacOverlapRegion {
  const shortN = frameLength === 1024 ? 128 : 120
  const longGap = (frameLength >> 1) - (shortN >> 1)
  const longToLong =
    (previousSequence === 0 || previousSequence === 3) &&
    (sequence === 0 || sequence === 1)
  return {
    leftContextStart: 0,
    leftContextEnd: longToLong ? frameLength : longGap + shortN,
    overlapStart: longToLong ? 0 : longGap,
    overlapEnd: longToLong ? frameLength : longGap + shortN,
  }
}

/** One frame's IMDCT + window/overlap-add. Mutates `state.saved` and
 *  the previous-window bookkeeping, exactly like the reference. When
 *  `trace` is supplied, the frame's previous/current contributions are
 *  computed by a second, saved-tail-free synthesis (the filterbank is
 *  linear) — the difference is the previous frame's exact share. */
export function synthesizeFrame(
  coeffs: Float64Array,
  ics: AacIcsWindowInfo,
  frameLength: 1024 | 960,
  state: AacWindowState,
  trace?: AacOverlapTrace,
): Float64Array {
  const previousState = trace
    ? {
        saved: new Float64Array(state.saved),
        prevWindowSequence: state.prevWindowSequence,
        prevWindowShape: state.prevWindowShape,
      }
    : null
  const out = synthesizeFrameCore(coeffs, ics, frameLength, state)
  if (trace && previousState) {
    // The current contribution is what the frame outputs with no
    // previous tail at all; the previous tail's share is the rest.
    const zeroState: AacWindowState = {
      saved: new Float64Array(state.saved.length),
      prevWindowSequence: previousState.prevWindowSequence,
      prevWindowShape: previousState.prevWindowShape,
    }
    const current = synthesizeFrameCore(coeffs, ics, frameLength, zeroState)
    const previous = new Float64Array(out.length)
    for (let i = 0; i < out.length; i++) {
      const value = out[i]! - current[i]!
      previous[i] = Math.abs(value) < 1e-15 ? 0 : value
    }
    const hasPrevious = previous.some((value) => value !== 0)
    const region = hasPrevious
      ? aacOverlapRegion(
          previousState.prevWindowSequence,
          ics.windowSequence,
          frameLength,
        )
      : { leftContextStart: 0, leftContextEnd: 0, overlapStart: 0, overlapEnd: 0 }
    trace.windowSequence = ics.windowSequence
    trace.previousWindowSequence = previousState.prevWindowSequence
    trace.windowShape = ics.windowShape
    trace.previousWindowShape = previousState.prevWindowShape
    trace.leftContextStart = region.leftContextStart
    trace.leftContextEnd = region.leftContextEnd
    trace.overlapStart = region.overlapStart
    trace.overlapEnd = region.overlapEnd
    trace.previous = previous
    trace.current = current
    trace.mixed = new Float64Array(out)
  }
  return out
}

function synthesizeFrameCore(
  coeffs: Float64Array,
  ics: AacIcsWindowInfo,
  frameLength: 1024 | 960,
  state: AacWindowState,
): Float64Array {
  const n = frameLength
  const shortN = n === 1024 ? 128 : 120
  const longHalf = n >> 1
  const shortHalf = shortN >> 1
  const longGap = longHalf - shortHalf // 448 (1024) / 420 (960)
  const shortCount = 8
  const out = new Float64Array(n)
  const buf = new Float64Array(n)
  const temp = new Float64Array(n)
  const saved = state.saved

  const seq = ics.windowSequence
  const swindow = aacWindow(shortN, ics.windowShape === 1)
  const lwindowPrev = aacWindow(n, state.prevWindowShape === 1)
  const swindowPrev = aacWindow(shortN, state.prevWindowShape === 1)

  if (seq === 2) {
    for (let i = 0; i < shortCount; i++) {
      imdctFolded(coeffs, i * 128, shortN, buf, i * shortN)
    }
  } else {
    imdctFolded(coeffs, 0, n, buf, 0)
  }

  const prev = state.prevWindowSequence
  const longToLong =
    (prev === 0 || prev === 3) && (seq === 0 || seq === 1)
  if (longToLong) {
    vectorFmulWindow(out, 0, saved, 0, buf, 0, lwindowPrev, longHalf)
  } else {
    out.set(saved.subarray(0, longGap), 0)
    if (seq === 2) {
      vectorFmulWindow(out, longGap + 0 * shortN, saved, longGap, buf, 0 * shortN, swindowPrev, shortHalf)
      vectorFmulWindow(out, longGap + 1 * shortN, buf, 0 * shortN + shortHalf, buf, 1 * shortN, swindow, shortHalf)
      vectorFmulWindow(out, longGap + 2 * shortN, buf, 1 * shortN + shortHalf, buf, 2 * shortN, swindow, shortHalf)
      vectorFmulWindow(out, longGap + 3 * shortN, buf, 2 * shortN + shortHalf, buf, 3 * shortN, swindow, shortHalf)
      vectorFmulWindow(temp, 0, buf, 3 * shortN + shortHalf, buf, 4 * shortN, swindow, shortHalf)
      out.set(temp.subarray(0, shortHalf), longGap + 4 * shortN)
    } else {
      vectorFmulWindow(out, longGap, saved, longGap, buf, 0, swindowPrev, shortHalf)
      out.set(buf.subarray(shortHalf, shortHalf + longGap), longGap + shortN)
    }
  }

  // Buffer update (the overlap tail the next frame reads).
  if (seq === 2) {
    saved.set(temp.subarray(shortHalf, shortN), 0)
    vectorFmulWindow(saved, shortHalf, buf, 4 * shortN + shortHalf, buf, 5 * shortN, swindow, shortHalf)
    vectorFmulWindow(saved, shortHalf * 3, buf, 5 * shortN + shortHalf, buf, 6 * shortN, swindow, shortHalf)
    vectorFmulWindow(saved, shortHalf * 5, buf, 6 * shortN + shortHalf, buf, 7 * shortN, swindow, shortHalf)
    saved.set(buf.subarray(7 * shortN + shortHalf, 8 * shortN), longGap)
  } else if (seq === 1) {
    saved.set(buf.subarray(longHalf, longHalf + longGap), 0)
    saved.set(buf.subarray(7 * shortN + shortHalf, 8 * shortN), longGap)
  } else {
    saved.set(buf.subarray(longHalf, longHalf + longHalf), 0)
  }

  state.prevWindowSequence = seq
  state.prevWindowShape = ics.windowShape
  return out
}