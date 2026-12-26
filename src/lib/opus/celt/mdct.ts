/**
 * The inverse MDCT (libopus mdct.c clt_mdct_backward, float build):
 * pre-rotation, a complex FFT of N/4 points (an unnormalized forward
 * DFT — the mdct calls opus_fft_impl directly, skipping kiss_fft's
 * 1/nfft input scaling), post-rotation
 * into both ends of the block, and the TDAC windowing with
 * overlap-add into the decoder's history buffer.
 */
import { mdctTrig960, window120 } from './tables'

/** The 48 kHz mode's mdct: n = 1920, maxLM = 3, overlap = 120. */
const MDCT_N = 1920
export const OVERLAP = 120
export const SHORT_MDCT_SIZE = 120

/** The trig table offset for a shift (mdct.c: advance by the halved N). */
function trigOffset(shift: number): number {
  let offset = 0
  let n = MDCT_N
  for (let i = 0; i < shift; i++) {
    n >>= 1
    offset += n
  }
  return offset
}

/** In-place forward DFT (natural order, unnormalized). */
function fftInPlace(re: number[], im: number[]): void {
  const n = re.length
  if (n <= 1) return
  // Find the smallest prime factor as the radix.
  let radix = n
  for (let p = 2; p * p <= n; p++) {
    if (n % p === 0) {
      radix = p
      break
    }
  }
  if (radix === n) {
    // Prime size: the direct sum (never hit for 60/120/240/480).
    const reOut = re.slice()
    const imOut = im.slice()
    for (let k = 0; k < n; k++) {
      let sr = 0
      let si = 0
      for (let i = 0; i < n; i++) {
        const angle = (-2 * Math.PI * i * k) / n
        sr += re[i]! * Math.cos(angle) - im[i]! * Math.sin(angle)
        si += re[i]! * Math.sin(angle) + im[i]! * Math.cos(angle)
      }
      reOut[k] = sr
      imOut[k] = si
    }
    for (let k = 0; k < n; k++) {
      re[k] = reOut[k]!
      im[k] = imOut[k]!
    }
    return
  }
  const m = n / radix
  // Decimate: sub-FFT j over x[j], x[j+radix], ...
  const subRe: number[][] = []
  const subIm: number[][] = []
  for (let j = 0; j < radix; j++) {
    const sr: number[] = []
    const si: number[] = []
    for (let t = 0; t < m; t++) {
      sr.push(re[j + t * radix]!)
      si.push(im[j + t * radix]!)
    }
    fftInPlace(sr, si)
    subRe.push(sr)
    subIm.push(si)
  }
  // Combine: X[k] = Σ_j w_n^{jk} · Y_j[k mod m].
  const reOut = new Array<number>(n)
  const imOut = new Array<number>(n)
  for (let k = 0; k < n; k++) {
    let sr = 0
    let si = 0
    for (let j = 0; j < radix; j++) {
      const angle = (-2 * Math.PI * j * k) / n
      const c = Math.cos(angle)
      const s = Math.sin(angle)
      const yr = subRe[j]![k % m]!
      const yi = subIm[j]![k % m]!
      sr += yr * c - yi * s
      si += yr * s + yi * c
    }
    reOut[k] = sr
    imOut[k] = si
  }
  for (let k = 0; k < n; k++) {
    re[k] = reOut[k]!
    im[k] = imOut[k]!
  }
}

/** The overlap-add decomposition of one MDCT block, for the UI's
 *  three-lane inspector. `previous` and `current` are the 60-sample
 *  inputs as the TDAC uses them (the current head is in the folded
 *  order the butterfly produces); `mixed` is the 120-sample result. */
export interface MdctOverlapTrace {
  previous: Float64Array
  current: Float64Array
  mixed: Float64Array
  /** The windowed contribution of each input to `mixed` — the
   *  inspector's A and B lanes (previous + current = mixed). */
  previousContribution: Float64Array
  currentContribution: Float64Array
}

/**
 * clt_mdct_backward: `in` holds N2 (the frame's MDCT coefficients,
 * stride-spaced when transient), `out` receives overlap/2 + N2
 * samples (the first `overlap` overlapped with the previous frame's
 * tail that must already be in out[0..overlap/2)).
 *
 * When `trace` is supplied, the TDAC's two inputs and its mixed
 * output are copied into it — the overlap inspector's A, B and A+B.
 */
export function cltMdctBackward(
  input: number[],
  inputOffset: number,
  out: Float64Array,
  shift: number,
  stride: number,
  trace?: MdctOverlapTrace,
): void {
  let n = MDCT_N
  let trig = trigOffset(shift)
  for (let i = 0; i < shift; i++) n >>= 1
  const n2 = n >> 1
  const n4 = n >> 2
  const t = (i: number) => mdctTrig960[trig + i]!

  // ---- pre-rotate into a natural-order complex array ----
  const re = new Array<number>(n4).fill(0)
  const im = new Array<number>(n4).fill(0)
  let xp1 = 0
  let xp2 = stride * (n2 - 1)
  for (let i = 0; i < n4; i++) {
    const x1 = input[inputOffset + xp1]!
    const x2 = input[inputOffset + xp2]!
    // yr = x2·cos + x1·(−sin); yi = x1·cos − x2·(−sin)
    const yr = x2 * t(2 * i + 1) + x1 * t(2 * i)
    const yi = x1 * t(2 * i + 1) - x2 * t(2 * i)
    re[i] = yi
    im[i] = yr
    xp1 += 2 * stride
    xp2 -= 2 * stride
  }

  // ---- the forward FFT (opus_fft_impl — NOT opus_fft, so no
  // 1/nfft scaling: the mdct calls the butterflies directly) ----
  fftInPlace(re, im)

  

  // ---- post-rotate from both ends (into out[overlap/2 ..)) ----
  const base = OVERLAP >> 1
  for (let i = 0; i < (n4 + 1) >> 1; i++) {
    const i0 = i
    const i1 = n4 - 1 - i
    // NOTE: libopus reads yp1's OLD values before yp1[1] is
    // overwritten by the first half's write — capture them first.
    const r1Old = im[i1]!
    const m21Old = re[i1]!
    // First half: re/im swapped (FFT instead of IFFT).
    {
      const r = im[i0]!
      const m2 = re[i0]!
      const t0 = t(2 * i)
      const t1 = t(2 * i + 1)
      const yr = r * t1 + m2 * t0
      const yi = r * t0 - m2 * t1
      re[i0] = yr
      im[i1] = yi
    }
    // Second half (mirrored twiddles), on the pre-write values.
    {
      const r = r1Old
      const m2 = m21Old
      const t0 = t(2 * (n4 - i - 1))
      const t1 = t(2 * (n4 - i - 1) + 1)
      const yr = r * t1 + m2 * t0
      const yi = r * t0 - m2 * t1
      re[i1] = yr
      im[i0] = yi
    }
  }
  for (let i = 0; i < n4; i++) {
    out[base + 2 * i] = re[i]!
    out[base + 2 * i + 1] = im[i]!
  }

  // ---- TDAC mirror + windowing + overlap-add ----
  if (trace) {
    // The two inputs as the butterfly sees them: the previous
    // frame/block's tail (out[0..59]) and the current head in the
    // folded order the loop reads (out[119..60]).
    trace.previous = new Float64Array(out.subarray(0, OVERLAP / 2))
    trace.current = new Float64Array(OVERLAP / 2)
    for (let i = 0; i < OVERLAP / 2; i++) trace.current[i] = out[OVERLAP - 1 - i]!
  }
  {
    for (let i = 0; i < OVERLAP / 2; i++) {
      const x1 = out[OVERLAP - 1 - i]!
      const x2 = out[i]!
      out[i] = x2 * window120[OVERLAP - 1 - i]! - x1 * window120[i]!
      out[OVERLAP - 1 - i] = x2 * window120[i]! + x1 * window120[OVERLAP - 1 - i]!
    }
  }
  if (trace) {
    trace.mixed = new Float64Array(out.subarray(0, OVERLAP))
    trace.previousContribution = new Float64Array(OVERLAP)
    trace.currentContribution = new Float64Array(OVERLAP)
    for (let i = 0; i < OVERLAP / 2; i++) {
      const a = trace.previous[i]!
      const b = trace.current[i]!
      trace.previousContribution[i] = a * window120[OVERLAP - 1 - i]!
      trace.previousContribution[OVERLAP - 1 - i] = a * window120[i]!
      trace.currentContribution[i] = -b * window120[i]!
      trace.currentContribution[OVERLAP - 1 - i] = b * window120[OVERLAP - 1 - i]!
    }
  }
}
