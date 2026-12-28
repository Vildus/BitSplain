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

export type Cdf = Uint16Array
export type CdfRow = Cdf[]

const rows = (values: number[][]): CdfRow => values.map((row) => Uint16Array.from(row))
const rows2 = (values: number[][][]): CdfRow[] => values.map(rows)
const rows3 = (values: number[][][][]): CdfRow[][] => values.map(rows2)

export interface Av1FrameCdf {
  partition: CdfRow
  kfYMode: CdfRow[]
  uvMode: CdfRow[]
  txSize: CdfRow[]
  intraExtTx: CdfRow[][]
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

/** The token CDFs are selected by the frame's base_q_idx (libaom
 *  get_q_ctx), while the mode CDFs have one shared default table. */
export function makeAv1FrameCdf(baseQIdx: number): Av1FrameCdf {
  const qctx = baseQIdx <= 20 ? 0 : baseQIdx <= 60 ? 1 : baseQIdx <= 120 ? 2 : 3
  return {
    partition: rows(av1DefaultPartitionCdf),
    kfYMode: rows2(av1DefaultKfYModeCdf),
    uvMode: rows2(av1DefaultUvModeCdf),
    txSize: rows2(av1DefaultTxSizeCdf),
    intraExtTx: rows3(av1DefaultIntraExtTxCdf),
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
  fieldNames: string[]
  fieldIds: Map<string, number>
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
  let fieldId = sink.fieldIds.get(field)
  if (fieldId === undefined) {
    fieldId = sink.fieldNames.length
    sink.fieldNames.push(field)
    sink.fieldIds.set(field, fieldId)
  }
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
