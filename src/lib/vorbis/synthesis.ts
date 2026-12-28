/** Vorbis window + inverse MDCT (Vorbis I §4.3.7/§4.3.8). */

/** In-place iterative radix-2 FFT. `inverse` uses the positive sign and
 *  divides by n (the standard 1/n normalization). */
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i]!
      re[i] = re[j]!
      re[j] = tr
      const ti = im[i]!
      im[i] = im[j]!
      im[j] = ti
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / len
    const wRe = Math.cos(angle)
    const wIm = Math.sin(angle)
    for (let i = 0; i < n; i += len) {
      let curRe = 1
      let curIm = 0
      for (let j = 0; j < len / 2; j++) {
        const aRe = re[i + j]!
        const aIm = im[i + j]!
        const bRe = re[i + j + len / 2]! * curRe - im[i + j + len / 2]! * curIm
        const bIm = re[i + j + len / 2]! * curIm + im[i + j + len / 2]! * curRe
        re[i + j] = aRe + bRe
        im[i + j] = aIm + bIm
        re[i + j + len / 2] = aRe - bRe
        im[i + j + len / 2] = aIm - bIm
        const nextRe = curRe * wRe - curIm * wIm
        curIm = curRe * wIm + curIm * wRe
        curRe = nextRe
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] = re[i]! / n
      im[i] = im[i]! / n
    }
  }
}

/** The scale between the unnormalized IMDCT sum and libvorbis's output.
 *  Determined by the oracle cross-check; adjust only with a PCM test. */
export const VORBIS_IMDCT_SCALE = 1

/** Inverse MDCT: `spectrum.length` coefficients → 2× as many time
 *  samples. Uses the standard complex-FFT factorization: zero-pad the
 *  chirped coefficients to the full block length, take an unnormalized
 *  inverse DFT, then apply the output twiddle. */
export function imdct(spectrum: Float64Array): Float64Array {
  const nCoeffs = spectrum.length
  const n = nCoeffs * 2
  const re = new Float64Array(n)
  const im = new Float64Array(n)
  for (let k = 0; k < nCoeffs; k++) {
    const angle = (Math.PI * k) / n + (Math.PI * k) / 2
    re[k] = spectrum[k]! * Math.cos(angle)
    im[k] = spectrum[k]! * Math.sin(angle)
  }
  fft(re, im, true)
  const out = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const angle = (Math.PI / n) * (i + 0.5 + n / 4)
    // inverse FFT divided by n; multiply back for the unnormalized sum.
    const sRe = re[i]! * n
    const sIm = im[i]! * n
    out[i] = (Math.cos(angle) * sRe - Math.sin(angle) * sIm) * VORBIS_IMDCT_SCALE
  }
  return out
}

function slope(x: number, n: number): number {
  // The slope spans π/2 of the sine, not π: n is the slope's length,
  // so the argument uses 2n. (Using n makes the window rise and fall
  // again inside each half.)
  const s = Math.sin((Math.PI * (x + 0.5)) / (2 * n))
  return Math.sin((Math.PI / 2) * s * s)
}

/** The Vorbis window for one packet, including long-block hybrid edges. */
export function vorbisWindow(
  blockSize: number,
  blocksize0: number,
  longBlock: boolean,
  previousWindowFlag: boolean | undefined,
  nextWindowFlag: boolean | undefined,
): Float64Array {
  const n = blockSize
  const center = n / 2
  const window = new Float64Array(n)
  let leftStart: number
  let leftEnd: number
  let leftN: number
  let rightStart: number
  let rightEnd: number
  let rightN: number
  if (longBlock && previousWindowFlag === false) {
    leftStart = n / 4 - blocksize0 / 4
    leftEnd = n / 4 + blocksize0 / 4
    leftN = blocksize0 / 2
  } else {
    leftStart = 0
    leftEnd = center
    leftN = n / 2
  }
  if (longBlock && nextWindowFlag === false) {
    rightStart = (n * 3) / 4 - blocksize0 / 4
    rightEnd = (n * 3) / 4 + blocksize0 / 4
    rightN = blocksize0 / 2
  } else {
    rightStart = center
    rightEnd = n
    rightN = n / 2
  }
  for (let i = leftStart; i < leftEnd; i++) window[i] = slope(i - leftStart, leftN)
  for (let i = leftEnd; i < rightStart; i++) window[i] = 1
  for (let i = rightStart; i < rightEnd; i++) window[i] = slope(rightEnd - 1 - i, rightN)
  return window
}