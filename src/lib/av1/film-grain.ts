/** AV1 film-grain synthesis (decoder chunk), 8-bit 4:2:0.
 *
 * Ported from libaom's grain_synthesis.c. The grain templates are built
 * from the generated Gaussian sequence through the 16-bit LFSR, shaped by
 * the AR model and the per-plane scaling LUTs, then added to the decoded
 * picture with the normative overlap blending. Grain is display-only:
 * reference pictures stay clean.
 */
import type { Av1FilmGrainParams } from './film-grain-params'
import { av1FilmGrainGaussian } from './film-grain-tables'

const LUMA_SUBBLOCK = 32
const LEFT_PAD = 3
const RIGHT_PAD = 3
const TOP_PAD = 3
const BOTTOM_PAD = 0
const AR_PADDING = 3

const LUMA_BLOCK_H = TOP_PAD + 2 * AR_PADDING + LUMA_SUBBLOCK * 2 + BOTTOM_PAD
const LUMA_BLOCK_W = LEFT_PAD + 2 * AR_PADDING + LUMA_SUBBLOCK * 2 + 2 * AR_PADDING + RIGHT_PAD
const CHROMA_BLOCK_H = TOP_PAD + AR_PADDING + 16 * 2 + BOTTOM_PAD
const CHROMA_BLOCK_W = LEFT_PAD + AR_PADDING + 16 * 2 + AR_PADDING + RIGHT_PAD

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

class GrainRng {
  register: number

  constructor(seed: number) {
    this.register = seed & 0xffff
  }

  init(seed: number, lumaLine: number): void {
    const msb = (seed >> 8) & 255
    const lsb = seed & 255
    this.register = (msb << 8) + lsb
    const lumaNum = lumaLine >> 5
    this.register ^= ((lumaNum * 37 + 178) & 255) << 8
    this.register ^= (lumaNum * 173 + 105) & 255
  }

  next(bits: number): number {
    const bit = ((this.register >> 0) ^ (this.register >> 1) ^
      (this.register >> 3) ^ (this.register >> 12)) & 1
    this.register = ((this.register >> 1) | (bit << 15)) & 0xffff
    return (this.register >> (16 - bits)) & ((1 << bits) - 1)
  }
}

interface PredPos {
  dy: number
  dx: number
  /** Chroma-only: sample the co-located average luma grain. */
  luma: boolean
}

function predPositions(lag: number, chroma: boolean, numYPoints: number): PredPos[] {
  const positions: PredPos[] = []
  for (let row = -lag; row < 0; row++) {
    for (let col = -lag; col <= lag; col++) positions.push({ dy: row, dx: col, luma: false })
  }
  for (let col = -lag; col < 0; col++) positions.push({ dy: 0, dx: col, luma: false })
  if (chroma && numYPoints > 0) positions.push({ dy: 0, dx: 0, luma: true })
  return positions
}

function gaussianSample(rng: GrainRng, gaussSecShift: number): number {
  return (av1FilmGrainGaussian[rng.next(11)]! + ((1 << gaussSecShift) >> 1)) >> gaussSecShift
}

function generateLumaGrain(params: Av1FilmGrainParams, seed: number): Int32Array {
  const stride = LUMA_BLOCK_W
  const block = new Int32Array(LUMA_BLOCK_H * stride)
  if (params.numYPoints === 0) return block
  const rng = new GrainRng(seed)
  const gaussSecShift = 12 - 8 + params.grainScaleShift
  const grainMin = -128
  const grainMax = 127
  for (let i = 0; i < LUMA_BLOCK_H; i++) {
    for (let j = 0; j < LUMA_BLOCK_W; j++) {
      block[i * stride + j] = gaussianSample(rng, gaussSecShift)
    }
  }
  const positions = predPositions(params.arCoeffLag, false, params.numYPoints)
  const rounding = 1 << (params.arCoeffShift - 1)
  for (let i = TOP_PAD; i < LUMA_BLOCK_H - BOTTOM_PAD; i++) {
    for (let j = LEFT_PAD; j < LUMA_BLOCK_W - RIGHT_PAD; j++) {
      let sum = 0
      for (let pos = 0; pos < positions.length; pos++) {
        const p = positions[pos]!
        sum += params.arCoeffsY[pos]! * block[(i + p.dy) * stride + j + p.dx]!
      }
      block[i * stride + j] = clamp(
        block[i * stride + j]! + ((sum + rounding) >> params.arCoeffShift),
        grainMin, grainMax,
      )
    }
  }
  return block
}

function generateChromaGrain(
  params: Av1FilmGrainParams,
  seed: number,
  lumaGrain: Int32Array,
): { cb: Int32Array; cr: Int32Array } {
  const stride = CHROMA_BLOCK_W
  const cb = new Int32Array(CHROMA_BLOCK_H * stride)
  const cr = new Int32Array(CHROMA_BLOCK_H * stride)
  const gaussSecShift = 12 - 8 + params.grainScaleShift
  const grainMin = -128
  const grainMax = 127
  const cbActive = params.numCbPoints > 0 || params.chromaScalingFromLuma
  const crActive = params.numCrPoints > 0 || params.chromaScalingFromLuma
  if (cbActive) {
    const rng = new GrainRng(0)
    rng.init(seed, 7 << 5)
    for (let i = 0; i < CHROMA_BLOCK_H; i++) {
      for (let j = 0; j < CHROMA_BLOCK_W; j++) {
        cb[i * stride + j] = gaussianSample(rng, gaussSecShift)
      }
    }
  }
  if (crActive) {
    const rng = new GrainRng(0)
    rng.init(seed, 11 << 5)
    for (let i = 0; i < CHROMA_BLOCK_H; i++) {
      for (let j = 0; j < CHROMA_BLOCK_W; j++) {
        cr[i * stride + j] = gaussianSample(rng, gaussSecShift)
      }
    }
  }
  const positions = predPositions(params.arCoeffLag, true, params.numYPoints)
  const rounding = 1 << (params.arCoeffShift - 1)
  for (let i = TOP_PAD; i < CHROMA_BLOCK_H - BOTTOM_PAD; i++) {
    for (let j = LEFT_PAD; j < CHROMA_BLOCK_W - RIGHT_PAD; j++) {
      let sumCb = 0
      let sumCr = 0
      for (let pos = 0; pos < positions.length; pos++) {
        const p = positions[pos]!
        if (!p.luma) {
          sumCb += params.arCoeffsCb[pos]! * cb[(i + p.dy) * stride + j + p.dx]!
          sumCr += params.arCoeffsCr[pos]! * cr[(i + p.dy) * stride + j + p.dx]!
        } else {
          const ly = ((i - TOP_PAD) << 1) + TOP_PAD
          const lx = ((j - LEFT_PAD) << 1) + LEFT_PAD
          let avg = 0
          for (let k = ly; k < ly + 2; k++) {
            for (let l = lx; l < lx + 2; l++) avg += lumaGrain[k * LUMA_BLOCK_W + l]!
          }
          avg = (avg + 2) >> 2
          sumCb += params.arCoeffsCb[pos]! * avg
          sumCr += params.arCoeffsCr[pos]! * avg
        }
      }
      if (cbActive) {
        cb[i * stride + j] = clamp(
          cb[i * stride + j]! + ((sumCb + rounding) >> params.arCoeffShift),
          grainMin, grainMax,
        )
      }
      if (crActive) {
        cr[i * stride + j] = clamp(
          cr[i * stride + j]! + ((sumCr + rounding) >> params.arCoeffShift),
          grainMin, grainMax,
        )
      }
    }
  }
  return { cb, cr }
}

function initScalingLut(points: [number, number][], lut: Int32Array): void {
  if (points.length === 0) return
  for (let i = 0; i < points[0]![0]; i++) lut[i] = points[0]![1]
  for (let point = 0; point < points.length - 1; point++) {
    const [x0, y0] = points[point]!
    const [x1, y1] = points[point + 1]!
    const deltaY = y1 - y0
    const deltaX = x1 - x0
    const delta = deltaY * Math.floor((65536 + (deltaX >> 1)) / deltaX)
    for (let x = 0; x < deltaX; x++) {
      lut[x0 + x] = y0 + Math.floor((x * delta + 32768) / 65536)
    }
  }
  for (let i = points[points.length - 1]![0]; i < 256; i++) {
    lut[i] = points[points.length - 1]![1]
  }
}

interface ScalingLuts {
  y: Int32Array
  cb: Int32Array
  cr: Int32Array
}

function makeScalingLuts(params: Av1FilmGrainParams): ScalingLuts {
  const luts = { y: new Int32Array(256), cb: new Int32Array(256), cr: new Int32Array(256) }
  initScalingLut(params.scalingPointsY, luts.y)
  if (params.chromaScalingFromLuma) {
    luts.cb.set(luts.y)
    luts.cr.set(luts.y)
  } else {
    initScalingLut(params.scalingPointsCb, luts.cb)
    initScalingLut(params.scalingPointsCr, luts.cr)
  }
  return luts
}

function addNoiseToBlock(
  params: Av1FilmGrainParams,
  luts: ScalingLuts,
  luma: Uint8Array,
  cb: Uint8Array,
  cr: Uint8Array,
  lumaStride: number,
  chromaStride: number,
  lumaGrain: Int32Array,
  cbGrain: Int32Array,
  crGrain: Int32Array,
  lumaGrainStride: number,
  chromaGrainStride: number,
  halfLumaHeight: number,
  halfLumaWidth: number,
  mcIdentity: boolean,
): void {
  let cbMult = params.cbMult - 128
  let cbLumaMult = params.cbLumaMult - 128
  let cbOffset = params.cbOffset - 256
  let crMult = params.crMult - 128
  let crLumaMult = params.crLumaMult - 128
  let crOffset = params.crOffset - 256
  const rounding = 1 << (params.scalingShift - 1)
  const applyY = params.numYPoints > 0
  const applyCb = params.numCbPoints > 0 || params.chromaScalingFromLuma
  const applyCr = params.numCrPoints > 0 || params.chromaScalingFromLuma
  if (params.chromaScalingFromLuma) {
    cbMult = 0
    cbLumaMult = 64
    cbOffset = 0
    crMult = 0
    crLumaMult = 64
    crOffset = 0
  }
  let minLuma = 0
  let maxLuma = 255
  let minChroma = 0
  let maxChroma = 255
  if (params.clipToRestrictedRange) {
    minLuma = 16
    maxLuma = 235
    minChroma = mcIdentity ? 16 : 16
    maxChroma = mcIdentity ? 235 : 240
  }
  for (let i = 0; i < halfLumaHeight; i++) {
    for (let j = 0; j < halfLumaWidth; j++) {
      const ly = i << 1
      const lx = j << 1
      const averageLuma = (luma[ly * lumaStride + lx]! + luma[ly * lumaStride + lx + 1]! + 1) >> 1
      if (applyCb) {
        const index = clamp(((averageLuma * cbLumaMult + cbMult * cb[i * chromaStride + j]!) >> 6) + cbOffset, 0, 255)
        cb[i * chromaStride + j] = clamp(
          cb[i * chromaStride + j]! +
            ((luts.cb[index]! * cbGrain[i * chromaGrainStride + j]! + rounding) >> params.scalingShift),
          minChroma, maxChroma,
        )
      }
      if (applyCr) {
        const index = clamp(((averageLuma * crLumaMult + crMult * cr[i * chromaStride + j]!) >> 6) + crOffset, 0, 255)
        cr[i * chromaStride + j] = clamp(
          cr[i * chromaStride + j]! +
            ((luts.cr[index]! * crGrain[i * chromaGrainStride + j]! + rounding) >> params.scalingShift),
          minChroma, maxChroma,
        )
      }
    }
  }
  if (applyY) {
    for (let i = 0; i < (halfLumaHeight << 1); i++) {
      for (let j = 0; j < (halfLumaWidth << 1); j++) {
        luma[i * lumaStride + j] = clamp(
          luma[i * lumaStride + j]! +
            ((luts.y[luma[i * lumaStride + j]!]! * lumaGrain[i * lumaGrainStride + j]! + rounding) >> params.scalingShift),
          minLuma, maxLuma,
        )
      }
    }
  }
}

function copyArea(
  src: Int32Array,
  srcStride: number,
  dst: Int32Array,
  dstStride: number,
  width: number,
  height: number,
): void {
  for (let row = 0; row < height; row++) {
    dst.set(src.subarray(row * srcStride, row * srcStride + width), row * dstStride)
  }
}

function verticalOverlap(
  left: Int32Array,
  leftStride: number,
  right: Int32Array,
  rightStride: number,
  dst: Int32Array,
  dstStride: number,
  width: number,
  height: number,
): void {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const l = left[y * leftStride + x]!
      const r = right[y * rightStride + x]!
      dst[y * dstStride + x] = width === 1
        ? clamp((l * 23 + r * 22 + 16) >> 5, -128, 127)
        : x === 0
          ? clamp((27 * l + 17 * r + 16) >> 5, -128, 127)
          : clamp((17 * l + 27 * r + 16) >> 5, -128, 127)
    }
  }
}

function horizontalOverlap(
  top: Int32Array,
  topStride: number,
  bottom: Int32Array,
  bottomStride: number,
  dst: Int32Array,
  dstStride: number,
  width: number,
  height: number,
): void {
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      const t = top[y * topStride + x]!
      const b = bottom[y * bottomStride + x]!
      dst[y * dstStride + x] = height === 1
        ? clamp((t * 23 + b * 22 + 16) >> 5, -128, 127)
        : y === 0
          ? clamp((27 * t + 17 * b + 16) >> 5, -128, 127)
          : clamp((17 * t + 27 * b + 16) >> 5, -128, 127)
    }
  }
}

function runGrain(
  params: Av1FilmGrainParams,
  luma: Uint8Array,
  cb: Uint8Array,
  cr: Uint8Array,
  width: number,
  height: number,
  mcIdentity: boolean,
): void {
  const lumaStride = width
  const chromaStride = width >> 1
  const lumaGrain = generateLumaGrain(params, params.randomSeed)
  const { cb: cbGrain, cr: crGrain } = generateChromaGrain(params, params.randomSeed, lumaGrain)
  const luts = makeScalingLuts(params)
  const yLine = new Int32Array(lumaStride * 2)
  const cbLine = new Int32Array(chromaStride * 2)
  const crLine = new Int32Array(chromaStride * 2)
  const yCol = new Int32Array((LUMA_SUBBLOCK + 2) * 2)
  const cbCol = new Int32Array((16 + 2) * 2)
  const crCol = new Int32Array((16 + 2) * 2)
  const overlap = params.overlapFlag

  for (let y = 0; y < height / 2; y += LUMA_SUBBLOCK >> 1) {
    const rng = new GrainRng(0)
    rng.init(params.randomSeed, y * 2)
    for (let x = 0; x < width / 2; x += LUMA_SUBBLOCK >> 1) {
      const offsetY = rng.next(8)
      const offsetX = (offsetY >> 4) & 15
      const oy = offsetY & 15
      const lumaOffsetY = LEFT_PAD + 2 * AR_PADDING + (oy << 1)
      const lumaOffsetX = TOP_PAD + 2 * AR_PADDING + (offsetX << 1)
      const chromaOffsetY = TOP_PAD + AR_PADDING + oy
      const chromaOffsetX = LEFT_PAD + AR_PADDING + offsetX

      if (overlap && x) {
        verticalOverlap(
          yCol, 2,
          lumaGrain.subarray(lumaOffsetY * LUMA_BLOCK_W + lumaOffsetX), LUMA_BLOCK_W,
          yCol, 2, 2,
          Math.min(LUMA_SUBBLOCK + 2, height - (y << 1)),
        )
        verticalOverlap(
          cbCol, 1,
          cbGrain.subarray(chromaOffsetY * CHROMA_BLOCK_W + chromaOffsetX), CHROMA_BLOCK_W,
          cbCol, 1, 1,
          Math.min(16 + 1, (height - (y << 1)) >> 1),
        )
        verticalOverlap(
          crCol, 1,
          crGrain.subarray(chromaOffsetY * CHROMA_BLOCK_W + chromaOffsetX), CHROMA_BLOCK_W,
          crCol, 1, 1,
          Math.min(16 + 1, (height - (y << 1)) >> 1),
        )
        const i = y ? 1 : 0
        addNoiseToBlock(
          params, luts,
          luma.subarray(((y + i) << 1) * lumaStride + (x << 1)), cb.subarray(((y + i) << 0) * chromaStride + x), cr.subarray(((y + i) << 0) * chromaStride + x),
          lumaStride, chromaStride,
          yCol.subarray(i * 4), cbCol.subarray(i), crCol.subarray(i),
          2, 1,
          Math.min(LUMA_SUBBLOCK >> 1, height / 2 - y) - i, 1, mcIdentity,
        )
      }

      if (overlap && y) {
        if (x) {
          horizontalOverlap(yLine.subarray(x << 1), lumaStride, yCol, 2, yLine.subarray(x << 1), lumaStride, 2, 2)
          horizontalOverlap(cbLine.subarray(x), chromaStride, cbCol, 1, cbLine.subarray(x), chromaStride, 1, 1)
          horizontalOverlap(crLine.subarray(x), chromaStride, crCol, 1, crLine.subarray(x), chromaStride, 1, 1)
        }
        horizontalOverlap(
          yLine.subarray((x ? x + 1 : 0) << 1), lumaStride,
          lumaGrain.subarray(lumaOffsetY * LUMA_BLOCK_W + lumaOffsetX + (x ? 2 : 0)), LUMA_BLOCK_W,
          yLine.subarray((x ? x + 1 : 0) << 1), lumaStride,
          Math.min(LUMA_SUBBLOCK - ((x ? 1 : 0) << 1), width - ((x ? x + 1 : 0) << 1)), 2,
        )
        horizontalOverlap(
          cbLine.subarray((x ? x + 1 : 0)), chromaStride,
          cbGrain.subarray(chromaOffsetY * CHROMA_BLOCK_W + chromaOffsetX + (x ? 1 : 0)), CHROMA_BLOCK_W,
          cbLine.subarray((x ? x + 1 : 0)), chromaStride,
          Math.min(16 - (x ? 1 : 0), (width - ((x ? x + 1 : 0) << 1)) >> 1), 1,
        )
        horizontalOverlap(
          crLine.subarray((x ? x + 1 : 0)), chromaStride,
          crGrain.subarray(chromaOffsetY * CHROMA_BLOCK_W + chromaOffsetX + (x ? 1 : 0)), CHROMA_BLOCK_W,
          crLine.subarray((x ? x + 1 : 0)), chromaStride,
          Math.min(16 - (x ? 1 : 0), (width - ((x ? x + 1 : 0) << 1)) >> 1), 1,
        )
        addNoiseToBlock(
          params, luts,
          luma.subarray((y << 1) * lumaStride + (x << 1)),
          cb.subarray(y * chromaStride + x),
          cr.subarray(y * chromaStride + x),
          lumaStride, chromaStride,
          yLine.subarray(x << 1), cbLine.subarray(x), crLine.subarray(x),
          lumaStride, chromaStride, 1,
          Math.min(LUMA_SUBBLOCK >> 1, width / 2 - x), mcIdentity,
        )
      }

      const i = overlap && y ? 1 : 0
      const j = overlap && x ? 1 : 0
      addNoiseToBlock(
        params, luts,
        luma.subarray(((y + i) << 1) * lumaStride + ((x + j) << 1)),
        cb.subarray(((y + i) << 0) * chromaStride + (x + j)),
        cr.subarray(((y + i) << 0) * chromaStride + (x + j)),
        lumaStride, chromaStride,
        lumaGrain.subarray((lumaOffsetY + (i << 1)) * LUMA_BLOCK_W + lumaOffsetX + (j << 1)),
        cbGrain.subarray((chromaOffsetY + i) * CHROMA_BLOCK_W + chromaOffsetX + j),
        crGrain.subarray((chromaOffsetY + i) * CHROMA_BLOCK_W + chromaOffsetX + j),
        LUMA_BLOCK_W, CHROMA_BLOCK_W,
        Math.min(LUMA_SUBBLOCK >> 1, height / 2 - y) - i,
        Math.min(LUMA_SUBBLOCK >> 1, width / 2 - x) - j,
        mcIdentity,
      )

      if (overlap) {
        if (x) {
          copyArea(yCol.subarray(LUMA_SUBBLOCK << 1), 2, yLine.subarray(x << 1), lumaStride, 2, 2)
          copyArea(cbCol.subarray(16), 1, cbLine.subarray(x), chromaStride, 1, 1)
          copyArea(crCol.subarray(16), 1, crLine.subarray(x), chromaStride, 1, 1)
        }
        copyArea(
          lumaGrain.subarray((lumaOffsetY + LUMA_SUBBLOCK) * LUMA_BLOCK_W + lumaOffsetX + (x ? 2 : 0)),
          LUMA_BLOCK_W,
          yLine.subarray((x ? x + 1 : 0) << 1), lumaStride,
          Math.min(LUMA_SUBBLOCK, width - (x << 1)) - (x ? 2 : 0), 2,
        )
        copyArea(
          cbGrain.subarray((chromaOffsetY + 16) * CHROMA_BLOCK_W + chromaOffsetX + (x ? 1 : 0)),
          CHROMA_BLOCK_W,
          cbLine.subarray(x ? x + 1 : 0), chromaStride,
          Math.min(16, (width - (x << 1)) >> 1) - (x ? 1 : 0), 1,
        )
        copyArea(
          crGrain.subarray((chromaOffsetY + 16) * CHROMA_BLOCK_W + chromaOffsetX + (x ? 1 : 0)),
          CHROMA_BLOCK_W,
          crLine.subarray(x ? x + 1 : 0), chromaStride,
          Math.min(16, (width - (x << 1)) >> 1) - (x ? 1 : 0), 1,
        )
        copyArea(
          lumaGrain.subarray(lumaOffsetY * LUMA_BLOCK_W + lumaOffsetX + LUMA_SUBBLOCK),
          LUMA_BLOCK_W, yCol, 2, 2,
          Math.min(LUMA_SUBBLOCK + 2, height - (y << 1)),
        )
        copyArea(
          cbGrain.subarray(chromaOffsetY * CHROMA_BLOCK_W + chromaOffsetX + 16),
          CHROMA_BLOCK_W, cbCol, 1, 1,
          Math.min(16 + 1, (height - (y << 1)) >> 1),
        )
        copyArea(
          crGrain.subarray(chromaOffsetY * CHROMA_BLOCK_W + chromaOffsetX + 16),
          CHROMA_BLOCK_W, crCol, 1, 1,
          Math.min(16 + 1, (height - (y << 1)) >> 1),
        )
      }
    }
  }
}

/** Apply film grain to a visible 4:2:0 picture. The normative routine
 *  works on an even-sized canvas, so odd right/bottom edges are extended
 *  exactly like libaom's extend_even and cropped back afterwards. */
export function applyAv1FilmGrain(
  params: Av1FilmGrainParams,
  y: Uint8Array,
  u: Uint8Array,
  v: Uint8Array,
  width: number,
  height: number,
  mcIdentity: boolean,
): { y: Uint8Array; u: Uint8Array; v: Uint8Array } {
  if (!params.applyGrain) return { y: y.slice(), u: u.slice(), v: v.slice() }
  const evenW = width + (width & 1)
  const evenH = height + (height & 1)
  const chromaW = evenW >> 1
  const chromaH = evenH >> 1
  const luma = new Uint8Array(evenW * evenH)
  const cb = new Uint8Array(chromaW * chromaH)
  const cr = new Uint8Array(chromaW * chromaH)
  for (let row = 0; row < height; row++) {
    luma.set(y.subarray(row * width, (row + 1) * width), row * evenW)
  }
  for (let row = 0; row < (height + 1) >> 1; row++) {
    cb.set(u.subarray(row * ((width + 1) >> 1), (row + 1) * ((width + 1) >> 1)), row * chromaW)
    cr.set(v.subarray(row * ((width + 1) >> 1), (row + 1) * ((width + 1) >> 1)), row * chromaW)
  }
  if (width & 1) {
    for (let row = 0; row < height; row++) luma[row * evenW + width] = luma[row * evenW + width - 1]!
  }
  if (height & 1) {
    luma.set(luma.subarray((height - 1) * evenW, height * evenW), height * evenW)
  }
  runGrain(params, luma, cb, cr, evenW, evenH, mcIdentity)
  const outY = new Uint8Array(width * height)
  for (let row = 0; row < height; row++) {
    outY.set(luma.subarray(row * evenW, row * evenW + width), row * width)
  }
  return { y: outY, u: cb, v: cr }
}