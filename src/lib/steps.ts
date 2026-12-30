/**
 * The step model: every action the decoder takes is one discriminated-union
 * member of `DecodeStep`. Steps are appended to a flat, ordered log and each
 * one anchors to an exact bit range of the input file.
 *
 * The generator-based decoder produces these; `decodeAll` collects them and
 * aggregates the structural ones into the `FileModel` tree.
 */
import type { HuffmanTableInfo } from './huffman'
import type { FseTableInfo } from './zstd/fse'
import type { ZstdHuffmanTableInfo } from './zstd/huffman-zstd'

export type StepCategory =
  | 'gzipHeader'
  | 'gzipTrailer'
  | 'zipContainer'
  | 'zstdContainer'
  | 'pngContainer'
  | 'lzmaHeader'
  | 'celt'
  | 'silk'
  | 'xzContainer'
  | 'probability'
  | 'flacContainer'
  | 'bzContainer'
  | 'gifContainer'
  | '7zContainer'
  | 'jpegContainer'
  | 'oggContainer'
  | 'vorbisContainer'
  | 'vorbis'
  | 'brContainer'
  | 'lz4Container'
  | 'webpContainer'
  | 'mp4Container'
  | 'avifContainer'
  | 'mkvContainer'
  | 'avcHeader'
  | 'avc'
  | 'vp8Header'
  | 'vp8'
  | 'vp9Header'
  | 'vp9'
  | 'av1Header'
  | 'av1'
  | 'mp3Container'
  | 'aacContainer'
  | 'aac'
  | 'structure'
  | 'blockHeader'
  | 'table'
  | 'token'
  | 'literal'
  | 'sequence'
  | 'error'

/**
 * A bit range inside a step, highlighted separately in the Bit Stream
 * view: `group` picks the color (the semantic owner of the bits — e.g.
 * DEFLATE's length vs distance, zstd's three FSE state machines), `role`
 * picks the fill (entropy-coded bits read through a table vs raw "+ n
 * bits" arguments vs structural header bits).
 */
export interface StepBitField {
  group: string
  role: 'code' | 'argument' | 'structure'
  bitStart: number
  bitEnd: number
  label: string
}

export interface StepBase {
  category: StepCategory
  /** Bit range of the input file this step consumed (or covers). */
  bitStart: number
  bitEnd: number
  /**
   * Human-readable one-liner shown in the timeline and inspector —
   * OPTIONAL on hot per-symbol steps (millions per file): those derive
   * theirs lazily via `stepDescription()` (src/lib/step-description.ts),
   * the same treatment the bit-field layouts got. Cold structural steps
   * keep their materialized description (they may embed decode-time
   * context that is not on the step).
   */
  description?: string
  /**
   * Optional sub-ranges of [bitStart, bitEnd), each with its own color
   * and fill in the Bit Stream view (code vs argument bits, per-field
   * coloring). When absent, the whole range gets the standard highlight.
   */
  bitFields?: StepBitField[]
  /**
   * With bitFields: color the fields LOCALLY — distinct groups within
   * this step get distinct colors (blue, amber, violet, …) regardless
   * of any global palette, since colors only need to separate meanings
   * inside the one step. Without it, groups map to global colors.
   */
  localFieldColors?: boolean
  /** Exact per-fragment ranges when a step's bytes are not physically
   *  contiguous in the file (an AVIF item with multiple iloc extents).
   *  `bitStart`/`bitEnd` remain the enclosing range; this list is the
   *  truth for renderers that can show discontiguous highlights. */
  bitRanges?: { bitStart: number; bitEnd: number }[]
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

/** One 3-bit code-length read for the code-length alphabet (first tree). */
export interface DeflateClLengthStep extends StepBase {
  type: 'deflate:dynamic:cl-length'
  blockIndex: number
  /** Index in the permuted read order (0..HCLEN-1). */
  readIndex: number
  /** The code-length alphabet symbol this length belongs to. */
  symbol: number
  /** The 3-bit code length read. */
  value: number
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

export interface DeflateLiteralStep extends StepBase {
  type: 'deflate:token:literal'
  blockIndex: number
  symbol: number
  /** The canonical Huffman code value and its length (MSB first) —
   *  numbers, not a string: the display binary derives on demand. */
  code: number
  codeLen: number
  outputStart: number
}

export interface DeflateMatchStep extends StepBase {
  type: 'deflate:token:match'
  blockIndex: number
  /** Length symbol (257..285). */
  lengthSymbol: number
  /** The length code's value + length (numbers; display derives). */
  lengthCode: number
  lengthCodeLen: number
  /** Raw extra-bits value and how many extra bits were consumed. */
  lengthExtraRaw: number
  lengthExtraCount: number
  /** Final match length (base + extra). */
  length: number
  /** Distance symbol (0..29). */
  distSymbol: number
  distCode: number
  distCodeLen: number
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

// ---------------------------------------------------------------------------
// zlib stream steps (RFC 1950)
// ---------------------------------------------------------------------------

export interface ZlibHeaderFieldStep extends StepBase {
  type: 'zlib:header-field'
  field: 'cmf' | 'flg'
  raw: number[]
  value?: number
  meaning: string
}

export interface ZlibAdlerCheckStep extends StepBase {
  type: 'zlib:adler-check'
  expected: number
  actual: number
  ok: boolean
}

// ---------------------------------------------------------------------------
// ZIP container steps (PKWARE APPNOTE)
// ---------------------------------------------------------------------------

export interface ZipEocdSearchStep extends StepBase {
  type: 'zip:eocd-search'
  /** Byte offset where the EOCD signature was found (-1 = not found). */
  foundOffset: number
  /** First byte offset examined while scanning backwards. */
  scannedFrom: number
  /** Bytes before the zip data (self-extracting stub). */
  prefixBytes: number
}

export type ZipEocdField =
  | 'disk'
  | 'cd-disk'
  | 'entries-disk'
  | 'entries-total'
  | 'cd-size'
  | 'cd-offset'
  | 'comment'

export interface ZipEocdFieldStep extends StepBase {
  type: 'zip:eocd-field'
  field: ZipEocdField
  raw: number[]
  value?: number | string
  meaning: string
}

export interface ZipCdEntryStep extends StepBase {
  type: 'zip:cd-entry'
  entryIndex: number
  name: string
  versionMadeBy: number
  versionNeeded: number
  flags: number
  method: number
  mtimeDos: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
  comment?: string
  isDirectory: boolean
}

export interface ZipEntryStartStep extends StepBase {
  type: 'zip:entry-start'
  entryIndex: number
  name: string
}

export type ZipLocalHeaderField =
  | 'signature'
  | 'version-needed'
  | 'flags'
  | 'method'
  | 'mtime'
  | 'crc'
  | 'compressed-size'
  | 'uncompressed-size'
  | 'name'
  | 'extra'

export interface ZipLocalHeaderFieldStep extends StepBase {
  type: 'zip:local-header-field'
  entryIndex: number
  field: ZipLocalHeaderField
  raw: number[]
  value?: number | string
  /** Value the central directory recorded for this field, when it differs. */
  centralValue?: number | string
  meaning: string
}

export interface ZipStoredEntryStep extends StepBase {
  type: 'zip:stored-entry'
  entryIndex: number
  byteOffset: number
  length: number
  outputStart: number
}

export interface ZipDataDescriptorStep extends StepBase {
  type: 'zip:data-descriptor'
  entryIndex: number
  hasSignature: boolean
  crc32: number
  compressedSize: number
  uncompressedSize: number
}

/**
 * ZIP method 14 (LZMA) data header — APPNOTE 5.8.8: the compressed data
 * starts with a 2-byte encoder version, a 2-byte property size (LE) and
 * then that many property bytes (props byte + dict size), before the
 * raw LZMA stream itself.
 */
export type ZipLzmaHeaderField = 'version' | 'prop-size' | 'properties' | 'dict-size'

export interface ZipLzmaHeaderFieldStep extends StepBase {
  type: 'zip:lzma-header-field'
  entryIndex: number
  field: ZipLzmaHeaderField
  raw: number[]
  value: number | string
  meaning: string
}

export interface ZipEntryVerifyStep extends StepBase {
  type: 'zip:entry-verify'
  entryIndex: number
  crcExpected: number
  crcActual: number
  crcOk: boolean
  sizeExpected: number
  sizeActual: number
  sizeOk: boolean
}

export interface ZipEntryEndStep extends StepBase {
  type: 'zip:entry-end'
  entryIndex: number
  name: string
  ok: boolean
}

// ---------------------------------------------------------------------------
// PNG steps (W3C PNG 3rd edition)
// ---------------------------------------------------------------------------

export interface PngSignatureStep extends StepBase {
  type: 'png:signature'
}

export interface PngChunkStep extends StepBase {
  type: 'png:chunk'
  chunkType: string
  length: number
  crcOk: boolean
  critical: boolean
}

export interface PngIhdrFieldStep extends StepBase {
  type: 'png:ihdr-field'
  field: string
  raw: number[]
  meaning: string
}

export interface PngScanlineStep extends StepBase {
  type: 'png:scanline'
  pass: number
  rowIndex: number
  filterType: number
  /** Range in the filtered byte stream (the DEFLATE output). */
  filteredStart: number
  filteredEnd: number
  /** APNG animation frame (absent for a static PNG/default image). */
  frameIndex?: number
}

export interface PngActlStep extends StepBase {
  type: 'png:actl'
  numFrames: number
  /** 0 = loop forever. */
  numPlays: number
}

export interface PngFctlStep extends StepBase {
  type: 'png:fctl'
  frameIndex: number
  sequence: number
  width: number
  height: number
  x: number
  y: number
  delayNum: number
  delayDen: number
  /** 0 = none, 1 = background, 2 = previous. */
  disposeOp: number
  /** 0 = source, 1 = over. */
  blendOp: number
}

export interface PngFdatStep extends StepBase {
  type: 'png:fdat'
  frameIndex: number
  sequence: number
  /** Frame-data bytes (the fdAT length minus its sequence number). */
  length: number
}

export interface PngFrameStartStep extends StepBase {
  type: 'png:frame-start'
  frameIndex: number
  width: number
  height: number
  x: number
  y: number
  delayNum: number
  delayDen: number
  disposeOp: number
  blendOp: number
}

// ---------------------------------------------------------------------------
// Zstandard steps (RFC 8878)
// ---------------------------------------------------------------------------

export interface ZstdSkippableFrameStep extends StepBase {
  type: 'zstd:skippable-frame'
  frameSize: number
  magicVariant: number
}

export interface ZstdFrameStartStep extends StepBase {
  type: 'zstd:frame-start'
  frameIndex: number
  byteOffset: number
}

export type ZstdFrameHeaderField =
  | 'magic'
  | 'descriptor'
  | 'window'
  | 'dictionary-id'
  | 'content-size'

export interface ZstdFrameHeaderFieldStep extends StepBase {
  type: 'zstd:frame-header-field'
  frameIndex: number
  field: ZstdFrameHeaderField
  raw: number[]
  value?: number | string
  meaning: string
}

export interface ZstdBlockHeaderStep extends StepBase {
  type: 'zstd:block-header'
  frameIndex: number
  blockIndex: number
  last: boolean
  blockType: number
  size: number
}

export interface ZstdRawBlockStep extends StepBase {
  type: 'zstd:raw-block'
  frameIndex: number
  blockIndex: number
  byteOffset: number
  length: number
  outputStart: number
}

export interface ZstdRleBlockStep extends StepBase {
  type: 'zstd:rle-block'
  frameIndex: number
  blockIndex: number
  byte: number
  count: number
  outputStart: number
}

export interface ZstdLiteralsSectionStep extends StepBase {
  type: 'zstd:literals-section'
  frameIndex: number
  blockIndex: number
  literalsType: number
  regeneratedSize: number
  compressedSize?: number
  streamCount: number
  /** Compressed size of each stream (4-stream layouts). */
  streamSizes?: number[]
  /** The decoded literals buffer (used for sequence execution and replay). */
  literals?: Uint8Array
}

/** One Huffman-decoded literal symbol (zstd literals are decoded per-symbol). */
export interface ZstdLiteralStep extends StepBase {
  type: 'zstd:literal'
  frameIndex: number
  blockIndex: number
  symbol: number
  /** The Huffman code's value + length (MSB first) — numbers, not a
   *  string; the display binary derives on demand. */
  code: number
  codeLen: number
  streamIndex: number
  /** Position within the literals buffer. */
  position: number
}

/** One normalized-count read while walking an FSE table description. */
export interface ZstdFseCountStep extends StepBase {
  type: 'zstd:fse-count'
  frameIndex: number
  blockIndex: number
  which: ZstdFseCountWhich
  /** 'accuracy' = the accuracy-log read, 'count' = one symbol's probability, 'zero-run' = a run of zero probabilities. */
  kind: 'accuracy' | 'count' | 'zero-run'
  symbol?: number
  count?: number
  /** For zero-runs: how many additional zero-probability symbols the run covers. */
  runLength?: number
}

/** One weight decoded from the (possibly FSE-compressed) Huffman tree description. */
export interface ZstdHuffmanWeightStep extends StepBase {
  type: 'zstd:huffman-weight'
  frameIndex: number
  blockIndex: number
  /** Which of the two interleaved FSE states produced this weight. */
  stateIndex: 1 | 2
  /** The FSE state value before the update. */
  state: number
  /** The weight value (the decoded symbol). */
  symbol: number
  /** Index in the weights array = the literal symbol this weight belongs to. */
  weightIndex: number
  nbBits: number
  extraBits: number
  nextState: number
}

/** The three initial FSE states read from the end of the sequence bitstream. */
export interface ZstdFseInitStep extends StepBase {
  type: 'zstd:fse-init'
  frameIndex: number
  blockIndex: number
  stateLL: number
  stateOF: number
  stateML: number
}

export interface ZstdHuffmanTableStep extends StepBase {
  type: 'zstd:huffman-table'
  frameIndex: number
  blockIndex: number
  /** How the weights were encoded: 'raw', 'fse', or 'reused' (treeless). */
  weightsEncoding: 'raw' | 'fse' | 'reused'
  table: ZstdHuffmanTableInfo
  /** The FSE table used to compress the weights (FSE-encoded weights only). */
  weightsTable?: FseTableInfo
}

/**
 * The Huffman tree description's header byte (RFC 8878 §4.2.1.1): below 128
 * it is the byte size of the [FSE table description + reverse bitstream]
 * region that follows; 128 or more switches to raw 4-bit weights and
 * encodes their count (value − 127).
 */
export interface ZstdHuffmanHeaderStep extends StepBase {
  type: 'zstd:huffman-header'
  frameIndex: number
  blockIndex: number
  mode: 'fse' | 'raw'
  /** The raw header byte. */
  value: number
  /** FSE mode: the byte size of the region that follows. */
  regionSize?: number
  /** Raw mode: the number of 4-bit weights that follow. */
  weightCount?: number
  /** The built Huffman table (the model reads it from here). */
  table?: ZstdHuffmanTableInfo
  /** The FSE table used to compress the weights (FSE mode). */
  weightsTable?: FseTableInfo
}

/**
 * The two interleaved FSE states that decode the Huffman weights,
 * initialized from the END of the weights bitstream (reverse reading).
 * State1 produces weights #0, #2, #4…; state2 produces #1, #3, #5…
 */
export interface ZstdWeightsInitStep extends StepBase {
  type: 'zstd:weights-init'
  frameIndex: number
  blockIndex: number
  state1: number
  state2: number
  /** The first weight each state will produce (its current symbol). */
  symbol1: number
  symbol2: number
}

/** One 4-bit raw weight (the header byte ≥ 128 mode), high nibble first. */
export interface ZstdHuffmanWeightRawStep extends StepBase {
  type: 'zstd:huffman-weight-raw'
  frameIndex: number
  blockIndex: number
  /** Index in the weights array = the literal symbol this weight belongs to. */
  weightIndex: number
  value: number
}

export type ZstdFseWhich = 'LL' | 'OF' | 'ML'

/** The fse-count steps also cover the Huffman-weights table ('HUF'). */
export type ZstdFseCountWhich = ZstdFseWhich | 'HUF'

export interface ZstdFseTableStep extends StepBase {
  type: 'zstd:fse-table'
  frameIndex: number
  blockIndex: number
  which: ZstdFseWhich
  /** Predefined / RLE / FSE / Repeat. */
  mode: number
  table?: FseTableInfo
  rleSymbol?: number
}

export interface ZstdSequenceStep extends StepBase {
  type: 'zstd:sequence'
  frameIndex: number
  blockIndex: number
  sequenceIndex: number
  llCode: number
  mlCode: number
  ofCode: number
  literalsLength: number
  matchLength: number
  /** The raw offset value (1-3 are repeat codes). */
  offsetValue: number
  /** The resolved back-reference distance. */
  offset: number
  /** Repeat-offset history AFTER this sequence. */
  repeatOffsets: [number, number, number]
  outputStart: number
  literalStart: number
  /** FSE states that determined this sequence's codes. */
  stateLL: number
  stateOF: number
  stateML: number
  /** States after the updates (absent on the last sequence). */
  nextStateLL?: number
  nextStateOF?: number
  nextStateML?: number
  /** Raw extra-bit values read from the bitstream. */
  llExtra: number
  mlExtra: number
  ofExtra: number
  /**
   * Bit positions where the LL and ML state updates ended (the OF update
   * ends at the step's bitStart — it is the last read). The Bit Stream
   * view derives the field layout from these; storing three numbers per
   * sequence beats materialized field objects.
   */
  updateLLBitEnd?: number
  updateMLBitEnd?: number
}

export interface ZstdTrailingLiteralsStep extends StepBase {
  type: 'zstd:trailing-literals'
  frameIndex: number
  blockIndex: number
  length: number
  outputStart: number
  literalStart: number
}

export interface ZstdChecksumStep extends StepBase {
  type: 'zstd:checksum'
  frameIndex: number
  expected: number
  actual: number
  ok: boolean
}

export interface ZstdFrameEndStep extends StepBase {
  type: 'zstd:frame-end'
  frameIndex: number
  outputStart: number
  outputEnd: number
  byteEnd: number
}

// ---------------------------------------------------------------------------
// LZMA / LZMA2 / XZ steps
// ---------------------------------------------------------------------------

/** Which probability array an LZMA range-coder decision belongs to. */
export type LzmaProbVariable =
  | 'isMatch'
  | 'isRep'
  | 'isRepG0'
  | 'isRepG1'
  | 'isRepG2'
  | 'isRep0Long'
  | 'literal'
  | 'lenChoice'
  | 'lenChoice2'
  | 'lenLow'
  | 'lenMid'
  | 'lenHigh'
  | 'repLenChoice'
  | 'repLenChoice2'
  | 'repLenLow'
  | 'repLenMid'
  | 'repLenHigh'
  | 'posSlot'
  | 'specPos'
  | 'align'
  | 'direct'

/** .lzma (LZMA-alone) header: properties byte, dictionary size, output size. */
export interface LzmaHeaderFieldStep extends StepBase {
  type: 'lzma:header-field'
  field: 'properties' | 'dict-size' | 'uncompressed-size'
  raw: number[]
  value?: number | string
  meaning: string
}

/**
 * One range-coder binary decision. The atom of LZMA: `bound` splits the
 * range, `code` picks the side, and the probability cell adapts
 * `probBefore → probAfter`. Input is consumed only by renormalization.
 */
/**
 * One range-coder binary decision INSIDE a symbol step — not a step
 * itself. LZMA emits one step per symbol (literal/match/…) and the
 * bit decisions live inside it, walkable on the EC tab: a flat
 * bit-per-step log was ~20 steps per symbol and buried the timeline
 * (an 8 KB xz file produced 100k steps).
 */
export interface LzmaRcBitRecord {
  variable: LzmaProbVariable
  /** Flattened index into that probability array. */
  index: number
  probBefore: number
  probAfter: number
  bit: 0 | 1
  bound: number
  /** The RC state at the decision: the interval and the code. */
  rangeBefore: number
  codeBefore: number
  /** Input bytes consumed by renormalization during this decision. */
  renormBytes: number
  /** Human context, e.g. "state 7, posState 3" or "tree node 0b1011". */
  context: string
  /** The input bytes this decision's renormalization anchored to. */
  bitStart: number
  bitEnd: number
}

export interface LzmaLiteralStep extends StepBase {
  type: 'lzma:literal'
  byte: number
  outputStart: number
  /** Literal context: (lp bits of position << lc) + top lc bits of prev byte. */
  litState: number
  /** Decoded in match-byte mode (a literal right after a match). */
  matchByteMode: boolean
  /** The byte the match-byte mode coded against, if any. */
  matchByte?: number
  /** The range-coder decisions this symbol consumed. */
  rcBits: LzmaRcBitRecord[]
}

export interface LzmaMatchStep extends StepBase {
  type: 'lzma:match'
  length: number
  /** 0-based distance as stored in the stream (rep0); back = distance + 1. */
  distance: number
  /** Which rep slot the distance came from (0-3), or -1 for a fresh match. */
  repIndex: number
  /** Short rep: the implicit one-byte rep0 copy. */
  short: boolean
  /** Rep distances after this step (0-based). */
  repsAfter: [number, number, number, number]
  stateBefore: number
  stateAfter: number
  outputStart: number
  /** The range-coder decisions this symbol consumed. */
  rcBits: LzmaRcBitRecord[]
}

/** End-of-stream marker (only in .lzma streams with unknown size). */
export interface LzmaEosStep extends StepBase {
  type: 'lzma:eos'
  /** The range-coder decisions the marker consumed. */
  rcBits: LzmaRcBitRecord[]
}

/** LZMA2 chunk header: control byte + sizes (+ optional properties byte). */
export interface Lzma2ChunkHeaderStep extends StepBase {
  type: 'lzma2:chunk-header'
  chunkIndex: number
  control: number
  kind: 'uncompressed' | 'lzma'
  /** 0 nothing, 1 state, 2 state+props, 3 state+props+dictionary. */
  resetLevel: number
  uncompressedSize: number
  compressedSize: number
}

/** An LZMA2 properties byte (lc/lp/pb), in a chunk or xz filter props. */
export interface Lzma2PropsStep extends StepBase {
  type: 'lzma2:props'
  lc: number
  lp: number
  pb: number
}

/** LZMA2 uncompressed chunk: raw bytes copied to the output. */
export interface Lzma2UncompressedStep extends StepBase {
  type: 'lzma2:uncompressed-chunk'
  chunkIndex: number
  byteOffset: number
  length: number
  outputStart: number
}

/** LZMA2 end (control byte 0x00). */
export interface Lzma2EndStep extends StepBase {
  type: 'lzma2:end'
}

/** One field of the xz container (stream/block header, index, footer). */
export interface XzFieldStep extends StepBase {
  type: 'xz:field'
  streamIndex: number
  /** Owning block, or -1 for stream-level fields. */
  blockIndex: number
  field: string
  raw: number[]
  value?: number | string
  meaning: string
}

export interface XzBlockStartStep extends StepBase {
  type: 'xz:block-start'
  streamIndex: number
  blockIndex: number
  byteOffset: number
  headerSize: number
}

export interface XzCheckStep extends StepBase {
  type: 'xz:check'
  streamIndex: number
  blockIndex: number
  checkType: 'none' | 'crc32' | 'crc64' | 'sha256'
  /** Hex string for SHA-256, number for CRCs. */
  expected: number | string
  actual: number | string
  ok: boolean
}

export interface XzBlockEndStep extends StepBase {
  type: 'xz:block-end'
  streamIndex: number
  blockIndex: number
  unpaddedSize: number
  outputStart: number
  outputEnd: number
}

/** A conversion filter applied to a block's LZMA2 output (xz spec 5.3). */
export interface XzFilterStep extends StepBase {
  type: 'xz:filter'
  /** xz streams/blocks; absent when reused from the 7z decoder. */
  streamIndex?: number
  blockIndex?: number
  /** 7z folders (when reused from the 7z decoder). */
  folderIndex?: number
  /** The filter ID (0x03 delta, 0x04 x86, ...). */
  filterId: number
  filterName: string
  /** Raw property bytes (delta: the distance−1 byte; BCJ: empty). */
  props: number[]
  /** Position in the chain of conversion filters (0 = applied first). */
  chainPosition: number
  /** Bytes transformed. */
  transformed: number
  /** BCJ: the number of branch conversions; delta: the chunk count. */
  conversions: number
}

/** One BCJ branch conversion: a relative call/jump target made absolute. */
export interface XzFilterBranchStep extends StepBase {
  type: 'xz:filter-branch'
  /** xz streams/blocks; absent when reused from the 7z decoder. */
  streamIndex?: number
  blockIndex?: number
  /** 7z folders (when reused from the 7z decoder). */
  folderIndex?: number
  filterId: number
  filterName: string
  /** The instruction's offset within the block's output. */
  offset: number
  /** The instruction word before the conversion (endianness per arch). */
  before: number
  /** After: the absolute target. */
  after: number
  /** Where in the decoded output the 4 bytes land. */
  outputStart: number
  /** The bytes written (for the step-log replay). */
  bytes: number[]
}

/** One ~4 KiB chunk of delta-filtered output. */
export interface XzFilterDeltaStep extends StepBase {
  type: 'xz:filter-delta'
  /** xz streams/blocks; absent when reused from the 7z decoder. */
  streamIndex?: number
  blockIndex?: number
  /** 7z folders (when reused from the 7z decoder). */
  folderIndex?: number
  /** The delta distance (1-256). */
  dist: number
  chunkIndex: number
  outputStart: number
  /** The transformed chunk (for the step-log replay). */
  bytes: Uint8Array
}

export interface XzStreamStartStep extends StepBase {
  type: 'xz:stream-start'
  streamIndex: number
  byteOffset: number
}

export interface XzStreamEndStep extends StepBase {
  type: 'xz:stream-end'
  streamIndex: number
  byteEnd: number
  outputEnd: number
}

// ---------------------------------------------------------------------------
// FLAC steps (RFC 9639)
// ---------------------------------------------------------------------------

export interface FlacSignatureStep extends StepBase {
  type: 'flac:signature'
}

export interface FlacMetadataBlockStep extends StepBase {
  type: 'flac:metadata-block'
  blockType: number
  blockName: string
  length: number
  isLast: boolean
}

export interface FlacStreaminfoFieldStep extends StepBase {
  type: 'flac:streaminfo-field'
  field: string
  raw: number[]
  value?: number | string
  meaning: string
}

export interface FlacSeekpointStep extends StepBase {
  type: 'flac:seekpoint'
  /** null = placeholder point. */
  sampleNumber: number | null
  byteOffset: number
  frameSamples: number
}

export interface FlacVorbisCommentStep extends StepBase {
  type: 'flac:vorbis-comment'
  kind: 'vendor' | 'field'
  name: string
  value: string
}

/** Introduces a decoded segment (a run of frames) in the step log. */
export interface FlacSegmentStep extends StepBase {
  type: 'flac:segment'
  segmentIndex: number
  frameStart: number
  frameCount: number
}

export interface FlacFrameFieldStep extends StepBase {
  type: 'flac:frame-field'
  frameIndex: number
  field: string
  raw: number[]
  value?: number | string
  meaning: string
}

export interface FlacSubframeHeaderStep extends StepBase {
  type: 'flac:subframe-header'
  frameIndex: number
  channel: number
  subframeType: 'constant' | 'verbatim' | 'fixed' | 'lpc'
  order: number
  wastedBits: number
}

export interface FlacLpcCoefficientStep extends StepBase {
  type: 'flac:lpc-coefficient'
  frameIndex: number
  channel: number
  index: number
  value: number
  precision: number
  shift: number
}

/**
 * One decoded audio sample — the atom of FLAC. For residual-coded samples
 * the step carries the full story: the Rice code (quotient + remainder +
 * parameter), the residual, the prediction, and the reconstructed sample.
 */
export interface FlacSampleStep extends StepBase {
  type: 'flac:sample'
  frameIndex: number
  channel: number
  /** Index within the frame's block. */
  index: number
  kind: 'warmup' | 'verbatim' | 'residual' | 'constant'
  /** The value the subframe produced (channel space — mid/side for side channels). */
  value: number
  /** The final value written to the interleaved output (L/R space). */
  outputValue: number
  /** Interleaved output byte position (MD5 layout: signed little-endian). */
  outputStart: number
  outputEnd: number
  /** Residual-coding detail. */
  riceParameter?: number
  quotient?: number
  remainder?: number
  folded?: number
  residual?: number
  predicted?: number
  /** The other stereo partner, for side-channel modes. */
  partnerValue?: number
}

/** A constant subframe: one step covers its whole run of equal samples. */
export interface FlacConstantStep extends StepBase {
  type: 'flac:constant'
  frameIndex: number
  channel: number
  value: number
  count: number
  outputStart: number
  outputEnd: number
  /** Bytes between consecutive samples of this channel in the interleaved PCM. */
  stride: number
  /** Bytes per sample (for the output replay). */
  bytesPerSample: number
  /** The final value written to the output (differs for side channels). */
  outputValue?: number
}

export interface FlacRicePartitionStep extends StepBase {
  type: 'flac:rice-partition'
  frameIndex: number
  channel: number
  partitionIndex: number
  partitionOrder: number
  /** null = escaped partition (raw residuals). */
  parameter: number | null
  escapedBits?: number
  sampleCount: number
}

export interface FlacCrcStep extends StepBase {
  type: 'flac:crc'
  frameIndex: number
  which: 'header-crc8' | 'frame-crc16'
  expected: number
  actual: number
  ok: boolean
}

export interface FlacFrameEndStep extends StepBase {
  type: 'flac:frame-end'
  frameIndex: number
  blockSize: number
  byteEnd: number
  channelMode: number
}

// ---------------------------------------------------------------------------
// bzip2 steps
// ---------------------------------------------------------------------------

export interface BzSignatureStep extends StepBase {
  type: 'bz:signature'
  /** blockSize100k level digit (1-9). */
  level: number
}

export interface BzFieldStep extends StepBase {
  type: 'bz:field'
  blockIndex: number
  field: string
  raw: number[]
  value?: number | string
  meaning: string
}

export interface BzSelectorStep extends StepBase {
  type: 'bz:selector'
  blockIndex: number
  selectorIndex: number
  /** The MTF position read (count of 1 bits). */
  mtfPosition: number
  /** The table index after undoing the selector MTF. */
  tableIndex: number
}

export interface BzCodeLengthStep extends StepBase {
  type: 'bz:code-length'
  blockIndex: number
  tableIndex: number
  symbolIndex: number
  lengthBefore: number
  lengthAfter: number
}

export interface BzTableStep extends StepBase {
  type: 'bz:table'
  blockIndex: number
  tableIndex: number
  /** Code length per symbol (sparse alphabet; unused = 0). */
  lengths: number[]
  /** Canonical codes per symbol, MSB first (display). */
  codes: string[]
  minLen: number
  maxLen: number
  symbolCount: number
}

export interface BzRunStep extends StepBase {
  type: 'bz:run'
  blockIndex: number
  /** The decoded run count (copies of the front byte). The RUNA/RUNB
   *  digits derive from it (bijective base 2) — see runDigits(). */
  runCount: number
  /** The byte emitted (the MTF front). */
  byte: number
  /** Position in the BWT string this run starts at. */
  bwtStart: number
  bwtEnd: number
}

export interface BzMtfStep extends StepBase {
  type: 'bz:mtf'
  blockIndex: number
  /** The MTF position addressed (symbol − 1). */
  position: number
  /** The byte moved to the front and emitted. */
  byte: number
  bwtStart: number
  bwtEnd: number
}

export interface BzEobStep extends StepBase {
  type: 'bz:eob'
  blockIndex: number
  /** Count of MTF-value reads before EOB (for the group schedule). */
  symbolReads: number
}

export interface BzBwtRowStep extends StepBase {
  type: 'bz:bwt-row'
  blockIndex: number
  rowIndex: number
  byte: number
  /** The BWT row the byte was read from. */
  fromRow: number
  /** Position in the intermediate (RLE1-encoded) stream this byte lands at. */
  rleStart: number
}

export interface BzBwtInverseStep extends StepBase {
  type: 'bz:bwt-inverse'
  blockIndex: number
  rowCount: number
}

export interface BzRleRunStep extends StepBase {
  type: 'bz:rle-run'
  blockIndex: number
  byte: number
  /** The count byte that followed the 4 identical bytes (0-255 extra copies). */
  extra: number
  /** Total copies emitted: 4 + extra. */
  runCount: number
  /** Where the run header starts in the intermediate stream. */
  rleStart: number
  outputStart: number
  outputEnd: number
}

export interface BzRleCopyStep extends StepBase {
  type: 'bz:rle-copy'
  blockIndex: number
  /** Literal bytes that pass through untouched (chunked between runs). */
  bytes: Uint8Array
  rleStart: number
  outputStart: number
  outputEnd: number
}

export interface BzBlockEndStep extends StepBase {
  type: 'bz:block-end'
  blockIndex: number
  crcExpected: number
  crcActual: number
  crcOk: boolean
  outputStart: number
  outputEnd: number
}

export interface BzFooterStep extends StepBase {
  type: 'bz:footer'
  streamIndex: number
  crcExpected: number
  crcActual: number
  crcOk: boolean
}

// ---------------------------------------------------------------------------
// GIF steps
// ---------------------------------------------------------------------------

export interface GifSignatureStep extends StepBase {
  type: 'gif:signature'
  /** '87a' or '89a'. */
  version: string
}

export interface GifScreenFieldStep extends StepBase {
  type: 'gif:screen-field'
  field: string
  raw: number[]
  value: number | string
  meaning: string
}

export interface GifColorTableStep extends StepBase {
  type: 'gif:color-table'
  which: 'global' | 'local'
  /** -1 for the global table, else the frame it belongs to. */
  frameIndex: number
  colorCount: number
}

export interface GifExtensionStep extends StepBase {
  type: 'gif:extension'
  name: string
  label: number
  /** Comment text, when present. */
  text: string | null
}

export interface GifGceFieldStep extends StepBase {
  type: 'gif:gce-field'
  frameIndex: number
  field: string
  value: number | null
  meaning: string
}

export interface GifImageFieldStep extends StepBase {
  type: 'gif:image-field'
  frameIndex: number
  field: string
  value: number | string
  meaning: string
}

export interface GifSubBlocksStep extends StepBase {
  type: 'gif:sub-blocks'
  frameIndex: number
  count: number
  byteCount: number
}

export interface GifTrailerStep extends StepBase {
  type: 'gif:trailer'
}

export interface GifFrameStartStep extends StepBase {
  type: 'gif:frame-start'
  frameIndex: number
  width: number
  height: number
  interlaced: boolean
  minCodeSize: number
}

export interface GifCodeSizeStep extends StepBase {
  type: 'gif:code-size'
  frameIndex: number
  width: number
  reason: 'grow' | 'reset'
}

export interface GifClearStep extends StepBase {
  type: 'gif:clear'
  frameIndex: number
  /** Dictionary size after the reset (first free code). */
  nextCode: number
}

export interface GifCodeStep extends StepBase {
  type: 'gif:code'
  frameIndex: number
  code: number
  /** Width in bits this code was read with. */
  width: number
  /** Palette indices this code expands to (decode order). */
  pixels: Uint8Array
  /** Position in the frame's decode-order stream. */
  decodeStart: number
  /** The dictionary entry this code's processing added. */
  entry: { code: number; prefix: number; suffix: number } | null
}

export interface GifEodStep extends StepBase {
  type: 'gif:eod'
  frameIndex: number
  codeCount: number
  pixelCount: number
}

// ---------------------------------------------------------------------------
// 7z steps
// ---------------------------------------------------------------------------

export interface SevenzSignatureStep extends StepBase {
  type: '7z:signature'
  versionMajor: number
  versionMinor: number
}

export interface SevenzHeaderFieldStep extends StepBase {
  type: '7z:header-field'
  /** Where the field lives: the start header, the encoded streams info, or the decoded header. */
  scope: 'start' | 'encoded' | 'decoded'
  field: string
  value: number | string
  meaning: string
}

export interface SevenzCoderStep extends StepBase {
  type: '7z:coder'
  scope: 'encoded' | 'decoded'
  folderIndex: number
  methodId: number[]
  numInStreams: number
  numOutStreams: number
  properties: Uint8Array | null
}

export interface SevenzFolderStartStep extends StepBase {
  type: '7z:folder-start'
  folderIndex: number
  unpackSize: number
  packStreamStart: number
  packStreamLength: number
}

export interface SevenzCoderPropsStep extends StepBase {
  type: '7z:coder-props'
  folderIndex: number
  method: string
  lc: number
  lp: number
  pb: number
  dictSize: number
}

export interface SevenzCopyChunkStep extends StepBase {
  type: '7z:copy-chunk'
  folderIndex: number
  bytes: Uint8Array
  outputStart: number
}

export interface SevenzFolderEndStep extends StepBase {
  type: '7z:folder-end'
  folderIndex: number
  unpackSize: number
  crcExpected: number | null
  crcActual: number
  crcOk: boolean
  outputStart: number
  outputEnd: number
}

export interface SevenzFileStep extends StepBase {
  type: '7z:file'
  folderIndex: number
  fileIndex: number
  name: string
  outputStart: number
  outputEnd: number
  crcExpected: number | null
  crcActual: number
  crcOk: boolean
}

// ---------------------------------------------------------------------------
// JPEG steps
// ---------------------------------------------------------------------------

export interface JpegSignatureStep extends StepBase {
  type: 'jpeg:signature'
}

export interface JpegSegmentStep extends StepBase {
  type: 'jpeg:segment'
  /** APP0-15, COM, DRI or a raw hex id. */
  marker: string
  summary: string
}

export interface JpegQuantTableStep extends StepBase {
  type: 'jpeg:quant-table'
  tableId: number
  precision8: boolean
  /** Natural (row-major) order, 64 values. */
  values: Uint16Array
}

export interface JpegHuffmanTableStep extends StepBase {
  type: 'jpeg:huffman-table'
  /** 0 = DC, 1 = AC. */
  tc: number
  th: number
  counts: number[]
  symbols: number[]
}

export interface JpegFrameStep extends StepBase {
  type: 'jpeg:frame'
  width: number
  height: number
  precision: number
  components: { id: number; h: number; v: number; tq: number }[]
}

export interface JpegScanStep extends StepBase {
  type: 'jpeg:scan'
  scanIndex: number
  componentCount: number
  restartInterval: number
  mcuCount: number
  interleaved: boolean
  /** Spectral selection band (progressive; 0/63 for sequential). */
  ss: number
  se: number
  /** Successive approximation high / low (progressive; 0 for sequential). */
  ah: number
  al: number
  scanKind: 'baseline' | 'dc-first' | 'dc-refine' | 'ac-first' | 'ac-refine'
}

export interface JpegEoiStep extends StepBase {
  type: 'jpeg:eoi'
}

export interface JpegDcStep extends StepBase {
  type: 'jpeg:dc'
  scanIndex: number
  componentIndex: number
  block: number
  magnitudeCategory: number
  bits: number
  diff: number
  value: number
  /** Successive-approximation shift (progressive DC first scans). */
  al: number
  /** Byte offset in the serialized coefficient planes (Int16 LE). */
  coefficientAt: number
  /**
   * End of the category Huffman code — the boundary between the code
   * bits and the amplitude bits; the Bit Stream view derives its field
   * layout from this (cheap to store; materialized fields would OOM on
   * multi-million-step photos).
   */
  codeBitEnd?: number
}

export interface JpegAcStep extends StepBase {
  type: 'jpeg:ac'
  scanIndex: number
  componentIndex: number
  block: number
  run: number
  size: number
  bits: number
  value: number
  coefficientAt: number
  /** Natural (row-major) coefficient index this step wrote; -1 for ZRL. */
  natural: number
  /** Successive-approximation shift (progressive AC first scans). */
  al: number
  /** End of the run/size Huffman code (see jpeg:dc's codeBitEnd). */
  codeBitEnd?: number
}

/** DC successive-approximation refinement: one raw bit per block. */
export interface JpegRefineDcStep extends StepBase {
  type: 'jpeg:refine-dc'
  scanIndex: number
  componentIndex: number
  block: number
  /** The raw refinement bit. */
  bit: number
  /** The bit position being refined (Al). */
  al: number
  /** The new accumulated DC coefficient value. */
  value: number
  coefficientAt: number
}

/** AC refinement correction bit: adjusts an already-nonzero coefficient. */
export interface JpegRefineBitStep extends StepBase {
  type: 'jpeg:refine-bit'
  scanIndex: number
  componentIndex: number
  block: number
  /** Natural coefficient index being corrected. */
  natural: number
  /** The raw correction bit. */
  bit: number
  /** ±(1<<al) when the bit was 1 and not already applied, else 0. */
  delta: number
  /** The new accumulated coefficient value. */
  value: number
  coefficientAt: number
  /** Read during the EOB-run tail (vs. the main band walk). */
  inEobTail: boolean
}

/** Progressive EOBn: a run of blocks whose band is all zero. */
export interface JpegEobRunStep extends StepBase {
  type: 'jpeg:eob-run'
  scanIndex: number
  componentIndex: number
  block: number
  /** The EOBn exponent (symbol 0xE0+r). */
  r: number
  /** The r appended bits. */
  extraBits: number
  /** Total blocks in the run: (1 << r) + extraBits. */
  runLength: number
  /** End of the EOBn Huffman code (see jpeg:dc's codeBitEnd). */
  codeBitEnd?: number
}

export interface JpegEobStep extends StepBase {
  type: 'jpeg:eob'
  scanIndex: number
  componentIndex: number
  block: number
  coefficientCount: number
  /** End of the EOB Huffman code (see jpeg:dc's codeBitEnd). */
  codeBitEnd?: number
}

export interface JpegRestartStep extends StepBase {
  type: 'jpeg:restart'
  scanIndex: number
  number: number
  mcuIndex: number
}

/** An expected RST marker that was not found where it should be. */
export interface JpegRestartMissingStep extends StepBase {
  type: 'jpeg:restart-missing'
  scanIndex: number
  /** The RST number that was due. */
  number: number
  mcuIndex: number
}

export interface JpegQuantValueStep extends StepBase {
  type: 'jpeg:quant-value'
  tableId: number
  /** Position in the zigzag read order (0-63). */
  zigzagIndex: number
  /** Natural (row-major) position the value lands at. */
  naturalIndex: number
  value: number
}

export interface JpegHuffmanCountStep extends StepBase {
  type: 'jpeg:huffman-count'
  tc: number
  th: number
  /** Code length (1-16). */
  length: number
  count: number
}

export interface JpegHuffmanSymbolStep extends StepBase {
  type: 'jpeg:huffman-symbol'
  tc: number
  th: number
  symbolIndex: number
  /** Code length in bits. */
  length: number
  /** The canonical code, MSB-first. */
  code: number
  symbol: number
}

// ---------------------------------------------------------------------------
// LZ4 steps (frame format v1.6)
// ---------------------------------------------------------------------------

export interface Lz4MagicStep extends StepBase {
  type: 'lz4:magic'
  frameIndex: number
}

export interface Lz4DescriptorStep extends StepBase {
  type: 'lz4:descriptor'
  frameIndex: number
  field: 'flg' | 'bd' | 'content-size' | 'hc'
  raw: number[]
  value: number
  meaning: string
}

export interface Lz4BlockHeaderStep extends StepBase {
  type: 'lz4:block-header'
  frameIndex: number
  blockIndex: number
  /** Payload size in bytes (without the flag bit). */
  compressedSize: number
  /** True = stored (uncompressed) block. */
  stored: boolean
  /** The size-0 EndMark that closes the frame. */
  endMark: boolean
}

export interface Lz4RawBlockStep extends StepBase {
  type: 'lz4:raw-block'
  frameIndex: number
  blockIndex: number
  byteOffset: number
  length: number
  outputStart: number
}

/** The token byte (+ literal-length extension bytes) of one sequence. */
export interface Lz4TokenStep extends StepBase {
  type: 'lz4:token'
  frameIndex: number
  blockIndex: number
  sequenceIndex: number
  token: number
  literalLength: number
  /** The match-length nibble (extended later, after the offset). */
  matchNibble: number
}

export interface Lz4LiteralsStep extends StepBase {
  type: 'lz4:literals'
  frameIndex: number
  blockIndex: number
  sequenceIndex: number
  byteOffset: number
  length: number
  outputStart: number
}

export interface Lz4MatchStep extends StepBase {
  type: 'lz4:match'
  frameIndex: number
  blockIndex: number
  sequenceIndex: number
  offset: number
  length: number
  outputStart: number
}

export interface Lz4BlockChecksumStep extends StepBase {
  type: 'lz4:block-checksum'
  frameIndex: number
  blockIndex: number
  expected: number
  actual: number
  ok: boolean
}

export interface Lz4ContentChecksumStep extends StepBase {
  type: 'lz4:content-checksum'
  frameIndex: number
  expected: number
  actual: number
  ok: boolean
}

export interface Lz4SkippableStep extends StepBase {
  type: 'lz4:skippable'
  frameIndex: number
  size: number
}

// ---------------------------------------------------------------------------
// Vorbis (Ogg Vorbis I) container, setup and audio-packet steps
// ---------------------------------------------------------------------------

export interface VorbisIdentificationStep extends StepBase {
  type: 'vorbis:identification'
  field: 'magic' | 'version' | 'channels' | 'sample-rate' | 'bitrate-max' | 'bitrate-nominal' | 'bitrate-min' | 'blocksize-0' | 'blocksize-1' | 'framing'
  value: number | string
  raw: number[]
  meaning: string
}

export interface VorbisCommentStep extends StepBase {
  type: 'vorbis:comment'
  field: 'vendor' | 'comment'
  commentIndex?: number
  value: string
}

export interface VorbisSetupStep extends StepBase {
  type: 'vorbis:setup'
  codebooks: number
  timeDomains: number
  floors: number
  residues: number
  mappings: number
  modes: number
}

export interface VorbisCodebookStep extends StepBase {
  type: 'vorbis:codebook'
  codebookIndex: number
  dimensions: number
  entries: number
  ordered: boolean
  sparse: boolean
  usedEntries: number
  lookupType: number
  minLength: number
  maxLength: number
}

export interface VorbisTimeDomainTransformStep extends StepBase {
  type: 'vorbis:time-domain-transform'
  transformIndex: number
  transformType: number
}

export interface VorbisFloorConfigStep extends StepBase {
  type: 'vorbis:floor-config'
  floorIndex: number
  floorType: number
  details: string
}

export interface VorbisResidueConfigStep extends StepBase {
  type: 'vorbis:residue-config'
  residueIndex: number
  residueType: number
  begin: number
  end: number
  partitionSize: number
  classifications: number
  classbook: number
}

export interface VorbisMappingStep extends StepBase {
  type: 'vorbis:mapping'
  mappingIndex: number
  mappingType: number
  submaps: number
  couplingSteps: number
  details: string
}

export interface VorbisModeConfigStep extends StepBase {
  type: 'vorbis:mode-config'
  modeIndex: number
  blockFlag: boolean
  windowType: number
  transformType: number
  mapping: number
}

export interface VorbisPacketStep extends StepBase {
  type: 'vorbis:packet'
  packetIndex: number
  mode: number
  /** Width of the mode field (needed when a packet spans Ogg pages). */
  modeBits?: number
  /** Fragment-aware anchors for the mode/window fields. */
  modeBitStart?: number
  modeBitEnd?: number
  windowBitStart?: number
  windowBitEnd?: number
  blockSize: number
  longBlock: boolean
  previousWindowFlag?: boolean
  nextWindowFlag?: boolean
  mapping: number
}

export interface VorbisFloorReadStep extends StepBase {
  type: 'vorbis:floor-read'
  packetIndex: number
  channel: number
  floorNumber: number
  partition: number
  /** True for a floor class's masterbook read (y is the class value). */
  master?: boolean
  book: number
  entry: number
  code: number
  codeLen: number
  x: number
  y: number
}

export interface VorbisFloorStep extends StepBase {
  type: 'vorbis:floor'
  packetIndex: number
  channel: number
  floorNumber: number
  nonzero: boolean
  multiplier: number
  yValues: number[]
}

export interface VorbisResidueStep extends StepBase {
  type: 'vorbis:residue'
  packetIndex: number
  submap: number
  stage: 'class' | 'vector'
  partition?: number
  classification?: number
  pass?: number
  book?: number
  entry?: number
  code?: number
  codeLen?: number
  channel?: number
  offset?: number
  valueCount?: number
}

export interface VorbisCouplingStep extends StepBase {
  type: 'vorbis:coupling'
  packetIndex: number
  pairIndex: number
  magnitudeChannel: number
  angleChannel: number
  binStart: number
  binEnd: number
}

export interface VorbisSynthesisStep extends StepBase {
  type: 'vorbis:synthesis'
  packetIndex: number
  blockSize: number
  channels: number
  samplesPerChannel: number
  sampleRate: number
  outputStart: number
  /** Interleaved signed 16-bit PCM for the whole stream position. */
  pcm: Int16Array
  /** Per-channel final spectra (post floor/residue/coupling). */
  spectra: Float64Array[]
}

export interface VorbisSegmentStep extends StepBase {
  type: 'vorbis:segment'
  segmentIndex: number
  packetStart: number
  packetCount: number
}

// ---------------------------------------------------------------------------
// Ogg framing + Opus container steps (RFC 3533 + RFC 7845)
// ---------------------------------------------------------------------------

/** One Ogg page: the 27-byte header + segment table (framing only). */
export interface OggPageStep extends StepBase {
  type: 'ogg:page'
  pageIndex: number
  /** Header type flags: continued packet, beginning/end of stream. */
  continued: boolean
  bos: boolean
  eos: boolean
  /** Sample position the page's data ends at (-1 = none). */
  granulepos: number
  serial: number
  sequence: number
  crcOk: boolean
  segmentCount: number
  payloadSize: number
  /** File offset just past the segment table (payload start). */
  payloadOffset: number
}

/** One OpusHead field (RFC 7845 §5.1). */
export type OpusHeadField =
  | 'magic'
  | 'version'
  | 'channels'
  | 'pre-skip'
  | 'sample-rate'
  | 'gain'
  | 'mapping-family'
  | 'stream-count'
  | 'coupled-count'
  | 'channel-mapping'

export interface OpusHeadFieldStep extends StepBase {
  type: 'opus:head-field'
  field: OpusHeadField
  raw: number[]
  value?: number | string
  meaning: string
}

/** One OpusTags element: vendor string or a comment. */
export interface OpusTagsStep extends StepBase {
  type: 'opus:tags'
  field: 'magic' | 'vendor-length' | 'vendor' | 'comment-count' | 'comment'
  /** Index of the comment (field = 'comment' only). */
  commentIndex?: number
  value?: string
  byteLength?: number
}

/** One data packet, as assembled from the pages' lacing values. */
export interface OggPacketStep extends StepBase {
  type: 'ogg:packet'
  packetIndex: number
  size: number
  /** Pages this packet spans (1 entry = same-page packet). */
  pageSpan: [number, number]
  complete: boolean
}

/** The TOC byte starting an Opus packet (RFC 6716 §3.1). */
export interface OpusTocStep extends StepBase {
  type: 'opus:toc'
  packetIndex: number
  /** Configuration number (mode + bandwidth + frame duration). */
  config: number
  mode: 'silk' | 'hybrid' | 'celt'
  bandwidth: 'NB' | 'MB' | 'WB' | 'SWB' | 'FB'
  /** Frame duration in ms. */
  frameDurationMs: number
  stereo: boolean
  code: 0 | 1 | 2 | 3
}

/** A one- or two-byte frame length (VBR frame packing). */
export interface OpusFrameSizeStep extends StepBase {
  type: 'opus:frame-size'
  packetIndex: number
  frameIndex: number
  length: number
  /** True when the two-byte form was used (first byte 252-255). */
  twoByte: boolean
}

/** The Opus-padding length bytes + the padding itself (code 3, p=1). */
export interface OpusPaddingStep extends StepBase {
  type: 'opus:padding'
  packetIndex: number
  headerBytes: number
  paddingBytes: number
  zeroOk: boolean
}

/** One entropy-coder decision: a range-coded symbol or raw bits. */
/**
 * What a decoded EC value MEANS — supplied by the caller, which knows
 * the semantics the range coder cannot: the value's label, where it
 * flows, and for symbol alphabets the per-symbol table. Pure data
 * (the alphabets are module constants at the call sites, shared by
 * every step that references them).
 */
export interface EcMeaning {
  /** The decoded value in codec terms, e.g. "keeps its TF resolution". */
  label: string
  /** Where the value flows, e.g. "sets tf_change[13]". */
  destination?: string
  /** For symbol alphabets: the per-symbol meanings (shared constant). */
  alphabet?: string[]
}

/** What the caller tells the coder BEFORE decoding, so the step can
 *  carry the chosen value's meaning: the two outcome labels for a
 *  bit, the symbol table for an icdf, or a static value label. */
export interface EcMeaningSpec {
  destination?: string
  /** bit decisions: the labels for outcomes 0 and 1. */
  bits?: [string, string]
  /** symbol alphabets: per-symbol meanings, index-addressed. */
  alphabet?: string[]
  /** A static label for the decoded value (uint / raw bits / ranges). */
  valueLabel?: string
}

export interface CeltEcStep extends StepBase {
  type: 'celt:ec'
  packetIndex: number
  method: 'icdf' | 'bit' | 'uint' | 'raw-bits' | 'range' | 'laplace'
  value: number
  /** The caller's label for the context (what is being decoded). */
  context: string
  /** The range size after the update. */
  rng: number
  renormBytes?: number
  /** The symbol's probability interval within [0, ft) — the decision's
   *  weight, visualized by the EC tab. Absent for raw bits. */
  fl?: number
  fh?: number
  ft?: number
  /** Where the coder's window landed inside [0, ft) — the raw slot
   *  before it was mapped to the symbol. */
  slot?: number
  /** For bit decisions: −log2 of the probability of 1. */
  logp?: number
  /** What the decoded value means (the caller's semantics). */
  meaning?: EcMeaning
}

/** The range coder's initialization (b0 + the init renormalization). */
export interface CeltEcInitStep extends StepBase {
  type: 'celt:ec-init'
  packetIndex: number
  rng: number
  bytesConsumed: number
}

/** The SILK flavor of the entropy-coder steps — RFC 6716 uses ONE
 *  range coder for both halves of Opus, so the step shape is shared;
 *  only the type (and category) differ. */
export type SilkEcStep = Omit<CeltEcStep, 'type'> & { type: 'silk:ec' }
export type SilkEcInitStep = Omit<CeltEcInitStep, 'type'> & { type: 'silk:ec-init' }

/** The SILK payload's opening flags (dec_API.c): the per-frame VAD
 *  (voice activity) bits and the LBRR (low-bitrate redundancy for
 *  packet-loss recovery) flags — per internal channel. */
export interface SilkFlagsStep extends StepBase {
  type: 'silk:flags'
  packetIndex: number
  /** VAD per SILK frame, per internal channel ([ch][frame]). */
  vads: number[][]
  /** LBRR presence per SILK frame, per channel ([ch][frame]). */
  lbrrFlags: number[][]
  /** The SILK frames inside this payload (from the TOC duration). */
  nFramesPerPacket: number
}

/** One frame's decoded subframe gains, Q16 (silk_gains_dequant). */
export interface SilkGainStep extends StepBase {
  type: 'silk:gain'
  packetIndex: number
  /** The internal channel (0 = mid, 1 = side). */
  channel: number
  gains: number[]
  /** The gains in dB (display convenience). */
  gainsDb: number[]
}

/** One subframe's gain, landing the moment its index read lands —
 *  the per-subframe steps accumulate into the frame's gain vector
 *  (length = the subframes decoded so far). */
export interface SilkGainStep extends StepBase {
  type: 'silk:gain'
  packetIndex: number
  /** The internal channel (0 = mid, 1 = side). */
  channel: number
  /** Which subframe's gain just landed. */
  subframe: number
  /** The gains decoded so far (partial — one entry per landed subframe). */
  gains: number[]
  /** The same in dB (display convenience). */
  gainsDb: number[]
}

/** The frame's signal type, landing at the frame's very first read. */
export interface SilkTypeStep extends StepBase {
  type: 'silk:type'
  packetIndex: number
  channel: number
  signalType: number
  quantOffsetType: number
}

/** The frame's per-subframe pitch lags, landing at the pitch-index
 *  reads (voiced frames only — the lags derive from the lag index +
 *  the contour, both read together). */
export interface SilkPitchStep extends StepBase {
  type: 'silk:pitch'
  packetIndex: number
  channel: number
  /** The per-subframe pitch lags, in samples at the internal rate. */
  lags: number[]
}

/** The LSF decode, one coefficient at a time: the stage-1 codebook
 *  vector lands first (a coarse envelope estimate with the unread
 *  residuals at their predicted values), each stage-2 residual then
 *  refines one coefficient, and the final step carries the exact
 *  stabilized vector + both LPC halves. */
export interface SilkLsfStep extends StepBase {
  type: 'silk:lsf'
  packetIndex: number
  channel: number
  /** 'stage1' — the codebook vector (the initial estimate);
   *  'residual' — one coefficient's residual landed;
   *  'final' — the exact stabilized vector + the LPC halves. */
  stage: 'stage1' | 'residual' | 'final'
  /** Which coefficient just landed (residual stage). */
  coefficient?: number
  /** stage1/residual: the estimated NLSF so far, Q15 — the landed
   *  coefficients exact, the unread ones at their predicted values
   *  (the zero-residual estimate). */
  nlsfSoFar?: number[]
  /** final: the interpolated (first-half) LSF set, Q15. */
  nlsf0?: number[]
  /** final: the exact LSF set, Q15. */
  nlsf?: number[]
  /** final: the prediction coefficients per frame half, Q12. */
  predCoef?: [number[], number[]]
  /** final: whether the first half interpolates with the previous frame. */
  interpolated?: boolean
  interpCoefQ2?: number
}

/** The stereo mid/side prediction of one frame. */
export interface SilkStereoStep extends StepBase {
  type: 'silk:stereo'
  packetIndex: number
  predQ13: [number, number]
  midOnly: boolean
}

/** A "the decode continues in a later stage" note. */
export interface SilkPendingStep extends StepBase {
  type: 'silk:pending'
  packetIndex: number
}

/** The excitation pulses, landing one 16-sample shell block at a
 *  time (magnitudes), with the sign pass completing the signed
 *  vector at the end. */
export interface SilkPulsesStep extends StepBase {
  type: 'silk:pulses'
  packetIndex: number
  channel: number
  /** 'block' — one 16-sample shell block's magnitudes landed (or an
   *  escaped block refined by its LSB pass); 'signed' — the sign
   *  pass completed the full signed vector. */
  stage: 'block' | 'signed'
  /** block: which 16-sample block. */
  blockIndex?: number
  /** block: the block's 16 pulse magnitudes; signed: the full signed
   *  vector (one amplitude per sample). */
  pulses: number[]
}

/** One frame's synthesis, one stage at a time (decode_core): the
 *  excitation shaped, the pitch prediction added, the LPC filter run. */
export interface SilkSynthesisStep extends StepBase {
  type: 'silk:synthesis'
  packetIndex: number
  channel: number
  /** 'excitation' — pulses + deadzone + RNG signs (the LPC input);
   *  'ltp' — the long-term pitch prediction added (voiced frames);
   *  'xq' — the LPC formant filter applied: the frame output. */
  stage: 'excitation' | 'ltp' | 'xq'
  /** The frame this belongs to (within the packet). */
  frameIndex: number
  /** The signal at this stage. excitation/ltp are in the Q14 domain
   *  (pre-gain); xq is int16 at the internal rate. */
  values: number[]
  /** ltp only: the pitch predictor's taps per subframe — the lag (in
   *  samples at the internal rate) and the 5 Q14 coefficients b[0..4]
   *  that weight the lag-delayed history. Absent for unvoiced frames
   *  (no pitch predictor runs). */
  ltpTaps?: Array<{ lag: number; b: number[] }>
}

/** The audio path after the synthesis (dec_API.c): the stereo MS→LR
 *  conversion and the polyphase resample to 48 kHz. */
export interface SilkAudioStep extends StepBase {
  type: 'silk:audio'
  packetIndex: number
  /** 'ms-lr' — the mid/side → left/right conversion (stereo only);
   *  'resample' — the internal-rate signal resampled to 48 kHz. */
  stage: 'ms-lr' | 'resample'
  /** The frame this chunk belongs to (within the packet). */
  frameIndex: number
  /** ms-lr: the L/R pair, interleaved; resample: the 48 kHz chunk,
   * interleaved. */
  values: number[]
  /** resample: this chunk's offset within the packet's output, in
   *  interchannel sample positions. */
  sampleStart: number
  /** The internal rate the frame was synthesized at (kHz). */
  fsKHz: number
  /** The chunk's channel count (values are interleaved). */
  channels: number
}

/** One band's energy decoded: a Laplace coarse delta or a fine refinement. */
export interface CeltEnergyStep extends StepBase {
  type: 'celt:energy'
  packetIndex: number
  band: number
  channel: number
  /** 'coarse' — the Laplace delta landed (6 dB steps); 'fine' — the
   *  refinement bits nudged the value inside the 6 dB step. */
  stage: 'coarse' | 'fine'
  /** The delta applied (coarse: integer log2-unit steps; fine: the offset). */
  delta: number
  /** The prediction base the delta was applied to (coarse only). */
  prediction?: number
  /** The resulting absolute band energy, log2 units. */
  energy: number
}

/** The frame's bit allocation landing: flags + bits per band. */
export interface CeltAllocationStep extends StepBase {
  type: 'celt:allocation'
  packetIndex: number
  isTransient: boolean
  intra: boolean
  spread: number
  /** The tf resolution change per band. */
  tfRes: number[]
  /** PVQ bits per band (Q3 units). */
  bits: number[]
  /** Fine-energy bits per band. */
  ebits: number[]
}

/** One band's dynalloc boost: the extra PVQ bits the opening granted,
 *  decoded band by band BEFORE the allocation lands in one shot. */
export interface CeltBoostStep extends StepBase {
  type: 'celt:boost'
  packetIndex: number
  /** The band the boost applies to. */
  band: number
  /** The boost, Q3 bits (8 = one bit). */
  boost: number
}

/** One band's PVQ shape decode: the unit-norm spectrum slice lands. */
export interface CeltBandStep extends StepBase {
  type: 'celt:band'
  packetIndex: number
  band: number
  /** The band's width in MDCT bins. */
  width: number
  /** Bits spent on this band (Q3 units). */
  bits: number
  /** The decoded unit-norm shape per channel, this band's slice. */
  norms: number[][]
  /** The collapse mask (which time blocks are non-zero). */
  collapseMask: number
}

/** One PVQ codeword decode: the pulse vector, before the rotation. */
export interface CeltPvqStep extends StepBase {
  type: 'celt:pvq'
  packetIndex: number
  /** Leaf dimensions (n) and pulse count (k). */
  n: number
  k: number
  /** The codeword alphabet size and decoded index. */
  ft: number
  index: number
  /** The signed pulse vector (the unit-norm shape up to scaling). */
  iy: number[]
  /** The pulse energy the normalisation divides out. */
  yy: number
  /** The spread mode's rotation, if any was applied. */
  spread: number
  /** The band this leaf belongs to. */
  band: number
  /** The channel within the split (0 = mid/left, 1 = side/right). */
  channel: number
  /** The leaf's offset within the band's spectrum slice. */
  offset: number
  /** The split path that led here, e.g. "R·L" (right half, then left). */
  path: string
  /** The leaf's decoded samples — the band-slice values this codeword
   *  lands (unit-norm shape × gain, post rotation). In stereo bands
   *  these are mid/side until the band's merge; in transient frames
   *  they sit in the tf-rearranged domain until the band step. */
  samples: number[]
}

/** One synthesis stage: the spectrum and the time samples it produces. */
export interface CeltSynthesisStep extends StepBase {
  type: 'celt:synthesis'
  packetIndex: number
  stage: 'denormalise' | 'imdct' | 'pcm'
  channel: number
  /** Denormalise: the band-amplitude spectrum; IMDCT: the block's time
   *  samples; PCM: the de-emphasised output. */
  values: number[]
}

// ---------------------------------------------------------------------------
// Brotli steps (RFC 7932)
// ---------------------------------------------------------------------------

/** Block-switch category: 0 = literal, 1 = insert-copy, 2 = distance. */
export type BrBlockCategory = 0 | 1 | 2

export interface BrWbitsStep extends StepBase {
  type: 'br:wbits'
  windowBits: number
}

export interface BrMetablockStep extends StepBase {
  type: 'br:metablock'
  blockIndex: number
  isLast: boolean
  isEmpty: boolean
  isUncompressed: boolean
  isMetadata: boolean
  /** MLEN — the meta-block's uncompressed length in bytes. */
  dataLength: number
}

export interface BrUncompressedStep extends StepBase {
  type: 'br:uncompressed'
  blockIndex: number
  outputStart: number
  outputEnd: number
}

export interface BrBlockTypesStep extends StepBase {
  type: 'br:block-types'
  blockIndex: number
  blockCategory: BrBlockCategory
  /** NBLTYPES — the number of block types in this category. */
  count: number
}

export interface BrContextMapStep extends StepBase {
  type: 'br:context-map'
  blockIndex: number
  /** 0 = literal context map, 1 = distance context map. */
  mapKind: 0 | 1
  size: number
  numTrees: number
  map: Uint8Array
  imtf: boolean
}

export interface BrTreeStep extends StepBase {
  type: 'br:tree'
  blockIndex: number
  /** Which tree group this tree belongs to. */
  group: string
  treeIndex: number
  kind: 'simple' | 'complex'
  /** For simple codes: the symbols read (in read order). */
  simpleSymbols?: number[]
  /** For 4-symbol simple codes: the tree-select bit. */
  treeSelect?: 0 | 1
  /** For complex codes: the HSKIP value. */
  hskip?: number
  /** For complex codes: per-symbol code lengths. */
  lengths?: Uint8Array
  /** For complex codes: the code-length meta-code's 18 lengths. */
  metaLengths?: Uint8Array
  /** For complex codes: symbols in code-assignment (appearance) order. */
  order?: number[]
}

/** One length of the code-length meta-code, read via the static prefix code. */
export interface BrMetaLengthStep extends StepBase {
  type: 'br:meta-length'
  blockIndex: number
  group: string
  treeIndex: number
  /** Position in the permuted CODE_LENGTH_CODE_ORDER (0-17). */
  orderIndex: number
  /** The code-length-alphabet symbol whose length is being defined. */
  symbol: number
  /** The assigned code length (0-5). */
  value: number
}

/** One symbol code length decoded through the meta-code. */
export interface BrCodeLengthStep extends StepBase {
  type: 'br:code-length'
  blockIndex: number
  group: string
  treeIndex: number
  /** The alphabet symbol getting a length. */
  symbolIndex: number
  /** The assigned code length (0-15). */
  length: number
}

/** A 16/17 repeat operator: repeat previous length or zeros. */
export interface BrCodeLengthRepeatStep extends StepBase {
  type: 'br:code-length-repeat'
  blockIndex: number
  group: string
  treeIndex: number
  /** 16 = repeat previous length, 17 = repeat zeros. */
  code: 16 | 17
  /** The extra bits read after the operator symbol. */
  extraBits: number
  /** The raw repeat delta from those bits. */
  repeatDelta: number
  /** The total repeat count after exponential growth. */
  repeat: number
  /** How many NEW symbols this read covers. */
  delta: number
  /** Symbol range covered [firstSymbol, lastSymbol). */
  firstSymbol: number
  lastSymbol: number
  /** The length applied (previous code length for 16, 0 for 17). */
  length: number
}

/** One symbol of a simple code, read verbatim in maxBits bits. */
export interface BrSimpleSymbolStep extends StepBase {
  type: 'br:simple-symbol'
  blockIndex: number
  group: string
  treeIndex: number
  /** Read order within the code (0-3). */
  readIndex: number
  /** Bits per symbol for this alphabet. */
  maxBits: number
  symbol: number
}

export interface BrHeaderEndStep extends StepBase {
  type: 'br:header-end'
  blockIndex: number
  /** NPOSTFIX: extra bits refined onto explicit distances. */
  npostfix: number
  /** NDIRECT: distances coded directly without extra bits. */
  ndirect: number
  /** Context mode (0-3) for each literal block type. */
  contextModes: number[]
}

export interface BrBlockSwitchStep extends StepBase {
  type: 'br:block-switch'
  blockIndex: number
  blockCategory: BrBlockCategory
  blockType: number
  blockLength: number
}

export interface BrCommandStep extends StepBase {
  type: 'br:command'
  blockIndex: number
  outputStart: number
  /** The insert-and-copy command symbol (0..703). */
  cmdCode: number
  /** Which insert-copy tree decoded the command. */
  htreeIndex: number
  /** The Huffman code that selected the command, MSB-first. */
  huffmanCode: number
  codeLength: number
  insertLength: number
  copyLength: number
  distance: number
}

export interface BrLiteralStep extends StepBase {
  type: 'br:literal'
  blockIndex: number
  byte: number
  context: number
  htreeIndex: number
  outputStart: number
  /** The Huffman code that decoded this literal, MSB-first. */
  huffmanCode: number
  /** Code length in bits. */
  codeLength: number
}

export interface BrDistanceStep extends StepBase {
  type: 'br:distance'
  blockIndex: number
  /** The distance symbol: 0-15 ring codes, 16+ explicit. */
  code: number
  /** Which distance tree decoded the symbol. */
  htreeIndex: number
  /** The Huffman code that selected the symbol, MSB-first. */
  huffmanCode: number
  /** Code length in bits. */
  codeLength: number
  distance: number
}

export interface BrCopyStep extends StepBase {
  type: 'br:copy'
  blockIndex: number
  distance: number
  length: number
  outputStart: number
}

export interface BrDictionaryStep extends StepBase {
  type: 'br:dictionary'
  blockIndex: number
  distance: number
  /** The base word length (4..24). */
  wordLength: number
  /** Word index within its length bucket. */
  wordIndex: number
  /** Transform index (0..120). */
  transformIndex: number
  /** Byte offset of the word inside the static dictionary. */
  wordOffset: number
  /** Ring-buffer compensation applied for this reference (0 or 1). */
  distanceContext: number
  outputStart: number
  outputEnd: number
}

// ---------------------------------------------------------------------------
// WebP lossless steps (VP8L — RIFF container + transforms + prefix codes)
// ---------------------------------------------------------------------------

/** Which image a step belongs to: the main ARGB image, or one of the
 *  sub-images (transform block maps, the entropy image, the palette). */
export type WebpImageRole = 'main' | 'predictor' | 'color' | 'entropy' | 'palette' | 'alpha'

export interface WebpSignatureStep extends StepBase {
  type: 'webp:signature'
  /** The RIFF size field (file size − 8). */
  riffSize: number
}

export interface WebpChunkStep extends StepBase {
  type: 'webp:chunk'
  fourCC: string
  /** Payload size in bytes. */
  size: number
  /** Payload byte offset. */
  byteStart: number
  /** Whether a pad byte follows the payload (RIFF pads odd sizes). */
  padded: boolean
}

/** One semantic value decoded inside a VP8 step, with the exact
 *  bool-record range that produced it. The EC tab's value table
 *  walks these; the bit decoder below it walks only this range. */
export interface Vp8ValueRow {
  /** The value's name (segment, skip, luma mode, 4×4 #3, mv, …). */
  field: string
  /** The decoded value, display form. */
  value: string
  /** What the value means / where it came from. */
  meaning: string
  /** Inclusive/exclusive indices into the step's bools array. A
   *  zero-length range is an INFERRED value (inherited segment, a
   *  disabled skip bit, a neighbor-derived MV) — no bits were read. */
  boolStart: number
  boolEnd: number
}

/**
 * One boolean decision INSIDE a VP8 symbol step (the LZMA lesson: one
 * step per meaningful symbol, the bools carried as records, walkable
 * on the EC tab).
 */
export interface Vp8BoolRecord {
  /** The 8-bit probability of a 1 (128 = fair coin). */
  prob: number
  bit: 0 | 1
  /** The decoder state at the decision (for the interval view). */
  rangeBefore: number
  valueBefore: number
  split: number
  /** Input bytes consumed by renormalization during this decision. */
  renormBytes: number
  /** Human context, e.g. "filter level" or "token prob update gate". */
  context: string
  /** The input bytes this decision's renormalization anchored to. */
  bitStart: number
  bitEnd: number
}

/** The VP8 keyframe's uncompressed data chunk (start code + dims). */
export interface Vp8UncompressedStep extends StepBase {
  type: 'vp8:uncompressed'
  width?: number
  height?: number
}

/** One field of the VP8 bool-coded frame header (or a later symbol). */
export interface Vp8FieldStep extends StepBase {
  type: 'vp8:field'
  /** The bool decisions this field consumed, in order. */
  bools: Vp8BoolRecord[]
}

/** The ALPH chunk's one-byte header (lossy alpha): method, filter,
 *  pre-processing — followed by the alpha bitstream itself. */
export interface WebpAlphaHeaderStep extends StepBase {
  type: 'webp:alpha-header'
  /** 0 = raw W×H bytes, 1 = lossless (VP8L) compressed. */
  method: number
  /** 0 none, 1 horizontal, 2 vertical, 3 gradient (per-pixel). */
  filter: number
  /** 0 none, 1 = level reduction (reported; the default decode
   *  path ignores it, like dwebp without -alpha_dither). */
  preProcessing: number
}

/** The ANIM chunk's header: the animation's background color and
 * loop count (a REAL byte-aligned bit layout). */
export interface WebpAnimStep extends StepBase {
  type: 'webp:anim'
  /** The background color, RGBA (stored as BGRA in the chunk). */
  background: [number, number, number, number]
  /** How many times to loop (0 = forever). */
  loopCount: number
}

/** One ANMF frame header: placement, duration, and the disposal /
 * blending flags (REAL byte-aligned 24-bit fields). */
export interface WebpAnmfStep extends StepBase {
  type: 'webp:anmf'
  frameIndex: number
  x: number
  y: number
  width: number
  height: number
  /** Display duration in milliseconds. */
  durationMs: number
  /** True = fill the frame's rect with transparent after showing. */
  disposeBackground: boolean
  /** True = overwrite (no alpha blending with the canvas). */
  noBlend: boolean
}

/** A frame composites onto the animation canvas — the placement,
 * blend and disposal applied, with the canvas states recorded. */
export interface WebpFrameStep extends StepBase {
  type: 'webp:frame'
  frameIndex: number
  x: number
  y: number
  width: number
  height: number
  disposeBackground: boolean
  noBlend: boolean
  /** Whether the compositor treated this frame as a key frame. */
  isKey: boolean
}

/** One MP4 box (ISOBMFF): the container's nested structure unit. */
export interface Mp4BoxStep extends StepBase {
  type: 'mp4:box'
  /** The four-character box type, e.g. 'moov' or 'stbl'. */
  boxType: string
  /** Total box size in bytes (header included). */
  size: number
  /** Payload byte offset (after the size+type header). */
  byteStart: number
  /** Nesting depth (0 = top level). */
  depth: number
  /** Whether the parser recursed into this box. */
  container: boolean
}

/** One Matroska/EBML element (MKV/WebM) — a master element or a
 *  leaf field of the framing walk. Clusters emit ONE step (their
 *  blocks live in the tracks' sample tables). */
export interface MkvElementStep extends StepBase {
  type: 'mkv:element'
  /** The raw EBML element ID (marker bits kept). */
  elementId: number
  /** The element's human name, e.g. 'Segment' or 'SimpleBlock'. */
  elementName: string
  /** Payload size in bytes (header excluded). */
  size: number
  /** Nesting depth (0 = top level). */
  depth: number
  /** The leaf's unsigned value (fields of ≤ 8 bytes; else absent). */
  value?: number
}

/** One AVC NAL unit (a length-prefixed chunk of the sample's data). */
export interface AvcNalStep extends StepBase {
  type: 'avc:nal'
  /** 0=unspecified, 1=non-IDR, 5=IDR slice, 7=SPS, 8=PPS, … */
  nalType: number
  /** The NAL's importance (0 = disposable, 3 = part of a reference). */
  refIdc: number
  /** The NAL's payload size in bytes. */
  size: number
  /** Which parameter set / sample this NAL belongs to. */
  context: string
}

/** One field of an SPS or PPS — an Exp-Golomb code or a bit field,
 *  with its exact bits (a REAL bit layout, MSB-first). */
export interface AvcFieldStep extends StepBase {
  type: 'avc:field'
  /** Which NAL the field belongs to. */
  nal: 'sps' | 'pps' | 'slice'
  field: string
  value: number | string
  /** The human meaning of the value. */
  meaning: string
  bitFields?: StepBitField[]
}

/** One macroblock of an AVC I-slice: its type, prediction modes,
 *  coded pattern, and quantizer. */
export interface AvcMbStep extends StepBase {
  type: 'avc:mb'
  /** First macroblock index in the picture. */
  mbIndex: number
  mbRow: number
  mbCol: number
  /** 0 = I_NxN (4×4 or 8×8), 1..24 = I_16x16 variants, 25 = I_PCM. */
  mbType: number
  /** The luma prediction mode (0 DC, 1 vertical, 2 horizontal, 3 plane
   *  for 16×16; the 4×4 sub-modes for I_NxN). */
  predMode: number
  /** The 16 luma 4×4 sub-block modes (I_NxN with 4×4 transform). */
  subModes?: number[]
  /** The chroma prediction mode. */
  chromaMode: number
  /** The coded block pattern (luma ac, chroma). */
  cbpLuma: number
  cbpChroma: number
  /** The quantizer delta this MB applies (its qp = pic_init + this). */
  qpDelta: number
  /** The inter payload (P-slices' inter macroblocks): the
   *  partitions, their references and motion vectors — the Motion
   *  tab's and the Image tab's vector overlay read this. */
  inter?: import('./avc/motion').AvcMbInter
  /** The MB's own code reads (mb_type, mode signals, chroma mode,
   *  CBP, qp delta) — the codes tab scrubs these. */
  codes: AvcMbCode[]
}

/** One of a macroblock's own code reads, as carried on the avc:mb
 *  step (bit ranges in FILE space; the raw bits ride along — they are
 *  per-macroblock, not per-symbol, so materializing them is cheap). */
export interface AvcMbCode {
  field: string
  bitStart: number
  bitEnd: number
  /** The code's raw bits (MSB first, from the RBSP copy — immune to
   *  emulation-prevention straddles). */
  bits: string
  value: number
  meaning: string
  /** How the read was coded — the anatomy's mechanics (the ue/se/me
   *  Exp-Golomb split, the u(1)/u(3) fixed bits, CABAC's context
   *  bins). */
  kind?: 'ue' | 'se' | 'me' | 'u' | 'cabac'
  /** ue/se/me: the Exp-Golomb codeNum (se: pre-mapping). */
  codeNum?: number
  /** The intra-pred-mode derivations (the flag+rem codes): the
   *  neighbors and the skip arithmetic, captured where the
   *  reconstruction actually derives the mode. */
  derivation?: AvcModeDerivation
  /** The motion-vector prediction derivation (mvd codes): the A/B/C
   *  candidates and the rule that produced the MVP. */
  mvp?: import('./avc/motion').AvcMvpDerivation
  /** CABAC: this element's bins, in decode order (the EC strip's
   *  payload — one record per bin the engine decoded). */
  bins?: AvcCodeBin[]
  /** CABAC: the engine state after the element's last bin. */
  rangeAfter?: number
  offsetAfter?: number
}

/** One decoded CABAC bin's engine trace (a header code's or a read
 *  step's): what the interval was, which context decided, and how the
 *  bin remade it. The EC view's payload. */
export interface AvcCodeBin {
  /** The context index (null: a bypass bin — equal probability, no
   *  context; the terminate bins also carry null). */
  ctxIdx: number | null
  bin: 0 | 1
  /** The context's state before the bin (bypass/terminate: −1). */
  stateBefore: number
  valMps: 0 | 1
  /** codIRange / codIOffset before the bin. */
  rangeBefore: number
  offsetBefore: number
  /** The LPS sub-interval (bypass: 0; the interval halves). */
  rLps: number
  /** How many renormalization shifts this bin consumed. */
  renormBits: number
}

/** One intra-pred-mode code's derivation: rem enumerates the modes
 *  that are NOT the predicted one (§8.3.1.1) — pred = min(A, B) of the
 *  left/top neighbor blocks (2 = DC when a side is unavailable or
 *  coded another way), mode = rem < pred ? rem : rem + 1. */
export interface AvcModeDerivation {
  /** The coded rem (−1 = "use the predicted mode" — the flag was 1). */
  rem: number
  /** The left (A) and top (B) neighbor blocks' modes. */
  a: number | null
  b: number | null
  /** min(A, B) — the predicted mode. */
  pred: number
  /** The derived mode. */
  mode: number
}

/** One VLC read of a residual block — a hot step (per read, millions
 *  on big frames): the description and bit-field layout derive lazily
 *  (step-description.ts / bit-fields.ts), exactly like JPEG's
 *  per-coefficient steps. */
export interface AvcCavlcStep extends StepBase {
  type: 'avc:cavlc'
  kind: 'coeff-token' | 't1' | 'level' | 'total-zeros' | 'run-before'
  mbIndex: number
  mbRow: number
  mbCol: number
  /** 0 luma, 1 Cb, 2 Cr. */
  plane: 0 | 1 | 2
  /** The block within the MB (its raster index for 4x4 luma). */
  block: number
  isDc?: boolean
  /** The matched VLC's code value and length (levels carry the
   *  anatomy fields instead). */
  code?: number
  codeLen: number
  // ---- kind payloads ----
  /** coeff-token: the neighbor context and the Table 9-5 column. */
  nC?: number
  table?: '01' | '23' | '4p' | '8p' | 'm1'
  trailingOnes?: number
  totalCoeff?: number
  /** t1/level: the scan-order index (0 = first decoded = highest
   *  zigzag position); run-before: the paired coefficient's index. */
  k?: number
  /** t1: ±1; level: the decoded level. */
  value?: number
  /** level: the suffixLength in effect when this code was read. */
  suffixLength?: number
  /** level: the level_prefix (leading zeros + the terminating 1). */
  levelPrefix?: number
  /** level: the level_suffix bits' value (the anatomy's third field). */
  levelSuffix?: number
  /** coeff-token: WHERE nC came from — the left/top neighbor blocks'
   *  totalCoeff counts (null when the neighbor is unavailable). */
  nCLeft?: number | null
  nCTop?: number | null
  /** total-zeros: the decoded zero count. */
  totalZeros?: number
  /** run-before: zerosLeft before this read, the decoded run, and the
   *  natural position the paired coefficient lands at. */
  zerosLeft?: number
  run?: number
  zigzag?: number
}

/** One macroblock row finished reconstructing — its pixel rows
 *  appear on the Image tab right here. */
export interface AvcRowStep extends StepBase {
  type: 'avc:row'
  mbRow: number
  /** The deblocking filter state at this row. */
  filter: boolean
}

/** One CABAC residual read — a HOT step (per read, like CAVLC's
 *  avc:cavlc: a coded_block_flag, one significant_coeff_flag, one
 *  last_significant_coeff_flag, or one coefficient's whole level
 *  magnitude+sign group). Descriptions and bit-fields derive lazily.
 *  The bins carry the engine trace (the EC view's payload). */
export interface AvcCabacStep extends StepBase {
  type: 'avc:cabac'
  kind: 'cbf' | 'sig' | 'last' | 'level'
  mbIndex: number
  mbRow: number
  mbCol: number
  /** 0 luma, 1 Cb, 2 Cr. */
  plane: 0 | 1 | 2
  /** The block within the MB (its raster index for 4×4 luma; the 8×8
   *  index for the 64-coefficient blocks). */
  block: number
  isDc?: boolean
  /** The residual category: 0 luma DC16, 1 luma AC16, 2 luma 4×4,
   *  3 chroma DC, 4 chroma AC, 5 luma 8×8. */
  cat: number
  /** sig/last: the scan position the flag was read for. level: the
   *  coefficient's scan position. cbf: absent. */
  position?: number
  /** cbf: 1 = coded. sig: 1 = a coefficient exists here. last: 1 =
   *  this is the last coefficient. level: the decoded SIGNED level. */
  value: number
  /** cbf: the neighboring blocks' coded state that set the context
   *  (the increment derivation — the honest "why this context"). */
  leftCoded?: boolean
  topCoded?: boolean
  /** level: the node context (0..4) in effect before this
   *  coefficient's greater1 bin. */
  nodeCtx?: number
  /** The read's bins — the engine trace, in decode order. */
  bins: AvcCodeBin[]
  /** The engine state after the read's last bin (the bins carry the
   *  before states; this closes the last one). */
  rangeAfter: number
  offsetAfter: number
}

/** One field of an MP4 box — a REAL byte-aligned big-endian layout. */
export interface Mp4FieldStep extends StepBase {
  type: 'mp4:field'
  /** The owning box's type. */
  boxType: string
  field: string
  value: number | string
  /** The human meaning of the value. */
  meaning: string
  bitFields?: StepBitField[]
}

/** One macroblock's mode decisions (segment, skip, luma/chroma modes). */
export interface Vp8MbStep extends StepBase {
  type: 'vp8:mb'
  mbRow: number
  mbCol: number
  segmentId: number
  /** No residual tokens follow this macroblock in the DCT partitions. */
  skip: boolean
  /** The luma mode: 0 DC, 1 V, 2 H, 3 TM, 4 B_PRED (4×4). */
  ymode: number
  /** The chroma mode: 0 DC, 1 V, 2 H, 3 TM. */
  uvmode: number
  /** The 16 sub-block luma modes, present when ymode is B_PRED (4). */
  bmodes?: number[]
  /** Inter frames: the reference frame — 0 = intra-coded MB, 1 =
   *  last, 2 = golden, 3 = alt-ref. */
  refFrame?: number
  /** Inter frames: the MB's motion vector (1/8 pixel units; the
   *  16×16 luma prediction's, or the SPLITMV's first sub-block's). */
  mv?: { row: number; col: number }
  /** Inter frames: the 16 sub-block motion vectors (SPLITMV; 1/8 px). */
  mv4?: { row: number; col: number }[]
  /** Inter frames: the inter mode (NEARESTMV…SPLITMV). */
  interMode?: number
  /** Inter frames: SPLITMV's partition shape (0 = 16×8, 1 = 8×16,
   *  2 = 8×8, 3 = 4×4). */
  splitConfig?: number
  /** The semantic values this macroblock decoded, in order, each
   *  with the bool range that produced it (the EC tab's value
   *  table). Optional for older callers/tests; the EC tab falls
   *  back to one row over all bools when absent. */
  values?: Vp8ValueRow[]
  /** The bool decisions this macroblock consumed, in order. */
  bools: Vp8BoolRecord[]
}

/** One decoded token (JPEG's per-coefficient treatment): a
 *  coefficient, a run of zero coefficients, or an end-of-block — the
 *  events GetCoeffs decodes, one step each. Hot steps: descriptions
 *  and fields derive on demand; the bools are NOT recorded (the EC
 *  tab re-derives them for the token under the cursor). */
export interface Vp8TokenStep extends StepBase {
  type: 'vp8:token'
  mbRow: number
  mbCol: number
  /** 0 = Y2 (the Walsh–Hadamard luma DCs), 1 = Y, 2 = U, 3 = V. */
  plane: number
  /** The block within the plane (Y2: 0; Y: 0–15; U/V: 0–3). */
  block: number
  kind: 'coeff' | 'zero' | 'eob'
  /** The zigzag position: coeff — the coefficient's; zero — the
   *  run's first; eob — where the block ended. */
  position: number
  /** coeff: the signed token value; zero: the run length. */
  value: number
  /** coeff: the dequant factor (token × dequant = the dequantized
   *  coefficient written to the block). */
  dequant?: number
}

/** One reconstructed macroblock row (prediction, transforms, deblocking). */
export interface Vp8RowStep extends StepBase {
  type: 'vp8:row'
  mbRow: number
  /** 0 none, 1 simple, 2 normal. */
  filterType: number
  /** The base loop-filter level from the header. */
  filterLevel: number
}

// ---------------------------------------------------------------------------
// VP9 (WebM/MKV) — its own types: 64×64 superblocks, an 8×8 MI grid,
// 8 reference slots and 4 frame contexts. VP8's 16×16 types are not
// reused (a VP9 64×64 can contain 256 4×4 leaves).
// ---------------------------------------------------------------------------

/** One boolean decision inside a VP9 symbol step (15-bit probability). */
export interface Vp9BoolRecord {
  /** The 15-bit probability of a 1 (16384 = fair coin). */
  prob: number
  bit: 0 | 1
  rangeBefore: number
  valueBefore: number
  split: number
  /** Input bytes pulled by renormalization during this decision. */
  renormBytes: number
  context: string
  bitStart: number
  bitEnd: number
}

/** One semantic value decoded inside a VP9 step, with the exact
 *  bool-record range that produced it (the EC tab's value table). */
export interface Vp9ValueRow {
  field: string
  value: string
  meaning: string
  boolStart: number
  boolEnd: number
}

/** A VP9 uncompressed-header framing field (frame marker, profile,
 *  size, superframe index, …). */
export interface Vp9UncompressedStep extends StepBase {
  type: 'vp9:uncompressed'
}

/** One semantic field of the VP9 frame header (compressed fields
 *  carry their bool decisions). */
export interface Vp9FieldStep extends StepBase {
  type: 'vp9:field'
  bools: Vp9BoolRecord[]
}

/** One partition-tree decision: NONE/HORZ/VERT/SPLIT at one node of
 *  the 64×64 superblock recursion. */
export interface Vp9PartitionStep extends StepBase {
  type: 'vp9:partition'
  miRow: number
  miCol: number
  bsize: number
  partition: number
  /** Context (0..3) used for the decision. */
  context: number
  /** The semantic values decoded for this node (partition result). */
  values?: Vp9ValueRow[]
  bools: Vp9BoolRecord[]
}

/** One leaf coding block's mode info: segment, skip, tx size/type,
 *  intra/inter mode, references, motion and interpolation filter. */
export interface Vp9BlockStep extends StepBase {
  type: 'vp9:block'
  miRow: number
  miCol: number
  bsize: number
  segmentId: number
  skip: boolean
  txSize: number
  txType: number
  isInter: boolean
  /** INTRA_FRAME (0) for intra blocks, LAST/GOLDEN/ALTREF (1..3)
   *  for single-reference inter, or the pair for compound. */
  refFrame: number
  refFrame2?: number
  /** Intra: luma mode; inter: the inter mode (NEARESTMV..NEWMV). */
  mode: number
  uvMode?: number
  /** Sub-8×8 luma modes when the block is intra and smaller. */
  subModes?: number[]
  mv?: { row: number; col: number }
  mv2?: { row: number; col: number }
  interpolationFilter?: number
  /** The semantic values this block decoded, in order. */
  values?: Vp9ValueRow[]
  bools: Vp9BoolRecord[]
}

/** One coefficient event (a coefficient, a zero run or EOB) in one
 *  transform unit. Hot: no bools here (re-derived on demand). */
export interface Vp9TokenStep extends StepBase {
  type: 'vp9:token'
  miRow: number
  miCol: number
  /** 0 = Y, 1 = U, 2 = V. */
  plane: number
  /** Transform-unit index within the plane's block. */
  tuIndex: number
  txSize: number
  /** Coefficient-buffer size for 64×64 (the scan/grid is 32×32). */
  scanSize?: number
  txType: number
  kind: 'coeff' | 'zero' | 'eob'
  /** Scan position (coeff/zero's first/eob). */
  position: number
  /** coeff: the signed token; zero: the run length. */
  value: number
  /** coeff: the dequant factor applied. */
  dequant?: number
  /** The block's raster position for the EC row snapshot. */
  blockIndex: number
}

/** One tile's framing: byte range and MI bounds (structural). */
export interface Vp9TileStep extends StepBase {
  type: 'vp9:tile'
  tileRow: number
  tileCol: number
  miRowStart: number
  miRowEnd: number
  miColStart: number
  miColEnd: number
}

/** One reconstructed superblock row. */
export interface Vp9RowStep extends StepBase {
  type: 'vp9:row'
  miRow: number
  filterLevel: number
}

/** One field of the av1C configuration record. */
export interface Av1ConfigStep extends StepBase {
  type: 'av1:config'
  field: string
  value: string
}

/** One field of the AV1 sequence header. */
export interface Av1SequenceStep extends StepBase {
  type: 'av1:sequence'
  field: string
  value: string
}

/** One OBU framing record (header + payload byte range). */
export interface Av1ObuStep extends StepBase {
  type: 'av1:obu'
  obuType: number
  obuName: string
  payloadSize: number
}

/** One cold field of the AV1 frame header. */
export interface Av1FrameHeaderStep extends StepBase {
  type: 'av1:frame-header'
  field: string
  value: string
}

/** One arithmetic-coded syntax element. Hot: the full CDF row is
 *  re-derived on demand by `ec-replay`; the step keeps only the
 *  selected symbol's probability/range facts. */
export interface Av1SymbolStep extends StepBase {
  type: 'av1:symbol'
  /** Index into the core AV1_SYMBOL_FIELDS table (field-names.ts). */
  field: number
  value: number
  context: number
  /** Probability of the selected symbol before the CDF update. */
  cdf: number
  /** Arithmetic range after the symbol (before renormalization). */
  range: number
  /** CDF adaptation count before the update. */
  count: number
  /** Fractional bit cost of this symbol (libaom's tell_frac). */
  cost?: number
  tileIndex: number
  blockIndex: number
}

/** One superblock partition decision. */
export interface Av1PartitionStep extends StepBase {
  type: 'av1:partition'
  miRow: number
  miCol: number
  bsize: number
  partition: number
  context: number
}

/** One leaf coding block's mode info. */
export interface Av1BlockStep extends StepBase {
  type: 'av1:block'
  miRow: number
  miCol: number
  bsize: number
  segmentId: number
  skip: boolean
  txSize: number
  txType: number
  isInter: boolean
  refFrame: number
  refFrame2?: number
  mode: number
  uvMode?: number
  mv?: { row: number; col: number }
  mv2?: { row: number; col: number }
  interpolationFilter?: number
  /** Intra block copy: the block predicts from the current frame. */
  useIntrabc?: boolean
  /** Palette sizes (0 = off, 2..8) for luma/chroma. */
  paletteY?: number
  paletteUv?: number
}

/** One coefficient event in one transform unit. Hot: dequant is
 *  derived from the step's own factor, never stored pre-dequantized. */
export interface Av1TokenStep extends StepBase {
  type: 'av1:token'
  miRow: number
  miCol: number
  plane: number
  tuIndex: number
  txSize: number
  /** Coefficient-buffer size for 64×64 (the scan/grid is 32×32). */
  scanSize?: number
  txType: number
  kind: 'coeff' | 'zero' | 'eob'
  position: number
  value: number
  dequant?: number
  /** Right shift after token × dequant (AV1's 32×32/64×64 scale). */
  dequantShift?: number
  /** Transform-unit origin in plane pixels. */
  tuX?: number
  tuY?: number
  blockIndex: number
}

/** One tile's framing: byte range and MI bounds. */
export interface Av1TileStep extends StepBase {
  type: 'av1:tile'
  tileRow: number
  tileCol: number
  miRowStart: number
  miRowEnd: number
  miColStart: number
  miColEnd: number
}

/** One reconstructed superblock row. */
export interface Av1RowStep extends StepBase {
  type: 'av1:row'
  miRow: number
  /** Superblock edge in pixels (64 or 128) for the row reveal. */
  sbSize?: number
}

/** A show_existing_frame display event: the sample shows a reference
 *  slot instead of carrying a coded picture. */
export interface Av1ShowExistingStep extends StepBase {
  type: 'av1:show-existing'
  slot: number
}

export type WebpHeaderField =
  | 'vp8l-signature'
  | 'vp8x-flags'
  | 'canvas-size'
  | 'width'
  | 'height'
  | 'alpha'
  | 'version'

export interface WebpHeaderFieldStep extends StepBase {
  type: 'webp:header-field'
  field: WebpHeaderField
  raw?: number[]
  value?: number | boolean
  meaning: string
}

export type WebpTransformType =
  | 'predictor'
  | 'cross-color'
  | 'subtract-green'
  | 'color-indexing'

export interface WebpTransformStep extends StepBase {
  type: 'webp:transform'
  /** Bitstream read order (0-based). */
  index: number
  transformType: WebpTransformType
  /** predictor / cross-color: block size = 1 << sizeBits (4..32). */
  sizeBits?: number
  /** color-indexing: number of palette entries. */
  colorTableSize?: number
  /** color-indexing: pixel-bundling width bits (0-3; 0 = no bundling). */
  widthBits?: number
}

export interface WebpColorCacheStep extends StepBase {
  type: 'webp:color-cache'
  image: WebpImageRole
  present: boolean
  /** Cache size = 1 << bits entries (1..11), when present. */
  bits?: number
}

export interface WebpMetaPrefixStep extends StepBase {
  type: 'webp:meta-prefix'
  /** The 1-bit flag itself was read (only for the main image). */
  present: boolean
  /** Entropy-image subsampling (3-bit read + 2), when present. */
  prefixBits?: number
  mapWidth?: number
  mapHeight?: number
  /** Number of prefix code groups (max meta code + 1), when present. */
  numGroups?: number
}

/** Which of a prefix code group's five codes a step belongs to. */
export type WebpCodeWhich = 'green' | 'red' | 'blue' | 'alpha' | 'dist'

export interface WebpSimpleCodeStep extends StepBase {
  type: 'webp:simple-code'
  image: WebpImageRole
  groupIndex: number
  which: WebpCodeWhich
  numSymbols: 1 | 2
  /** Whether the first symbol was read with 8 bits (vs 1). */
  is8Bit: boolean
  symbol0: number
  symbol1?: number
}

export interface WebpClLengthStep extends StepBase {
  type: 'webp:cl-length'
  image: WebpImageRole
  groupIndex: number
  which: WebpCodeWhich
  /** Read index in kCodeLengthCodeOrder (0..numCodes-1). */
  readIndex: number
  /** The code-length symbol this 3-bit value belongs to. */
  symbol: number
  value: number
}

export interface WebpCodeLengthStep extends StepBase {
  type: 'webp:code-length'
  image: WebpImageRole
  groupIndex: number
  which: WebpCodeWhich
  /** Alphabet position the read length was written to. */
  position: number
  /** The code length (0..15). */
  symbol: number
}

export interface WebpCodeLengthRepeatStep extends StepBase {
  type: 'webp:code-length-repeat'
  image: WebpImageRole
  groupIndex: number
  which: WebpCodeWhich
  position: number
  /** 16 = repeat previous nonzero, 17/18 = repeat zero. */
  op: 16 | 17 | 18
  /** Total lengths written. */
  repeat: number
  /** Raw extra-bits value (the repeat count is offset + this). */
  extraBitsRaw: number
  /** The code length that was repeated. */
  value: number
}

export interface WebpCodeTableStep extends StepBase {
  type: 'webp:code-table'
  image: WebpImageRole
  groupIndex: number
  which: WebpCodeWhich
  table: HuffmanTableInfo
  /** The effective alphabet cap (max_symbol) used while reading. */
  maxSymbol?: number
}

export interface WebpPixelLiteralStep extends StepBase {
  type: 'webp:pixel:literal'
  image: WebpImageRole
  groupIndex: number
  x: number
  y: number
  green: number
  red: number
  blue: number
  alpha: number
  /** Code lengths of the four reads — the Bit Stream view derives the
   *  field layout from these (codes can be zero-bit single leaves). */
  greenLen: number
  redLen: number
  blueLen: number
  alphaLen: number
  /** Output byte offset (main image only; the stream is BGRA LE per pixel). */
  outputStart?: number
}

export interface WebpPixelCacheStep extends StepBase {
  type: 'webp:pixel:cache'
  image: WebpImageRole
  groupIndex: number
  x: number
  y: number
  /** The color-cache slot (S − 280). */
  cacheIndex: number
  /** The cached ARGB pixel value. */
  argb: number
  greenLen: number
  outputStart?: number
}

export interface WebpPixelCopyStep extends StepBase {
  type: 'webp:pixel:copy'
  image: WebpImageRole
  groupIndex: number
  x: number
  y: number
  /** Length prefix code (the green symbol − 256, 0..23). */
  lengthSymbol: number
  lengthCodeLen: number
  lengthExtraRaw: number
  lengthExtraCount: number
  /** Pixels copied. */
  length: number
  /** Distance prefix code (0..39). */
  distSymbol: number
  distCodeLen: number
  distExtraRaw: number
  distExtraCount: number
  /** The distance code value before the plane mapping. */
  distCode: number
  /** Final scan-line distance in pixels. */
  distance: number
  outputStart?: number
}

/** One row of the main image completed: the inverse transform chain can
 *  now produce that row's final pixels (all transforms are row-local). */
export interface WebpScanlineStep extends StepBase {
  type: 'webp:scanline'
  rowIndex: number
  /** The residual (entropy-decoded) byte range the row came from. */
  residualStart: number
  residualEnd: number
}

// ---------------------------------------------------------------------------
// MP3 steps (MPEG-1/2/2.5 Audio Layer III)
// ---------------------------------------------------------------------------

export interface Mp3Id3HeaderStep extends StepBase {
  type: 'mp3:id3-header'
  version: number
  size: number
}

export interface Mp3Id3FrameStep extends StepBase {
  type: 'mp3:id3-frame'
  frameId: string
  size: number
  text?: string
}

export interface Mp3XingStep extends StepBase {
  type: 'mp3:xing'
  isVbr: boolean
  frames?: number
  bytes?: number
  quality?: number
}

export type Mp3Version = 'MPEG1' | 'MPEG2' | 'MPEG2.5'
export type Mp3ChannelMode = 'stereo' | 'joint stereo' | 'dual channel' | 'mono'

export interface Mp3FrameHeaderStep extends StepBase {
  type: 'mp3:frame-header'
  frameIndex: number
  version: Mp3Version
  layer: number
  bitrateKbps: number
  sampleRateHz: number
  padding: boolean
  channelMode: Mp3ChannelMode
  msStereo: boolean
  intensityStereo: boolean
  protectedByCrc: boolean
  frameBytes: number
  /** Raw header bits (for the per-field bit-stream annotation). */
  bitrateIndex: number
  sampleRateIndex: number
  privateBit: boolean
  copyright: boolean
  original: boolean
  emphasis: number
}

/** One granule-channel's side info (part2_3_length, big_values, …). */
export interface Mp3SideInfoStep extends StepBase {
  type: 'mp3:side-info'
  frameIndex: number
  granule: number
  channel: number
  part23Length: number
  bigValues: number
  globalGain: number
  scalefacCompress: number
  blockType: number
  mixedBlock: boolean
  windowSwitching: boolean
  tableSelect: [number, number, number]
  subblockGain: [number, number, number]
  region0Count: number
  region1Count: number
  preflag: boolean
  scalefacScale: boolean
  count1Table: number
  scfsi: number
  /** Version flag: picks the scalefac_compress width (4 vs 9 bits). */
  mpeg1: boolean
  /** Scalefactor-band layout (for the scalefactor staircase display). */
  nLongSfb: number
  nShortSfb: number
}

/** The frame's bit reservoir use: where its main data begins, how many
 *  bytes came from earlier frames, how many remain stored after. */
export interface Mp3ReservoirStep extends StepBase {
  type: 'mp3:reservoir'
  frameIndex: number
  mainDataBegin: number
  bytesFromReservoir: number
  bytesStoredAfter: number
  /** The earliest frame the consumed reservoir bytes came from. */
  oldestReservoirFrame: number
  /** The exact borrowed byte ranges (with their source frames). */
  borrowed: { fileStart: number; length: number; frameIndex?: number }[]
}

/** The frame's CRC-16 verification (protection bit set: the checksum
 *  covers the header's last two bytes + the side information). */
export interface Mp3CrcStep extends StepBase {
  type: 'mp3:crc'
  frameIndex: number
  /** The checksum stored in the frame (after the header). */
  stored: number
  /** What the covered bytes actually hash to. */
  computed: number
  ok: boolean
}

/** One scalefactor group read (slen-coded, or reused via scfsi). */
export interface Mp3ScfStep extends StepBase {
  type: 'mp3:scf'
  frameIndex: number
  granule: number
  channel: number
  group: number
  values: number[]
  reused: boolean
  /** The slen width of each value's read (0 ⇒ nothing was read). */
  bits: number
  /** The first scalefactor band this group covers. */
  bandStart: number
}

/** One Huffman pair decoded from the big_values regions. */
export interface Mp3HuffmanStep extends StepBase {
  type: 'mp3:huffman'
  frameIndex: number
  granule: number
  channel: number
  region: number
  table: number
  /** The (x, y) magnitudes (15 ⇒ escaped, extended by linbits). */
  x: number
  y: number
  /** Raw linbits values appended to escaped components. */
  xEscape?: number
  yEscape?: number
  /** The Huffman code's bit length. */
  codeLen: number
  /** The code's bit pattern, MSB first (the packed-tree path). */
  code: number
  /** The first spectrum line this pair wrote. */
  line: number
  /** The requantized values written (scalefactor × pow4/3 magnitude). */
  xv: number
  yv: number
  /** The scalefactor band whose factor was applied. */
  band: number
}

/** One count1 quad (v, w, x, y — one bit each, tables A/B). */
export interface Mp3Count1Step extends StepBase {
  type: 'mp3:count1'
  frameIndex: number
  granule: number
  channel: number
  v: number
  w: number
  x: number
  y: number
  /** 0 = table A, 1 = table B. */
  table: number
  codeLen: number
  /** The quad's code bits, MSB first (table-A second-level lookups included). */
  code: number
  /** The first spectrum line this quad wrote. */
  line: number
  /** The four requantized values written (zeros for absent components). */
  q0: number
  q1: number
  q2: number
  q3: number
  /** The scalefactor band whose factor was applied. */
  band: number
}

/** A granule-channel's spectrum, fully decoded. */
export interface Mp3GranuleStep extends StepBase {
  type: 'mp3:granule'
  frameIndex: number
  granule: number
  channel: number
  /** Index into the segment model's spectra (Float32Array(576)). */
  spectrumIndex: number
  bigValuePairs: number
  count1Quads: number
  rzero: number
  /** Scalefactor-band boundaries in line indices (0 = start, ascending). */
  bands: number[]
  /** The decoder's 40 per-band scalefactor multipliers (scf[b]). */
  scalefactors: Float32Array
}

export interface Mp3StereoStep extends StepBase {
  type: 'mp3:stereo'
  frameIndex: number
  granule: number
  mode: 'mid/side' | 'intensity'
  /** The highest nonzero scalefactor band in the side channel (intensity). */
  topBand?: number
}

/** A frame's synthesis: IMDCT + polyphase filterbank → PCM. */
export interface Mp3SynthesisStep extends StepBase {
  type: 'mp3:synthesis'
  frameIndex: number
  samplesPerChannel: number
  channels: number
  /** Interleaved PCM for the frame (the output stream payload). */
  pcm: Int16Array
  outputStart: number
}

/** A lazily decoded run of frames (the timeline scope). */
export interface Mp3SegmentStep extends StepBase {
  type: 'mp3:segment'
  segmentIndex: number
  frameStart: number
  frameCount: number
}

// ---------------------------------------------------------------------------
// AAC steps (ISO/IEC 14496-3 AAC-LC, ADTS and raw data blocks)
// ---------------------------------------------------------------------------

/** The AudioSpecificConfig that configures an AAC raw_data_block. */
export interface AacConfigStep extends StepBase {
  type: 'aac:config'
  audioObjectType: number
  sampleRateHz: number
  sampleRateIndex: number
  channelConfiguration: number
  channels: number
  frameLength: number
  frameLengthFlag: number
  /** Explicit SBR/PS signalling (rejected by the LC decoder). */
  sbr: boolean
  ps: boolean
  dependsOnCoreCoder: boolean
  source: 'asc' | 'adts'
}

/** One ADTS frame header (the transport's fixed + variable fields). */
export interface AacAdtsHeaderStep extends StepBase {
  type: 'aac:adts-header'
  frameIndex: number
  mpegId: number
  profile: number
  sampleRateIndex: number
  sampleRateHz: number
  channelConfiguration: number
  frameLengthBytes: number
  protectionAbsent: boolean
  numRawDataBlocks: number
  bufferFullness: number
}

/** One syntactic element of a raw_data_block (SCE/CPE/LFE/DSE/PCE/FIL/END). */
export interface AacElementStep extends StepBase {
  type: 'aac:element'
  frameIndex: number
  elementIndex: number
  elementType: number
  elementId: number
  channels: number
  commonWindow: boolean
}

/** The individual_channel_stream info (window shape/grouping). */
export interface AacIcsStep extends StepBase {
  type: 'aac:ics'
  frameIndex: number
  elementIndex: number
  channel: number
  commonWindow: boolean
  windowSequence: 0 | 1 | 2 | 3
  windowShape: number
  maxSfb: number
  numWindowGroups: number
  groupLengths: number[]
  numWindows: number
  predictorPresent: boolean
  globalGain: number
}

/** One run of scalefactor bands sharing a section codebook. */
export interface AacSectionStep extends StepBase {
  type: 'aac:section'
  frameIndex: number
  channel: number
  group: number
  sfbStart: number
  sfbEnd: number
  codebook: number
}

/** One scalefactor (or intensity/noise position) Huffman decision. */
export interface AacScalefactorStep extends StepBase {
  type: 'aac:scalefactor'
  frameIndex: number
  channel: number
  group: number
  sfb: number
  codebook: number
  /** The Huffman symbol (0..120); delta = symbol - 60. */
  symbol: number
  delta: number
  /** The resulting scalefactor / intensity position / noise gain. */
  value: number
  /** The raw Huffman code and its length, for the code view. */
  code: number
  codeLen: number
  noisePreamble?: boolean
}

/** One spectral Huffman tuple (quad or pair) — the hot per-symbol step. */
export interface AacSpectralStep extends StepBase {
  type: 'aac:spectral'
  frameIndex: number
  channel: number
  group: number
  /** Window index within the window group (short blocks). */
  windowInGroup: number
  sfb: number
  codebook: number
  /** First canonical spectral line this tuple wrote. */
  lineStart: number
  /** Number of spectral lines written (2 or 4). */
  lineCount: number
  /** Dequantized values written. */
  values: number[]
  /** Signed quantized integers (before dequantization). */
  quantized: number[]
  /** Raw Huffman code and length; escape flag when codebook 11 escapes. */
  code: number
  codeLen: number
  escape: boolean
  signBits: number
}

/** Pulse escape data (a sparse pre-dequantization adjustment). */
export interface AacPulseStep extends StepBase {
  type: 'aac:pulse'
  frameIndex: number
  channel: number
  /** The scalefactor band the pulse offsets count from. */
  pulseStartSfb: number
  positions: number[]
  amplitudes: number[]
}

/** One TNS filter's parsed coefficients. */
export interface AacTnsStep extends StepBase {
  type: 'aac:tns'
  frameIndex: number
  channel: number
  window: number
  filter: number
  length: number
  order: number
  direction: number
  coefCompress: number
  coefRes: number
  /** The length/order field widths depend on the window sequence. */
  shortWindow: boolean
  coefficients: number[]
}

/** A stereo reconstruction decision (M/S or intensity). */
export interface AacStereoStep extends StepBase {
  type: 'aac:stereo'
  frameIndex: number
  elementIndex: number
  mode: 'mid/side' | 'intensity'
  msMaskPresent?: number
  /** Per-group/sfb mask or intensity-direction flags. */
  flags: number[]
}

/** One frame's synthesized PCM (the output stream payload). */
export interface AacSynthesisStep extends StepBase {
  type: 'aac:synthesis'
  frameIndex: number
  samplesPerChannel: number
  channels: number
  /** Interleaved little-endian s16le PCM, one frame. */
  pcm: Int16Array
  outputStart: number
  windowSequences: number[]
  /** The exact per-coded-channel MDCT coefficient buffers the
   *  filterbank read for this frame (after PNS, stereo/intensity,
   *  pulse and TNS) — the Spectrum tab's final view. */
  spectra: Float64Array[]
}

/** A lazily decoded run of AAC frames (the timeline scope). */
export interface AacSegmentStep extends StepBase {
  type: 'aac:segment'
  segmentIndex: number
  frameStart: number
  frameCount: number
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
  | DeflateClLengthStep
  | DeflateClLengthsStep
  | DeflateClTableStep
  | DeflateCodeLengthStep
  | DeflateCodeLengthRepeatStep
  | DeflateLengthsCompleteStep
  | DeflateTableStep
  | DeflateLiteralStep
  | DeflateMatchStep
  | DeflateEndOfBlockStep
  | DeflateBlockEndStep
  | ZipEocdSearchStep
  | ZipEocdFieldStep
  | ZipCdEntryStep
  | ZipEntryStartStep
  | ZipLocalHeaderFieldStep
  | ZipStoredEntryStep
  | ZipDataDescriptorStep
  | ZipLzmaHeaderFieldStep
  | ZipEntryVerifyStep
  | ZipEntryEndStep
  | ZlibHeaderFieldStep
  | ZlibAdlerCheckStep
  | PngSignatureStep
  | PngChunkStep
  | PngIhdrFieldStep
  | PngScanlineStep
  | PngActlStep
  | PngFctlStep
  | PngFdatStep
  | PngFrameStartStep
  | ZstdSkippableFrameStep
  | ZstdFrameStartStep
  | ZstdFrameHeaderFieldStep
  | ZstdBlockHeaderStep
  | ZstdRawBlockStep
  | ZstdRleBlockStep
  | ZstdLiteralsSectionStep
  | ZstdLiteralStep
  | ZstdHuffmanHeaderStep
  | ZstdHuffmanTableStep
  | ZstdHuffmanWeightStep
  | ZstdHuffmanWeightRawStep
  | ZstdWeightsInitStep
  | ZstdFseTableStep
  | ZstdFseCountStep
  | ZstdFseInitStep
  | ZstdSequenceStep
  | ZstdTrailingLiteralsStep
  | ZstdChecksumStep
  | ZstdFrameEndStep
  | LzmaHeaderFieldStep
  | LzmaLiteralStep
  | LzmaMatchStep
  | LzmaEosStep
  | Lzma2ChunkHeaderStep
  | Lzma2PropsStep
  | Lzma2UncompressedStep
  | Lzma2EndStep
  | XzFieldStep
  | XzBlockStartStep
  | XzCheckStep
  | XzFilterStep
  | XzFilterBranchStep
  | XzFilterDeltaStep
  | XzBlockEndStep
  | XzStreamStartStep
  | XzStreamEndStep
  | FlacSignatureStep
  | FlacMetadataBlockStep
  | FlacStreaminfoFieldStep
  | FlacSeekpointStep
  | FlacVorbisCommentStep
  | FlacSegmentStep
  | FlacFrameFieldStep
  | FlacSubframeHeaderStep
  | FlacLpcCoefficientStep
  | FlacSampleStep
  | FlacConstantStep
  | FlacRicePartitionStep
  | FlacCrcStep
  | FlacFrameEndStep
  | BzSignatureStep
  | BzFieldStep
  | BzSelectorStep
  | BzCodeLengthStep
  | BzTableStep
  | BzRunStep
  | BzMtfStep
  | BzEobStep
  | BzBwtRowStep
  | BzBwtInverseStep
  | BzRleRunStep
  | BzRleCopyStep
  | BzBlockEndStep
  | BzFooterStep
  | GifSignatureStep
  | GifScreenFieldStep
  | GifColorTableStep
  | GifExtensionStep
  | GifGceFieldStep
  | GifImageFieldStep
  | GifSubBlocksStep
  | GifTrailerStep
  | GifFrameStartStep
  | GifCodeSizeStep
  | GifClearStep
  | GifCodeStep
  | GifEodStep
  | SevenzSignatureStep
  | SevenzHeaderFieldStep
  | SevenzCoderStep
  | SevenzFolderStartStep
  | SevenzCoderPropsStep
  | SevenzCopyChunkStep
  | SevenzFolderEndStep
  | SevenzFileStep
  | JpegSignatureStep
  | JpegSegmentStep
  | JpegQuantTableStep
  | JpegHuffmanTableStep
  | JpegFrameStep
  | JpegScanStep
  | JpegEoiStep
  | JpegDcStep
  | JpegAcStep
  | JpegEobStep
  | JpegRefineDcStep
  | JpegRefineBitStep
  | JpegEobRunStep
  | JpegRestartStep
  | JpegRestartMissingStep
  | JpegQuantValueStep
  | JpegHuffmanCountStep
  | JpegHuffmanSymbolStep
  | BrWbitsStep
  | BrMetablockStep
  | BrUncompressedStep
  | BrBlockTypesStep
  | BrContextMapStep
  | BrTreeStep
  | BrMetaLengthStep
  | BrCodeLengthStep
  | BrCodeLengthRepeatStep
  | BrSimpleSymbolStep
  | BrHeaderEndStep
  | BrBlockSwitchStep
  | BrCommandStep
  | BrLiteralStep
  | BrDistanceStep
  | BrCopyStep
  | BrDictionaryStep
  | Lz4MagicStep
  | Lz4DescriptorStep
  | Lz4BlockHeaderStep
  | Lz4RawBlockStep
  | Lz4TokenStep
  | Lz4LiteralsStep
  | Lz4MatchStep
  | Lz4BlockChecksumStep
  | Lz4ContentChecksumStep
  | Lz4SkippableStep
  | OggPageStep
  | OpusHeadFieldStep
  | OpusTagsStep
  | VorbisIdentificationStep
  | VorbisCommentStep
  | VorbisSetupStep
  | VorbisCodebookStep
  | VorbisTimeDomainTransformStep
  | VorbisFloorConfigStep
  | VorbisResidueConfigStep
  | VorbisMappingStep
  | VorbisModeConfigStep
  | VorbisPacketStep
  | VorbisFloorReadStep
  | VorbisFloorStep
  | VorbisResidueStep
  | VorbisCouplingStep
  | VorbisSynthesisStep
  | VorbisSegmentStep
  | OggPacketStep
  | OpusTocStep
  | OpusFrameSizeStep
  | OpusPaddingStep
  | CeltEcStep
  | SilkEcStep
  | SilkEcInitStep
  | SilkFlagsStep
  | SilkGainStep
  | SilkTypeStep
  | SilkPitchStep
  | SilkLsfStep
  | SilkStereoStep
  | SilkPendingStep
  | SilkPulsesStep
  | SilkSynthesisStep
  | SilkAudioStep
  | CeltEcInitStep
  | CeltBandStep
  | CeltPvqStep
  | CeltSynthesisStep
  | CeltEnergyStep
  | CeltAllocationStep
  | CeltBoostStep
  | WebpSignatureStep
  | WebpChunkStep
  | WebpAlphaHeaderStep
  | WebpAnimStep
  | WebpAnmfStep
  | WebpFrameStep
  | Mp4BoxStep
  | Mp4FieldStep
  | MkvElementStep
  | AvcNalStep
  | AvcFieldStep
  | AvcMbStep
  | AvcCavlcStep
  | AvcCabacStep
  | AvcRowStep
  | Vp8UncompressedStep
  | Vp8FieldStep
  | Vp8MbStep
  | Vp8TokenStep
  | Vp8RowStep
  | Vp9UncompressedStep
  | Vp9FieldStep
  | Vp9PartitionStep
  | Vp9BlockStep
  | Vp9TokenStep
  | Vp9TileStep
  | Vp9RowStep
  | Av1ConfigStep
  | Av1SequenceStep
  | Av1ObuStep
  | Av1FrameHeaderStep
  | Av1SymbolStep
  | Av1PartitionStep
  | Av1BlockStep
  | Av1TokenStep
  | Av1TileStep
  | Av1RowStep
  | Av1ShowExistingStep
  | WebpHeaderFieldStep
  | WebpTransformStep
  | WebpColorCacheStep
  | WebpMetaPrefixStep
  | WebpSimpleCodeStep
  | WebpClLengthStep
  | WebpCodeLengthStep
  | WebpCodeLengthRepeatStep
  | WebpCodeTableStep
  | WebpPixelLiteralStep
  | WebpPixelCacheStep
  | WebpPixelCopyStep
  | WebpScanlineStep
  | Mp3Id3HeaderStep
  | Mp3Id3FrameStep
  | Mp3XingStep
  | Mp3FrameHeaderStep
  | Mp3SideInfoStep
  | Mp3ReservoirStep
  | Mp3CrcStep
  | Mp3ScfStep
  | Mp3HuffmanStep
  | Mp3Count1Step
  | Mp3GranuleStep
  | Mp3StereoStep
  | Mp3SynthesisStep
  | Mp3SegmentStep
  | AacConfigStep
  | AacAdtsHeaderStep
  | AacElementStep
  | AacIcsStep
  | AacSectionStep
  | AacScalefactorStep
  | AacSpectralStep
  | AacPulseStep
  | AacTnsStep
  | AacStereoStep
  | AacSynthesisStep
  | AacSegmentStep
  | DecodeErrorStep

/** Categories offered as timeline filters, in display order. */
/** Every step category's filter label, in display order. A Record
 *  keyed by StepCategory so the compiler REFUSES a missing entry —
 *  the timeline filter's enable-map is built from this list, and a
 *  missing category would silently hide all its steps from the UI
 *  (the vp8 categories' first cut did exactly that; StepInspector's
 *  label map caught its half, this list didn't have one).
 *  Object key order is the display order. */
const STEP_CATEGORY_LABELS: Record<StepCategory, string> = {
  gzipHeader: 'gzip header',
  gzipTrailer: 'gzip trailer',
  zipContainer: 'zip container',
  zstdContainer: 'zstd container',
  pngContainer: 'png container',
  lzmaHeader: 'lzma header',
  xzContainer: 'xz container',
  probability: 'model bits',
  flacContainer: 'flac container',
  bzContainer: 'bzip2 container',
  gifContainer: 'gif container',
  '7zContainer': '7z container',
  oggContainer: 'ogg container',
  vorbisContainer: 'vorbis container',
  vorbis: 'vorbis decode',
  celt: 'celt entropy coder',
  silk: 'silk decoder',
  jpegContainer: 'jpeg container',
  brContainer: 'brotli container',
  lz4Container: 'lz4 container',
  webpContainer: 'webp container',
  mp4Container: 'mp4 container',
  avifContainer: 'avif items',
  mkvContainer: 'mkv container',
  avcHeader: 'avc header',
  avc: 'avc macroblocks',
  vp8Header: 'vp8 header',
  vp8: 'vp8 decode',
  vp9Header: 'vp9 header',
  vp9: 'vp9 decode',
  av1Header: 'av1 header',
  av1: 'av1 decode',
  mp3Container: 'mp3 container',
  aacContainer: 'aac container',
  aac: 'aac decode',
  structure: 'structure',
  blockHeader: 'block headers',
  table: 'Huffman tables',
  token: 'tokens',
  literal: 'literals',
  sequence: 'sequences',
  error: 'errors',
}

/** The toggleable timeline-filter categories. */
export const STEP_CATEGORIES: readonly { id: StepCategory; label: string }[] = (
  Object.keys(STEP_CATEGORY_LABELS) as StepCategory[]
).map((id) => ({ id, label: STEP_CATEGORY_LABELS[id] }))

/** Steps that produce output bytes (used for output highlighting / jump-to-byte). */
export function stepOutputRange(step: DecodeStep): [number, number] | null {
  switch (step.type) {
    case 'deflate:token:literal':
      return [step.outputStart, step.outputStart + 1]
    case 'deflate:token:match':
      return [step.outputStart, step.outputStart + step.length]
    case 'deflate:stored-copy':
      return [step.outputStart, step.outputStart + step.length]
    case 'zip:stored-entry':
      return [step.outputStart, step.outputStart + step.length]
    case 'png:scanline':
      return [step.filteredStart, step.filteredEnd]
    case 'zstd:raw-block':
      return [step.outputStart, step.outputStart + step.length]
    case 'zstd:rle-block':
      return [step.outputStart, step.outputStart + step.count]
    case 'zstd:sequence':
      return [step.outputStart, step.outputStart + step.literalsLength + step.matchLength]
    case 'zstd:trailing-literals':
      return [step.outputStart, step.outputStart + step.length]
    case 'lzma:literal':
      return [step.outputStart, step.outputStart + 1]
    case 'lzma:match':
      return [step.outputStart, step.outputStart + step.length]
    case 'xz:filter-branch':
      return [step.outputStart, step.outputStart + step.bytes.length]
    case 'xz:filter-delta':
      return [step.outputStart, step.outputStart + step.bytes.length]
    case 'lzma2:uncompressed-chunk':
      return [step.outputStart, step.outputStart + step.length]
    case 'flac:sample':
      return [step.outputStart, step.outputEnd]
    case 'flac:constant':
      return [step.outputStart, step.outputEnd]
    case 'mp3:synthesis':
      // Int16 PCM written into the byte-oriented output stream.
      return [step.outputStart, step.outputStart + step.pcm.byteLength]
    case 'aac:synthesis':
      return [step.outputStart, step.outputStart + step.pcm.byteLength]
    case 'vorbis:synthesis':
      return [step.outputStart, step.outputStart + step.pcm.byteLength]
    case 'bz:bwt-row':
    case 'bz:bwt-inverse':
      // Intermediate (RLE1-encoded) stream — final output comes from the
      // bz:rle-* steps that follow.
      return null
    case 'bz:rle-run':
    case 'bz:rle-copy':
      return [step.outputStart, step.outputEnd]
    case 'bz:block-end':
      return step.outputEnd > step.outputStart ? [step.outputStart, step.outputEnd] : null
    case 'gif:code':
      return [step.decodeStart, step.decodeStart + step.pixels.length]
    case 'gif:eod':
      return step.pixelCount > 0 ? [0, step.pixelCount] : null
    case '7z:copy-chunk':
      return [step.outputStart, step.outputStart + step.bytes.length]
    case 'lz4:literals':
    case 'lz4:raw-block':
      return [step.outputStart, step.outputStart + step.length]
    case 'lz4:match':
      return [step.outputStart, step.outputStart + step.length]
    case 'br:literal':
      return [step.outputStart, step.outputStart + 1]
    case 'br:copy':
      return [step.outputStart, step.outputStart + step.length]
    case 'br:dictionary':
    case 'br:uncompressed':
      return [step.outputStart, step.outputEnd]
    case 'jpeg:dc':
    case 'jpeg:ac':
    case 'jpeg:refine-dc':
    case 'jpeg:refine-bit':
      return step.coefficientAt >= 0 ? [step.coefficientAt, step.coefficientAt + 2] : null
    case '7z:folder-end':
      return step.outputEnd > step.outputStart ? [step.outputStart, step.outputEnd] : null
    case 'webp:pixel:literal':
    case 'webp:pixel:cache':
      // One pixel = 4 output bytes (BGRA, little-endian ARGB).
      return step.outputStart !== undefined ? [step.outputStart, step.outputStart + 4] : null
    case 'webp:pixel:copy':
      return step.outputStart !== undefined ? [step.outputStart, step.outputStart + 4 * step.length] : null
    case 'webp:scanline':
      // The residual bytes the pixel steps already wrote (highlight only).
      return [step.residualStart, step.residualEnd]
    default:
      return null
  }
}
