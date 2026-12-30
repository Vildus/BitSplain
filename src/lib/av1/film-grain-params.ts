/** AV1 film-grain parameter syntax (core-safe).
 *
 * The per-frame grain model is parsed from the uncompressed header. It is
 * metadata: the decoder chunk applies it only to the displayed picture,
 * never to the references used by inter prediction. */
import type { MsbBitReader } from '../msb-bit-reader'
import type { Av1SequenceHeader } from './sequence-header'

export interface Av1FilmGrainParams {
  applyGrain: boolean
  updateParameters: boolean
  randomSeed: number
  numYPoints: number
  scalingPointsY: [number, number][]
  numCbPoints: number
  scalingPointsCb: [number, number][]
  numCrPoints: number
  scalingPointsCr: [number, number][]
  chromaScalingFromLuma: boolean
  scalingShift: number
  arCoeffLag: number
  arCoeffsY: number[]
  arCoeffsCb: number[]
  arCoeffsCr: number[]
  arCoeffShift: number
  grainScaleShift: number
  cbMult: number
  cbLumaMult: number
  cbOffset: number
  crMult: number
  crLumaMult: number
  crOffset: number
  overlapFlag: boolean
  clipToRestrictedRange: boolean
  bitDepth: number
}

export function defaultAv1FilmGrainParams(): Av1FilmGrainParams {
  return {
    applyGrain: false,
    updateParameters: false,
    randomSeed: 0,
    numYPoints: 0,
    scalingPointsY: [],
    numCbPoints: 0,
    scalingPointsCb: [],
    numCrPoints: 0,
    scalingPointsCr: [],
    chromaScalingFromLuma: false,
    scalingShift: 8,
    arCoeffLag: 0,
    arCoeffsY: new Array(24).fill(0),
    arCoeffsCb: new Array(25).fill(0),
    arCoeffsCr: new Array(25).fill(0),
    arCoeffShift: 6,
    grainScaleShift: 0,
    cbMult: 0,
    cbLumaMult: 0,
    cbOffset: 0,
    crMult: 0,
    crLumaMult: 0,
    crOffset: 0,
    overlapFlag: false,
    clipToRestrictedRange: false,
    bitDepth: 8,
  }
}

export interface Av1FilmGrainReference {
  filmGrain?: Av1FilmGrainParams | null
}

type AddField = (
  name: string,
  value: number | string,
  from: number,
  to: number,
  description: string,
) => void

function readPoints(
  reader: MsbBitReader,
  count: number,
  label: string,
  add: AddField,
): [number, number][] {
  const points: [number, number][] = []
  for (let i = 0; i < count; i++) {
    const xFrom = reader.position
    const x = reader.readBits(8)
    add(`film_grain_${label}_point_x`, x, xFrom, reader.position,
      `${label} scaling point ${i} x ${x}`)
    if (i > 0 && points[i - 1]![0] >= x) {
      throw new Error(`AV1 film grain ${label} scaling points are not increasing (named rejection)`)
    }
    const yFrom = reader.position
    const y = reader.readBits(8)
    add(`film_grain_${label}_point_y`, y, yFrom, reader.position,
      `${label} scaling point ${i} y ${y}`)
    points.push([x, y])
  }
  return points
}

/** libaom's read_film_grain_params/read_film_grain. */
export function readAv1FilmGrainParams(
  reader: MsbBitReader,
  seq: Av1SequenceHeader,
  frameType: string,
  showFrame: boolean,
  showableFrame: boolean,
  refFrameIdx: number[],
  refFrames: Av1FilmGrainReference[],
  add: AddField,
): Av1FilmGrainParams {
  const params = defaultAv1FilmGrainParams()
  if (!seq.filmGrainParamsPresent || !(showFrame || showableFrame)) return params

  const read = (name: string, bits: number, describe: (v: number) => string): number => {
    const from = reader.position
    const value = reader.readBits(bits)
    add(name, value, from, reader.position, describe(value))
    return value
  }
  const flag = (name: string, describe: (v: number) => string): boolean =>
    read(name, 1, describe) === 1

  params.applyGrain = flag('apply_grain', (v) =>
    v ? 'film grain synthesis applies' : 'film grain disabled for this frame')
  if (!params.applyGrain) return defaultAv1FilmGrainParams()

  params.randomSeed = read('film_grain_random_seed', 16, (v) => `film grain random seed ${v}`)
  params.updateParameters = frameType === 'inter'
    ? flag('film_grain_update_parameters', (v) =>
        v ? 'new film grain parameters follow' : 'inherit film grain parameters')
    : true

  if (!params.updateParameters) {
    const refIdx = read('film_grain_params_ref_idx', 3, (v) =>
      `inherit film grain from reference slot ${v}`)
    if (!refFrameIdx.includes(refIdx)) {
      throw new Error(`AV1 film grain reference slot ${refIdx} is not one of this frame's references (named rejection)`)
    }
    const inherited = refFrames[refIdx]?.filmGrain
    if (!inherited) {
      throw new Error('AV1 film grain reference parameters are unavailable (named rejection)')
    }
    const seed = params.randomSeed
    const copied = {
      ...inherited,
      scalingPointsY: inherited.scalingPointsY.map((p) => [...p] as [number, number]),
      scalingPointsCb: inherited.scalingPointsCb.map((p) => [...p] as [number, number]),
      scalingPointsCr: inherited.scalingPointsCr.map((p) => [...p] as [number, number]),
      arCoeffsY: inherited.arCoeffsY.slice(),
      arCoeffsCb: inherited.arCoeffsCb.slice(),
      arCoeffsCr: inherited.arCoeffsCr.slice(),
      randomSeed: seed,
      updateParameters: false,
    }
    return copied
  }

  params.numYPoints = read('film_grain_num_y_points', 4, (v) => `${v} luma scaling points`)
  if (params.numYPoints > 14) {
    throw new Error('AV1 film grain has more than 14 luma scaling points (named rejection)')
  }
  params.scalingPointsY = readPoints(reader, params.numYPoints, 'y', add)

  if (!seq.color.monoChrome) {
    params.chromaScalingFromLuma = flag('film_grain_chroma_scaling_from_luma', (v) =>
      v ? 'chroma scaling derives from luma' : 'chroma has its own scaling')
  }
  if (
    seq.color.monoChrome ||
    params.chromaScalingFromLuma ||
    (seq.color.subsamplingX === 1 && seq.color.subsamplingY === 1 && params.numYPoints === 0)
  ) {
    params.numCbPoints = 0
    params.numCrPoints = 0
  } else {
    params.numCbPoints = read('film_grain_num_cb_points', 4, (v) => `${v} Cb scaling points`)
    if (params.numCbPoints > 10) {
      throw new Error('AV1 film grain has more than 10 Cb scaling points (named rejection)')
    }
    params.scalingPointsCb = readPoints(reader, params.numCbPoints, 'cb', add)
    params.numCrPoints = read('film_grain_num_cr_points', 4, (v) => `${v} Cr scaling points`)
    if (params.numCrPoints > 10) {
      throw new Error('AV1 film grain has more than 10 Cr scaling points (named rejection)')
    }
    params.scalingPointsCr = readPoints(reader, params.numCrPoints, 'cr', add)
    if (
      seq.color.subsamplingX === 1 && seq.color.subsamplingY === 1 &&
      ((params.numCbPoints === 0) !== (params.numCrPoints === 0))
    ) {
      throw new Error('AV1 4:2:0 film grain must apply to both chroma planes or neither (named rejection)')
    }
  }

  params.scalingShift = read('film_grain_scaling_shift', 2, (v) => `scaling shift ${v + 8}`) + 8
  params.arCoeffLag = read('film_grain_ar_coeff_lag', 2, (v) => `AR coefficient lag ${v}`)
  const numPosLuma = 2 * params.arCoeffLag * (params.arCoeffLag + 1)
  const numPosChroma = numPosLuma + (params.numYPoints > 0 ? 1 : 0)
  const readCoeffs = (name: string, count: number): number[] => {
    const values = new Array(count === numPosLuma ? 24 : 25).fill(0)
    for (let i = 0; i < count; i++) {
      const from = reader.position
      values[i] = reader.readBits(8) - 128
      add(`film_grain_${name}`, values[i], from, reader.position,
        `${name} AR coefficient ${i} = ${values[i]}`)
    }
    return values
  }
  if (params.numYPoints > 0) params.arCoeffsY = readCoeffs('y', numPosLuma)
  if (params.numCbPoints > 0 || params.chromaScalingFromLuma) {
    params.arCoeffsCb = readCoeffs('cb', numPosChroma)
  }
  if (params.numCrPoints > 0 || params.chromaScalingFromLuma) {
    params.arCoeffsCr = readCoeffs('cr', numPosChroma)
  }

  params.arCoeffShift = read('film_grain_ar_coeff_shift', 2, (v) => `AR coefficient shift ${v + 6}`) + 6
  params.grainScaleShift = read('film_grain_scale_shift', 2, (v) => `grain scale shift ${v}`)
  if (params.numCbPoints > 0) {
    params.cbMult = read('film_grain_cb_mult', 8, (v) => `Cb multiplier ${v}`)
    params.cbLumaMult = read('film_grain_cb_luma_mult', 8, (v) => `Cb luma multiplier ${v}`)
    params.cbOffset = read('film_grain_cb_offset', 9, (v) => `Cb offset ${v}`)
  }
  if (params.numCrPoints > 0) {
    params.crMult = read('film_grain_cr_mult', 8, (v) => `Cr multiplier ${v}`)
    params.crLumaMult = read('film_grain_cr_luma_mult', 8, (v) => `Cr luma multiplier ${v}`)
    params.crOffset = read('film_grain_cr_offset', 9, (v) => `Cr offset ${v}`)
  }
  params.overlapFlag = flag('film_grain_overlap', (v) =>
    v ? 'grain blocks overlap' : 'grain blocks do not overlap')
  params.clipToRestrictedRange = flag('film_grain_clip_to_restricted_range', (v) =>
    v ? 'clip to restricted range' : 'clip to full range')
  params.bitDepth = 8
  return params
}