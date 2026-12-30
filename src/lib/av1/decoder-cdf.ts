/**
 * AV1 frame entropy state. The default CDFs are parsed from libaom's
 * own initializers at build time (tables.ts); this module only clones
 * them into typed arrays and applies the adaptive update as symbols
 * are read. Nothing here ships in the core chunk: the frame decoder
 * and these tables belong to the lazy AV1 decoder.
 */
import {
  av1DefaultCoeffBaseEobMultiCdfs,
  av1DefaultCoeffBaseMultiCdfs,
  av1DefaultCoeffLpsMultiCdfs,
  av1DefaultDcSignCdfs,
  av1DefaultEobExtraCdfs,
  av1DefaultEobMulti1024Cdfs,
  av1DefaultEobMulti128Cdfs,
  av1DefaultEobMulti16Cdfs,
  av1DefaultEobMulti256Cdfs,
  av1DefaultEobMulti32Cdfs,
  av1DefaultEobMulti512Cdfs,
  av1DefaultEobMulti64Cdfs,
  av1DefaultAngleDeltaCdf,
  av1DefaultCflAlphaCdf,
  av1DefaultFilterIntraModeCdf,
  av1DefaultFilterIntraCdfs,
  av1DefaultSwitchableInterpCdf,
  av1DefaultInterCompoundModeCdf,
  av1DefaultInterintraCdf,
  av1DefaultInterintraModeCdf,
  av1DefaultWedgeInterintraCdf,
  av1DefaultCompoundTypeCdf,
  av1DefaultWedgeIdxCdf,
  av1DefaultMotionModeCdf,
  av1DefaultObmcCdf,
  av1DefaultCompInterCdf,
  av1DefaultCompRefTypeCdf,
  av1DefaultUniCompRefCdf,
  av1DefaultCompRefCdf,
  av1DefaultCompBwdrefCdf,
  av1DefaultSkipModeCdfs,
  av1DefaultCompoundIdxCdfs,
  av1DefaultCompGroupIdxCdfs,
  av1DefaultIntrabcCdf,
  av1DefaultTxfmPartitionCdf,
  av1DefaultCflSignCdf,
  av1DefaultIntraExtTxCdf,
  av1DefaultInterExtTxCdf,
  av1DefaultIfYModeCdf,
  av1DefaultIntraInterCdf,
  av1DefaultSingleRefCdf,
  av1DefaultNewmvCdf,
  av1DefaultZeromvCdf,
  av1DefaultRefmvCdf,
  av1DefaultDrlCdf,
  av1DefaultNmvContext,
  av1DefaultDeltaQCdf,
  av1DefaultDeltaLfCdf,
  av1DefaultDeltaLfMultiCdf,
  av1DefaultSwitchableRestoreCdf,
  av1DefaultWienerRestoreCdf,
  av1DefaultSgrprojRestoreCdf,
  av1DefaultKfYModeCdf,
  av1DefaultPaletteUvModeCdf,
  av1DefaultPaletteYModeCdf,
  av1DefaultPaletteYSizeCdf,
  av1DefaultPaletteUvSizeCdf,
  av1DefaultPaletteYColorIndexCdf,
  av1DefaultPaletteUvColorIndexCdf,
  av1DefaultSegmentPredCdf,
  av1DefaultSpatialPredSegTreeCdf,
  av1DefaultPartitionCdf,
  av1DefaultSkipTxfmCdfs,
  av1DefaultTxSizeCdf,
  av1DefaultTxbSkipCdfs,
  av1DefaultUvModeCdf,
} from './tables'
import { Av1ArithmeticDecoder, av1SymbolProbability, av1UpdateCdf } from './entropy'
import type { DecodeStep } from '../steps'
import { av1SymbolFieldId } from './field-names'

export type Cdf = Uint16Array
export type CdfRow = Cdf[]

const rows = (values: number[][]): CdfRow => values.map((row) => Uint16Array.from(row))
const rows2 = (values: number[][][]): CdfRow[] => values.map(rows)
const rows3 = (values: number[][][][]): CdfRow[][] => values.map(rows2)

export interface Av1NmvComponentState {
  classes: Cdf
  class0Fp: CdfRow
  fp: Cdf
  sign: Cdf
  class0Hp: Cdf
  hp: Cdf
  class0: Cdf
  bits: CdfRow
}

export interface Av1NmvState {
  joints: Cdf
  comps: [Av1NmvComponentState, Av1NmvComponentState]
}

export interface Av1FrameCdf {
  partition: CdfRow
  kfYMode: CdfRow[]
  ifYMode: CdfRow
  uvMode: CdfRow[]
  intraInter: CdfRow
  singleRef: CdfRow[]
  newmv: CdfRow
  zeromv: CdfRow
  refmv: CdfRow
  drl: CdfRow
  deltaQ: Cdf
  deltaLf: Cdf
  deltaLfMulti: CdfRow
  switchableRestore: Cdf
  wienerRestore: Cdf
  sgrprojRestore: Cdf
  nmv: Av1NmvState
  /** Separate adaptive MV context for intra-block-copy DVs. */
  ndvc: Av1NmvState
  txSize: CdfRow[]
  intraExtTx: CdfRow[][]
  interExtTx: CdfRow[]
  angleDelta: CdfRow
  cflSign: Cdf
  cflAlpha: CdfRow
  filterIntra: CdfRow
  filterIntraMode: Cdf
  switchableInterp: CdfRow
  interCompoundMode: CdfRow
  interintra: CdfRow
  interintraMode: CdfRow
  wedgeInterintra: CdfRow
  compoundType: CdfRow
  wedgeIdx: CdfRow
  motionMode: CdfRow
  obmc: CdfRow
  compInter: CdfRow
  compRefType: CdfRow
  uniCompRef: CdfRow[]
  compRef: CdfRow[]
  compBwdRef: CdfRow[]
  skipMode: CdfRow
  compoundIdx: CdfRow
  compGroupIdx: CdfRow
  intrabc: Cdf
  txfmPartition: CdfRow
  paletteYMode: CdfRow[]
  paletteUvMode: CdfRow
  paletteYSize: CdfRow
  paletteUvSize: CdfRow
  paletteYColorIndex: CdfRow[]
  paletteUvColorIndex: CdfRow[]
  segmentPred: CdfRow
  spatialPredSeg: CdfRow
  skipTxfm: CdfRow
  txbSkip: CdfRow[]
  eobExtra: CdfRow[][]
  dcSign: CdfRow[]
  eobMulti16: CdfRow[]
  eobMulti32: CdfRow[]
  eobMulti64: CdfRow[]
  eobMulti128: CdfRow[]
  eobMulti256: CdfRow[]
  eobMulti512: CdfRow[]
  eobMulti1024: CdfRow[]
  coeffBaseEob: CdfRow[][]
  coeffBase: CdfRow[][]
  coeffBr: CdfRow[][]
}

function makeNmv(): Av1NmvState {
  const [joints, comps] = av1DefaultNmvContext
  return {
    joints: Uint16Array.from(joints),
    comps: comps.map(([classes, class0Fp, fp, sign, class0Hp, hp, class0, bits]) => ({
      classes: Uint16Array.from(classes),
      class0Fp: rows(class0Fp),
      fp: Uint16Array.from(fp),
      sign: Uint16Array.from(sign),
      class0Hp: Uint16Array.from(class0Hp),
      hp: Uint16Array.from(hp),
      class0: Uint16Array.from(class0),
      bits: rows(bits),
    })) as [Av1NmvComponentState, Av1NmvComponentState],
  }
}

/** The token CDFs are selected by the frame's base_q_idx (libaom
 *  get_q_ctx), while the mode CDFs have one shared default table. */
export function makeAv1FrameCdf(baseQIdx: number): Av1FrameCdf {
  const qctx = baseQIdx <= 20 ? 0 : baseQIdx <= 60 ? 1 : baseQIdx <= 120 ? 2 : 3
  return {
    partition: rows(av1DefaultPartitionCdf),
    kfYMode: rows2(av1DefaultKfYModeCdf),
    ifYMode: rows(av1DefaultIfYModeCdf),
    uvMode: rows2(av1DefaultUvModeCdf),
    intraInter: rows(av1DefaultIntraInterCdf),
    singleRef: rows2(av1DefaultSingleRefCdf),
    newmv: rows(av1DefaultNewmvCdf),
    zeromv: rows(av1DefaultZeromvCdf),
    refmv: rows(av1DefaultRefmvCdf),
    drl: rows(av1DefaultDrlCdf),
    deltaQ: Uint16Array.from(av1DefaultDeltaQCdf),
    deltaLf: Uint16Array.from(av1DefaultDeltaLfCdf),
    deltaLfMulti: rows(av1DefaultDeltaLfMultiCdf),
    switchableRestore: Uint16Array.from(av1DefaultSwitchableRestoreCdf),
    wienerRestore: Uint16Array.from(av1DefaultWienerRestoreCdf),
    sgrprojRestore: Uint16Array.from(av1DefaultSgrprojRestoreCdf),
    nmv: makeNmv(),
    ndvc: makeNmv(),
    txSize: rows2(av1DefaultTxSizeCdf),
    intraExtTx: rows3(av1DefaultIntraExtTxCdf),
    interExtTx: rows2(av1DefaultInterExtTxCdf),
    angleDelta: rows(av1DefaultAngleDeltaCdf),
    cflSign: Uint16Array.from(av1DefaultCflSignCdf),
    cflAlpha: rows(av1DefaultCflAlphaCdf),
    filterIntra: rows(av1DefaultFilterIntraCdfs),
    filterIntraMode: Uint16Array.from(av1DefaultFilterIntraModeCdf),
    switchableInterp: rows(av1DefaultSwitchableInterpCdf),
    interCompoundMode: rows(av1DefaultInterCompoundModeCdf),
    interintra: rows(av1DefaultInterintraCdf),
    interintraMode: rows(av1DefaultInterintraModeCdf),
    wedgeInterintra: rows(av1DefaultWedgeInterintraCdf),
    compoundType: rows(av1DefaultCompoundTypeCdf),
    wedgeIdx: rows(av1DefaultWedgeIdxCdf),
    motionMode: rows(av1DefaultMotionModeCdf),
    obmc: rows(av1DefaultObmcCdf),
    compInter: rows(av1DefaultCompInterCdf),
    compRefType: rows(av1DefaultCompRefTypeCdf),
    uniCompRef: rows2(av1DefaultUniCompRefCdf),
    compRef: rows2(av1DefaultCompRefCdf),
    compBwdRef: rows2(av1DefaultCompBwdrefCdf),
    skipMode: rows(av1DefaultSkipModeCdfs),
    compoundIdx: rows(av1DefaultCompoundIdxCdfs),
    compGroupIdx: rows(av1DefaultCompGroupIdxCdfs),
    intrabc: Uint16Array.from(av1DefaultIntrabcCdf),
    txfmPartition: rows(av1DefaultTxfmPartitionCdf),
    paletteYMode: rows2(av1DefaultPaletteYModeCdf),
    paletteUvMode: rows(av1DefaultPaletteUvModeCdf),
    paletteYSize: rows(av1DefaultPaletteYSizeCdf),
    paletteUvSize: rows(av1DefaultPaletteUvSizeCdf),
    paletteYColorIndex: rows2(av1DefaultPaletteYColorIndexCdf),
    paletteUvColorIndex: rows2(av1DefaultPaletteUvColorIndexCdf),
    segmentPred: rows(av1DefaultSegmentPredCdf),
    spatialPredSeg: rows(av1DefaultSpatialPredSegTreeCdf),
    skipTxfm: rows(av1DefaultSkipTxfmCdfs),
    txbSkip: rows2(av1DefaultTxbSkipCdfs[qctx]!),
    eobExtra: rows3(av1DefaultEobExtraCdfs[qctx]!),
    dcSign: rows2(av1DefaultDcSignCdfs[qctx]!),
    eobMulti16: rows2(av1DefaultEobMulti16Cdfs[qctx]!),
    eobMulti32: rows2(av1DefaultEobMulti32Cdfs[qctx]!),
    eobMulti64: rows2(av1DefaultEobMulti64Cdfs[qctx]!),
    eobMulti128: rows2(av1DefaultEobMulti128Cdfs[qctx]!),
    eobMulti256: rows2(av1DefaultEobMulti256Cdfs[qctx]!),
    eobMulti512: rows2(av1DefaultEobMulti512Cdfs[qctx]!),
    eobMulti1024: rows2(av1DefaultEobMulti1024Cdfs[qctx]!),
    coeffBaseEob: rows3(av1DefaultCoeffBaseEobMultiCdfs[qctx]!),
    coeffBase: rows3(av1DefaultCoeffBaseMultiCdfs[qctx]!),
    coeffBr: rows3(av1DefaultCoeffLpsMultiCdfs[qctx]!),
  }
}

/** Thrown to stop a syntax-only EC replay once the requested symbol
 *  range has been traced. Not an error condition. */
export class Av1TraceComplete extends Error {
  constructor() {
    super('AV1 trace complete')
    this.name = 'Av1TraceComplete'
  }
}

export interface Av1SymbolTrace {
  field: number
  value: number
  context: number
  nsyms: number
  /** Full ICDF row before/after the adaptive update (replay only). */
  cdfBefore: Uint16Array
  cdfAfter: Uint16Array
  /** Selected symbol probability in Q15, before/after adaptation. */
  probBefore: number
  probAfter: number
  rangeBefore: number
  rangeAfter: number
  difBefore: number
  difAfter: number
  cntBefore: number
  cntAfter: number
  /** Selected sub-interval in pre-normalization range units. */
  intervalLow: number
  intervalHigh: number
  renormBytes: number
  bitStart: number
  bitEnd: number
  cost: number
}

export interface Av1SymbolSink {
  steps: DecodeStep[]
  decoder: Av1ArithmeticDecoder
  tileStartByte: number
  tileEndByte: number
  tileIndex: number
  blockIndex: number
  disableCdfUpdate: boolean
  /** Replay-only full-symbol trace (the EC tab's CDF rows). */
  trace?: (record: Av1SymbolTrace) => void
  traceBlockIndex?: number
  traceStepStart?: number
  traceStepEnd?: number
}

/** Read one arithmetic-coded symbol and leave one honest step. The
 *  bit range is libaom's od_ec_dec_tell interval: arithmetic coding
 *  has no per-symbol byte boundary, so tell is the exact bit-usage
 *  measure the decoder itself uses. */
export function av1ReadSymbol(
  sink: Av1SymbolSink,
  cdf: Cdf,
  nsyms: number,
  field: string,
  context: number,
): number {
  const beforeTell = sink.decoder.tell()
  const beforeFrac = sink.decoder.tellFrac()
  const rangeBefore = sink.decoder.range
  const difBefore = sink.decoder.offset
  const cntBefore = sink.decoder.count
  const bytesBefore = sink.decoder.bytesRead
  const stepIndex = sink.steps.length
  const tracing = sink.trace !== undefined &&
    (sink.traceBlockIndex === undefined || sink.traceBlockIndex === sink.blockIndex) &&
    (sink.traceStepStart === undefined || stepIndex >= sink.traceStepStart) &&
    (sink.traceStepEnd === undefined || stepIndex < sink.traceStepEnd)
  const cdfBefore = tracing ? new Uint16Array(cdf) : null
  const count = cdf[nsyms] ?? 0
  const value = sink.decoder.decodeCdf(cdf, nsyms)
  const interval = sink.decoder.symbolInterval
  const selected = av1SymbolProbability(cdf, value)
  const fieldId = av1SymbolFieldId(field)
  const afterTell = sink.decoder.tell()
  const cost = (sink.decoder.tellFrac() - beforeFrac) / 8
  const startBit = sink.tileStartByte * 8 + Math.max(0, Math.floor(beforeTell))
  const endBit = Math.max(startBit + 1, sink.tileStartByte * 8 + Math.ceil(afterTell))
  const bitEnd = Math.min(endBit, sink.tileEndByte * 8)
  const step = {
    type: 'av1:symbol',
    category: 'av1',
    bitStart: startBit,
    bitEnd,
    field: fieldId,
    value,
    context,
    cdf: selected,
    range: sink.decoder.range,
    count,
    tileIndex: sink.tileIndex,
    blockIndex: sink.blockIndex,
    cost,
  } as unknown as DecodeStep
  sink.steps.push(step)
  if (!sink.disableCdfUpdate) av1UpdateCdf(cdf, value, nsyms)
  if (tracing && cdfBefore) {
    sink.trace!({
      field: fieldId,
      value,
      context,
      nsyms,
      cdfBefore,
      cdfAfter: new Uint16Array(cdf),
      probBefore: selected,
      probAfter: av1SymbolProbability(cdf, value),
      rangeBefore,
      rangeAfter: sink.decoder.range,
      difBefore,
      difAfter: sink.decoder.offset,
      cntBefore,
      cntAfter: sink.decoder.count,
      intervalLow: interval.low,
      intervalHigh: interval.high,
      renormBytes: sink.decoder.bytesRead - bytesBefore,
      bitStart: startBit,
      bitEnd,
      cost,
    })
    if (sink.traceStepEnd !== undefined && stepIndex + 1 >= sink.traceStepEnd) {
      throw new Av1TraceComplete()
    }
  }
  return value
}


function cloneCdf(cdf: Cdf): Cdf {
  return new Uint16Array(cdf)
}
function cloneRows(rowsIn: CdfRow): CdfRow {
  return rowsIn.map(cloneCdf)
}
function cloneRows2(rowsIn: CdfRow[]): CdfRow[] {
  return rowsIn.map(cloneRows)
}
function cloneRows3(rowsIn: CdfRow[][]): CdfRow[][] {
  return rowsIn.map(cloneRows2)
}
function cloneNmv(nmv: Av1NmvState): Av1NmvState {
  return {
    joints: cloneCdf(nmv.joints),
    comps: nmv.comps.map((c) => ({
      classes: cloneCdf(c.classes),
      class0Fp: cloneRows(c.class0Fp),
      fp: cloneCdf(c.fp),
      sign: cloneCdf(c.sign),
      class0Hp: cloneCdf(c.class0Hp),
      hp: cloneCdf(c.hp),
      class0: cloneCdf(c.class0),
      bits: cloneRows(c.bits),
    })) as [Av1NmvComponentState, Av1NmvComponentState],
  }
}

/** A deep copy for reference-frame context storage. CDF arrays are
 *  mutated by the arithmetic decoder's adaptation, so each reference
 *  slot needs its own copy. */
export function cloneAv1FrameCdf(cdf: Av1FrameCdf): Av1FrameCdf {
  return {
    partition: cloneRows(cdf.partition),
    kfYMode: cloneRows2(cdf.kfYMode),
    ifYMode: cloneRows(cdf.ifYMode),
    uvMode: cloneRows2(cdf.uvMode),
    intraInter: cloneRows(cdf.intraInter),
    singleRef: cloneRows2(cdf.singleRef),
    newmv: cloneRows(cdf.newmv),
    zeromv: cloneRows(cdf.zeromv),
    refmv: cloneRows(cdf.refmv),
    drl: cloneRows(cdf.drl),
    deltaQ: cloneCdf(cdf.deltaQ),
    deltaLf: cloneCdf(cdf.deltaLf),
    deltaLfMulti: cloneRows(cdf.deltaLfMulti),
    switchableRestore: cloneCdf(cdf.switchableRestore),
    wienerRestore: cloneCdf(cdf.wienerRestore),
    sgrprojRestore: cloneCdf(cdf.sgrprojRestore),
    nmv: cloneNmv(cdf.nmv),
    ndvc: cloneNmv(cdf.ndvc),
    txSize: cloneRows2(cdf.txSize),
    intraExtTx: cloneRows3(cdf.intraExtTx),
    interExtTx: cloneRows2(cdf.interExtTx),
    angleDelta: cloneRows(cdf.angleDelta),
    cflSign: cloneCdf(cdf.cflSign),
    cflAlpha: cloneRows(cdf.cflAlpha),
    filterIntra: cloneRows(cdf.filterIntra),
    filterIntraMode: cloneCdf(cdf.filterIntraMode),
    switchableInterp: cloneRows(cdf.switchableInterp),
    interCompoundMode: cloneRows(cdf.interCompoundMode),
    interintra: cloneRows(cdf.interintra),
    interintraMode: cloneRows(cdf.interintraMode),
    wedgeInterintra: cloneRows(cdf.wedgeInterintra),
    compoundType: cloneRows(cdf.compoundType),
    wedgeIdx: cloneRows(cdf.wedgeIdx),
    motionMode: cloneRows(cdf.motionMode),
    obmc: cloneRows(cdf.obmc),
    compInter: cloneRows(cdf.compInter),
    compRefType: cloneRows(cdf.compRefType),
    uniCompRef: cloneRows2(cdf.uniCompRef),
    compRef: cloneRows2(cdf.compRef),
    compBwdRef: cloneRows2(cdf.compBwdRef),
    skipMode: cloneRows(cdf.skipMode),
    compoundIdx: cloneRows(cdf.compoundIdx),
    compGroupIdx: cloneRows(cdf.compGroupIdx),
    intrabc: cloneCdf(cdf.intrabc),
    txfmPartition: cloneRows(cdf.txfmPartition),
    paletteYMode: cloneRows2(cdf.paletteYMode),
    paletteUvMode: cloneRows(cdf.paletteUvMode),
    paletteYSize: cloneRows(cdf.paletteYSize),
    paletteUvSize: cloneRows(cdf.paletteUvSize),
    paletteYColorIndex: cloneRows2(cdf.paletteYColorIndex),
    paletteUvColorIndex: cloneRows2(cdf.paletteUvColorIndex),
    segmentPred: cloneRows(cdf.segmentPred),
    spatialPredSeg: cloneRows(cdf.spatialPredSeg),
    skipTxfm: cloneRows(cdf.skipTxfm),
    txbSkip: cloneRows2(cdf.txbSkip),
    eobExtra: cloneRows3(cdf.eobExtra),
    dcSign: cloneRows2(cdf.dcSign),
    eobMulti16: cloneRows2(cdf.eobMulti16),
    eobMulti32: cloneRows2(cdf.eobMulti32),
    eobMulti64: cloneRows2(cdf.eobMulti64),
    eobMulti128: cloneRows2(cdf.eobMulti128),
    eobMulti256: cloneRows2(cdf.eobMulti256),
    eobMulti512: cloneRows2(cdf.eobMulti512),
    eobMulti1024: cloneRows2(cdf.eobMulti1024),
    coeffBaseEob: cloneRows3(cdf.coeffBaseEob),
    coeffBase: cloneRows3(cdf.coeffBase),
    coeffBr: cloneRows3(cdf.coeffBr),
  }
}

/** libaom's av1_reset_cdf_symbol_counters: keep the adapted CDF values
 *  but clear each row's adaptation counter (the extra slot past the
 *  final zero). A reference frame's saved context must be stored this
 *  way; otherwise the next frame starts adapting at the previous
 *  frame's rate and every reused context drifts. */
function resetCdfCounters(value: unknown): void {
  if (value instanceof Uint16Array) {
    if (value.length > 1) value[value.length - 1] = 0
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) resetCdfCounters(item)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) resetCdfCounters(item)
  }
}

export function resetAv1FrameCdfCounters(cdf: Av1FrameCdf): void {
  resetCdfCounters(cdf)
}
