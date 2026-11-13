/**
 * The step model: every action the decoder takes is one discriminated-union
 * member of `DecodeStep`. Steps are appended to a flat, ordered log and each
 * one anchors to an exact bit range of the input file.
 *
 * The generator-based decoder produces these; `decodeAll` collects them and
 * aggregates the structural ones into the `FileModel` tree.
 */
import type { HuffmanTableInfo } from './huffman'

export type StepCategory =
  | 'gzipHeader'
  | 'gzipTrailer'
  | 'structure'
  | 'blockHeader'
  | 'table'
  | 'symbol'
  | 'token'
  | 'error'

export interface StepBase {
  category: StepCategory
  /** Bit range of the input file this step consumed (or covers). */
  bitStart: number
  bitEnd: number
  /** Human-readable one-liner shown in the timeline and inspector. */
  description: string
  /** Fine-grained steps (e.g. single bits of a Huffman walk) can be toggled off in the UI. */
  fine?: boolean
}

// ---------------------------------------------------------------------------
// gzip container steps (RFC 1952)
// ---------------------------------------------------------------------------

export type GzipHeaderField =
  | 'magic'
  | 'cm'
  | 'flg'
  | 'mtime'
  | 'xfl'
  | 'os'
  | 'fextra'
  | 'fname'
  | 'fcomment'
  | 'fhcrc'

export interface GzipMemberStartStep extends StepBase {
  type: 'gzip:member-start'
  memberIndex: number
  byteOffset: number
}

export interface GzipHeaderFieldStep extends StepBase {
  type: 'gzip:header-field'
  memberIndex: number
  field: GzipHeaderField
  /** Raw bytes of the field, in file order. */
  raw: number[]
  /** Decoded value (byte, number, or string for FNAME/FCOMMENT). */
  value?: number | string
  /** What the value means, e.g. "CM = 8 ⇒ DEFLATE". */
  meaning: string
}

export interface GzipTrailerStep extends StepBase {
  type: 'gzip:trailer'
  memberIndex: number
  crcExpected: number
  crcActual: number
  crcOk: boolean
  isizeExpected: number
  isizeActual: number
  isizeOk: boolean
}

export interface GzipMemberEndStep extends StepBase {
  type: 'gzip:member-end'
  memberIndex: number
  outputStart: number
  outputEnd: number
}

// ---------------------------------------------------------------------------
// DEFLATE steps (RFC 1951)
// ---------------------------------------------------------------------------

export interface DeflateBlockStartStep extends StepBase {
  type: 'deflate:block-start'
  memberIndex: number
  blockIndex: number
  /** BFINAL */
  final: boolean
  /** BTYPE: 0 stored, 1 fixed, 2 dynamic, 3 invalid */
  blockType: 0 | 1 | 2 | 3
}

export interface DeflateStoredHeaderStep extends StepBase {
  type: 'deflate:stored-header'
  blockIndex: number
  len: number
  nlen: number
  /** One's complement check passed. */
  ok: boolean
}

export interface DeflateStoredCopyStep extends StepBase {
  type: 'deflate:stored-copy'
  blockIndex: number
  byteOffset: number
  length: number
  outputStart: number
}

export interface DeflateFixedTablesStep extends StepBase {
  type: 'deflate:fixed-tables'
}

export interface DeflateDynamicCountsStep extends StepBase {
  type: 'deflate:dynamic:counts'
  blockIndex: number
  /** HLIT: number of literal/length codes - 257 (5 bits). */
  hlit: number
  /** HDIST: number of distance codes - 1 (5 bits). */
  hdist: number
  /** HCLEN: number of code-length codes - 4 (4 bits). */
  hclen: number
}

export interface DeflateClLengthsStep extends StepBase {
  type: 'deflate:dynamic:cl-lengths'
  blockIndex: number
  /** Code lengths for the 19-symbol code-length alphabet, in file (permuted) order. */
  permutedLengths: number[]
  /** Same lengths, indexed by code-length symbol 0..18. */
  lengthsBySymbol: number[]
  hclen: number
}

export interface DeflateClTableStep extends StepBase {
  type: 'deflate:dynamic:cl-table'
  blockIndex: number
  table: HuffmanTableInfo
}

/** A single code-length symbol decoded while reading the HLIT+HDIST lengths. */
export interface DeflateCodeLengthStep extends StepBase {
  type: 'deflate:dynamic:code-length'
  blockIndex: number
  /** Index in the combined HLIT+HDIST sequence (0 .. hlit+hdist). */
  position: number
  symbol: number
  codeBinary: string
  /** Code length that this symbol writes. */
  length: number
}

export interface DeflateCodeLengthRepeatStep extends StepBase {
  type: 'deflate:dynamic:code-length-repeat'
  blockIndex: number
  position: number
  /** 16 = copy previous 3-6 times, 17 = repeat zero 3-10 times, 18 = repeat zero 11-138 times. */
  op: 16 | 17 | 18
  /** Total number of lengths written by this operator. */
  repeat: number
  /** Raw extra-bits value (not the final repeat count). */
  extraBitsRaw: number
}

export interface DeflateLengthsCompleteStep extends StepBase {
  type: 'deflate:dynamic:lengths-complete'
  blockIndex: number
  litLengths: number[]
  distLengths: number[]
  hlit: number
  hdist: number
}

export interface DeflateTableStep extends StepBase {
  type: 'deflate:table'
  blockIndex: number
  which: 'litlen' | 'dist'
  table: HuffmanTableInfo
}

/** Fine-grained: a single bit consumed while walking a Huffman code. */
export interface DeflateSymbolBitStep extends StepBase {
  type: 'deflate:symbol-bit'
  blockIndex: number
  /** The bit value just consumed (it is the next MSB of the code being built). */
  bit: number
  /** Code accumulated so far, MSB first, as a binary string. */
  codeSoFar: string
}

export interface DeflateLiteralStep extends StepBase {
  type: 'deflate:token:literal'
  blockIndex: number
  symbol: number
  codeBinary: string
  byte: number
  outputStart: number
}

export interface DeflateMatchStep extends StepBase {
  type: 'deflate:token:match'
  blockIndex: number
  /** Length symbol (257..285). */
  lengthSymbol: number
  lengthCodeBinary: string
  /** Raw extra-bits value and how many extra bits were consumed. */
  lengthExtraRaw: number
  lengthExtraCount: number
  /** Final match length (base + extra). */
  length: number
  /** Distance symbol (0..29). */
  distSymbol: number
  distCodeBinary: string
  distExtraRaw: number
  distExtraCount: number
  /** Final distance (base + extra). */
  distance: number
  outputStart: number
}

export interface DeflateEndOfBlockStep extends StepBase {
  type: 'deflate:eob'
  blockIndex: number
  codeBinary: string
}

export interface BlockStats {
  literals: number
  matches: number
  matchBytes: number
  outputBytes: number
}

export interface DeflateBlockEndStep extends StepBase {
  type: 'deflate:block-end'
  memberIndex: number
  blockIndex: number
  stats: BlockStats
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface DecodeErrorStep extends StepBase {
  type: 'decode:error'
  stage: string
  message: string
}

export type DecodeStep =
  | GzipMemberStartStep
  | GzipHeaderFieldStep
  | GzipTrailerStep
  | GzipMemberEndStep
  | DeflateBlockStartStep
  | DeflateStoredHeaderStep
  | DeflateStoredCopyStep
  | DeflateFixedTablesStep
  | DeflateDynamicCountsStep
  | DeflateClLengthsStep
  | DeflateClTableStep
  | DeflateCodeLengthStep
  | DeflateCodeLengthRepeatStep
  | DeflateLengthsCompleteStep
  | DeflateTableStep
  | DeflateSymbolBitStep
  | DeflateLiteralStep
  | DeflateMatchStep
  | DeflateEndOfBlockStep
  | DeflateBlockEndStep
  | DecodeErrorStep

/** Categories offered as timeline filters, in display order. */
export const STEP_CATEGORIES: { id: StepCategory; label: string }[] = [
  { id: 'gzipHeader', label: 'gzip header' },
  { id: 'gzipTrailer', label: 'gzip trailer' },
  { id: 'structure', label: 'structure' },
  { id: 'blockHeader', label: 'block headers' },
  { id: 'table', label: 'Huffman tables' },
  { id: 'symbol', label: 'symbol bits' },
  { id: 'token', label: 'tokens' },
  { id: 'error', label: 'errors' },
]

/** Steps that produce output bytes (used for output highlighting / jump-to-byte). */
export function stepOutputRange(step: DecodeStep): [number, number] | null {
  switch (step.type) {
    case 'deflate:token:literal':
      return [step.outputStart, step.outputStart + 1]
    case 'deflate:token:match':
      return [step.outputStart, step.outputStart + step.length]
    case 'deflate:stored-copy':
      return [step.outputStart, step.outputStart + step.length]
    default:
      return null
  }
}
