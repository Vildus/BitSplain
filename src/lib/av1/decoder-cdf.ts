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
  av1DefaultKfYModeCdf,
  av1DefaultPaletteUvModeCdf,
  av1DefaultPaletteYModeCdf,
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
  nmv: Av1NmvState
  txSize: CdfRow[]
  intraExtTx: CdfRow[][]
  interExtTx: CdfRow[]
  angleDelta: CdfRow
  cflSign: Cdf
  cflAlpha: CdfRow
  paletteYMode: CdfRow[]
  paletteUvMode: CdfRow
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
    nmv: makeNmv(),
    txSize: rows2(av1DefaultTxSizeCdf),
    intraExtTx: rows3(av1DefaultIntraExtTxCdf),
    interExtTx: rows2(av1DefaultInterExtTxCdf),
    angleDelta: rows(av1DefaultAngleDeltaCdf),
    cflSign: Uint16Array.from(av1DefaultCflSignCdf),
    cflAlpha: rows(av1DefaultCflAlphaCdf),
    paletteYMode: rows2(av1DefaultPaletteYModeCdf),
    paletteUvMode: rows(av1DefaultPaletteUvModeCdf),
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

export interface Av1SymbolSink {
  steps: DecodeStep[]
  decoder: Av1ArithmeticDecoder
  tileStartByte: number
  tileEndByte: number
  tileIndex: number
  blockIndex: number
  disableCdfUpdate: boolean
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
  const count = cdf[nsyms] ?? 0
  const value = sink.decoder.decodeCdf(cdf, nsyms)
  const selected = av1SymbolProbability(cdf, value)
  const fieldId = av1SymbolFieldId(field)
  const afterTell = sink.decoder.tell()
  const startBit = sink.tileStartByte * 8 + Math.max(0, Math.floor(beforeTell))
  const endBit = Math.max(startBit + 1, sink.tileStartByte * 8 + Math.ceil(afterTell))
  sink.steps.push({
    type: 'av1:symbol',
    category: 'av1',
    bitStart: startBit,
    bitEnd: Math.min(endBit, sink.tileEndByte * 8),
    field: fieldId,
    value,
    context,
    cdf: selected,
    range: sink.decoder.range,
    count,
    tileIndex: sink.tileIndex,
    blockIndex: sink.blockIndex,
  })
  if (!sink.disableCdfUpdate) av1UpdateCdf(cdf, value, nsyms)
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
    nmv: cloneNmv(cdf.nmv),
    txSize: cloneRows2(cdf.txSize),
    intraExtTx: cloneRows3(cdf.intraExtTx),
    interExtTx: cloneRows2(cdf.interExtTx),
    angleDelta: cloneRows(cdf.angleDelta),
    cflSign: cloneCdf(cdf.cflSign),
    cflAlpha: cloneRows(cdf.cflAlpha),
    paletteYMode: cloneRows2(cdf.paletteYMode),
    paletteUvMode: cloneRows(cdf.paletteUvMode),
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
