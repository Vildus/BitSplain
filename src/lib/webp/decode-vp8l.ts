/**
 * The WebP lossless (VP8L) decoder: RIFF container walk, the VP8L image
 * header, the four reversible transforms, spatially-variant prefix codes
 * (meta-huffman entropy image), the color cache and the LZ77 pixel loop
 * with 2D distance mapping — every decision recorded as a timeline step.
 *
 * The bitstream is LSB-first like DEFLATE (canonical prefix codes read
 * MSB-of-code first), so the shared BitReader and HuffmanTable apply.
 *
 * Everything follows the WebP lossless bitstream specification
 * (developers.google.com/speed/webp, 2023-03-09 revision). The decoded
 * "output" is the entropy-decoded pixel stream of the MAIN image
 * (pre-transform residuals, BGRA per pixel — analogous to PNG's filtered
 * stream); the inverse transforms then rebuild the final image.
 */
import { BitReader } from '../bit-reader'
import { decodeVp8Keyframe, type Vp8KeyframeResult } from './vp8/mb-modes'
import { decodeAlphaChunk } from './vp8/alpha'
import { HuffmanTable } from '../huffman'
import type { DecodeStep, StepBitField, WebpCodeWhich, WebpImageRole, WebpTransformType } from '../steps'
import {
  CODE_LENGTH_CODE_ORDER,
  CODE_LENGTH_REPEAT_EXTRA_BITS,
  CODE_LENGTH_REPEAT_OFFSETS,
  CODE_WHICH_NAMES,
  DISTANCE_MAP,
  divRoundUp,
} from './constants'
import { paletteFromDeltas, type TransformRecord } from './transforms'

/** The color-cache hash multiplier (the spec's constant). */
const CACHE_HASH_MULTIPLIER = 0x1e35a7bd

export interface WebpTransformInfo extends TransformRecord {
  /** Transform read order in the bitstream (0-based). */
  index: number
}

export interface WebpMetaPrefixInfo {
  present: boolean
  prefixBits: number
  mapWidth: number
  mapHeight: number
  numGroups: number
  map?: Uint32Array
}

interface StreamResult {
  /** The image's entropy-decoded pixels (for sub-images: the map itself). */
  pixels: Uint32Array
  /** Transform records in bitstream read order (main image only). */
  transforms: WebpTransformInfo[]
  metaPrefix: WebpMetaPrefixInfo
  colorCacheBits: number
  /** The pixel loop's width — post-transform (packed, when color
   *  indexing bundles columns). The webp:pixel steps' x/y live in
   *  this space. */
  residualWidth: number
}

/** The ANIM chunk: the animation's background color and loop count. */
export interface WebpAnimInfo {
  /** RGBA (stored BGRA in the chunk). */
  background: [number, number, number, number]
  /** 0 = forever. */
  loopCount: number
}

/** One ANMF frame's container-level record (the image itself decodes
 *  lazily, GIF-style). */
export interface WebpAnimFrameEntry {
  index: number
  /** The subchunk region (after the 16-byte ANMF header). */
  byteStart: number
  byteEnd: number
  x: number
  y: number
  width: number
  height: number
  durationMs: number
  /** Disposal: fill the frame's rect with transparent after showing. */
  disposeBackground: boolean
  /** Blending: overwrite instead of alpha-blending with the canvas. */
  noBlend: boolean
  /** Whether the frame carries an alpha channel (ALPH, or VP8L's own
   *  alpha bit) — drives the compositor's key-frame rule. */
  hasAlpha: boolean
  format: 'lossy' | 'lossless'
  alph: { byteStart: number; byteEnd: number } | null
  image: { byteStart: number; byteEnd: number; fourCC: 'VP8 ' | 'VP8L' }
}

/** Peek a VP8L chunk's alpha_is_used header bit (the compositor's
 *  key-frame rule needs it at container level, before any decode). */
function peekVp8lAlphaBit(bytes: Uint8Array, chunkStart: number): boolean {
  // signature (8) + width (14) + height (14) then the alpha bit —
  // all LSB-first from the chunk's first bytes.
  let acc = 0
  let nbits = 0
  const bits: number[] = []
  for (let i = 0; i < 5; i++) {
    let b = bytes[chunkStart + i]!
    for (let j = 0; j < 8; j++) {
      bits.push(b & 1)
      b >>= 1
    }
  }
  void acc
  void nbits
  return bits[36] === 1
}

export interface WebpDecodeResult extends StreamResult {
  width: number
  height: number
  alphaIsUsed: boolean
  /** VP8L payload byte range in the file. */
  byteStart: number
  byteEnd: number
  /** The residual image's width (palette-packed when color-indexing). */
  residualWidth: number
  /** The lossy keyframe, when the file is a VP8 (lossy) WebP:
   *  fully decoded, pixels included. */
  vp8?: Vp8KeyframeResult
  /** The ALPH chunk's decoded W×H alpha plane (lossy WebP with
   *  alpha — composited into the pixels). */
  alphaPlane?: Uint8Array
  /** The animation, when the file is animated (the image fields are
   *  then empty — frames decode lazily, one model per open frame). */
  anim?: WebpAnimInfo
  /** The animation's frames (container-level records). */
  animFrames?: WebpAnimFrameEntry[]
  /** The alpha sub-image's pixel-loop width (packed, when its
   *  color-indexing bundles columns) — the space its webp:pixel
   *  steps' x/y live in. */
  alphaResidualWidth: number
  /** The alpha sub-image's reconstructed ARGB (green = the stored,
   *  pre-unfilter bytes) — the hover's prediction math input. */
  alphaArgb: Uint32Array
  /** The alpha sub-image's own transforms (the predictor map). */
  alphaTransforms: WebpTransformInfo[]
  /** The ALPH header's spatial filter id (0..3). */
  alphaFilter: number
  /** The bytes the spatial filter unfilters (the hover's filter-stage
   *  math). */
  alphaStored: Uint8Array
  /** The alpha stream's meta-prefix (its entropy image). */
  alphaMetaPrefix: WebpMetaPrefixInfo
  /** The alpha's PRE-transform residual stream — the residual and
   *  prediction views' input. */
  alphaResidualArgb: Uint32Array
  /** The composited RGBA when alpha was applied (else the keyframe's
   *  own pixels are the truth). */
  pixelsOverride?: Uint8Array
}

function readLe32(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0
}

function fourCC(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
}

/** LZ77 prefix-coded value → the numeric value (length / distance code). */
function prefixValue(
  reader: BitReader,
  prefixCode: number,
): { value: number; extraRaw: number; extraCount: number } {
  if (prefixCode < 4) return { value: prefixCode + 1, extraRaw: 0, extraCount: 0 }
  const extraBits = (prefixCode - 2) >> 1
  const offset = (2 + (prefixCode & 1)) << extraBits
  const extraRaw = reader.readBits(extraBits)
  return { value: offset + extraRaw + 1, extraRaw, extraCount: extraBits }
}

/** Distance code → scan-line distance + the (xi, yi) neighborhood offsets. */
function planeCodeToDistance(xsize: number, distCode: number): number {
  if (distCode > 120) return distCode - 120
  const [xi, yi] = DISTANCE_MAP[distCode - 1]!
  let dist = xi + yi * xsize
  if (dist < 1) dist = 1
  return dist
}

/**
 * Read one symbol through a prefix code. A single-leaf code (exactly one
 * symbol) consumes ZERO bits — solid-color images encode their pixels
 * entirely through this.
 */
function readSymbol(table: HuffmanTable, reader: BitReader): { symbol: number; len: number } {
  if (table.symbolCount === 1) {
    for (let s = 0; s < table.lengths.length; s++) {
      if (table.lengths[s]! > 0) return { symbol: s, len: 0 }
    }
  }
  const { symbol, codeLength } = table.decodeWithLength(reader)
  return { symbol, len: codeLength }
}

function tableLength(table: HuffmanTable): number {
  let max = 0
  for (let i = 1; i <= 15; i++) if (table.count[i]! > 0) max = i
  return max
}

/** Build + validate: codes must be complete, except the single leaf. */
function buildValidatedTable(lengths: number[], which: WebpCodeWhich): HuffmanTable {
  const table = HuffmanTable.fromLengths(lengths)
  if (!table.complete) {
    let singleLeaf = false
    if (table.symbolCount === 1) {
      for (const len of table.lengths) {
        if (len === 1) singleLeaf = true
        else if (len > 1) singleLeaf = false
      }
    }
    if (!singleLeaf) {
      throw new Error(`incomplete prefix code for ${CODE_WHICH_NAMES[which]} (not a full tree)`)
    }
  }
  return table
}

// ---------------------------------------------------------------------------
// Prefix code reading (spec section 6.2.1)
// ---------------------------------------------------------------------------

function* readHuffmanCode(
  reader: BitReader,
  alphabetSize: number,
  image: WebpImageRole,
  groupIndex: number,
  which: WebpCodeWhich,
): Generator<DecodeStep, HuffmanTable> {
  const bitStart = reader.bitPosition
  const simple = reader.readBit()
  let lengths: number[]

  if (simple) {
    // Simple code: 1 or 2 symbols, both code length 1.
    const numSymbols = (reader.readBits(1) + 1) as 1 | 2
    const is8Bit = reader.readBit() === 1
    const symbol0 = reader.readBits(is8Bit ? 8 : 1)
    let symbol1: number | undefined
    if (numSymbols === 2) symbol1 = reader.readBits(8)
    if (symbol0 >= alphabetSize || (symbol1 !== undefined && symbol1 >= alphabetSize)) {
      throw new Error(
        `simple prefix code symbol ${Math.max(symbol0, symbol1 ?? 0)} exceeds the ${CODE_WHICH_NAMES[which]} alphabet (${alphabetSize})`,
      )
    }
    yield {
      type: 'webp:simple-code',
      category: 'table',
      bitStart,
      bitEnd: reader.bitPosition,
      image,
      groupIndex,
      which,
      numSymbols,
      is8Bit,
      symbol0,
      symbol1,
      localFieldColors: true,
      bitFields: [
        { group: 'code-config', role: 'structure', bitStart, bitEnd: bitStart + 1, label: 'simple code flag (1)' },
        { group: 'code-config', role: 'structure', bitStart: bitStart + 1, bitEnd: bitStart + 2, label: `num symbols − 1 = ${numSymbols - 1}` },
        { group: 'code-config', role: 'structure', bitStart: bitStart + 2, bitEnd: bitStart + 3, label: is8Bit ? 'first symbol: 8 bits' : 'first symbol: 1 bit' },
        { group: 'symbols', role: 'code', bitStart: bitStart + 3, bitEnd: bitStart + 3 + (is8Bit ? 8 : 1), label: `symbol0 = ${symbol0}` },
        ...(symbol1 !== undefined
          ? [{ group: 'symbols', role: 'code' as const, bitStart: bitStart + 3 + (is8Bit ? 8 : 1), bitEnd: bitStart + 3 + (is8Bit ? 8 : 1) + 8, label: `symbol1 = ${symbol1}` }]
          : []),
      ] satisfies StepBitField[],
      description: `Simple ${CODE_WHICH_NAMES[which]} code: ${numSymbols} symbol${numSymbols === 1 ? '' : 's'} (${symbol0}${numSymbols === 2 ? `, ${symbol1}` : ''}), both length 1`,
    }
    lengths = new Array<number>(alphabetSize).fill(0)
    lengths[symbol0] = 1
    if (symbol1 !== undefined) lengths[symbol1] = 1
    const table = buildValidatedTable(lengths, which)
    yield {
      type: 'webp:code-table',
      category: 'table',
      bitStart,
      bitEnd: reader.bitPosition,
      image,
      groupIndex,
      which,
      table: table.toInfo(`${CODE_WHICH_NAMES[which]} (${alphabetSize})`),
      description: `${CODE_WHICH_NAMES[which]} code: ${table.symbolCount} symbol${table.symbolCount === 1 ? ' (single leaf — decoding it reads 0 bits)' : 's'}`,
    }
    return table
  }

  // Normal code: the code lengths are themselves prefix-coded.
  const numCodes = reader.readBits(4) + 4
  const clLengths = new Array<number>(19).fill(0)
  for (let i = 0; i < numCodes; i++) {
    const symbol = CODE_LENGTH_CODE_ORDER[i]!
    const value = reader.readBits(3)
    clLengths[symbol] = value
    yield {
      type: 'webp:cl-length',
      category: 'table',
      bitStart: reader.bitPosition - 3,
      bitEnd: reader.bitPosition,
      image,
      groupIndex,
      which,
      readIndex: i,
      symbol,
      value,
      description: `Code-length code for ${CODE_WHICH_NAMES[which]}: symbol ${symbol} gets length ${value}`,
    }
  }
  const clTable = buildValidatedTable(clLengths, which)

  // max_symbol: an explicit cap lets encoders truncate the length list.
  let maxSymbol: number
  let maxSymbolRead = false
  if (reader.readBit()) {
    const lengthNbits = 2 + 2 * reader.readBits(3)
    maxSymbol = 2 + reader.readBits(lengthNbits)
    if (maxSymbol > alphabetSize) {
      throw new Error(
        `max_symbol ${maxSymbol} exceeds the ${CODE_WHICH_NAMES[which]} alphabet (${alphabetSize})`,
      )
    }
    maxSymbolRead = true
  } else {
    maxSymbol = alphabetSize
  }

  const codeLengths = new Array<number>(alphabetSize).fill(0)
  let symbol = 0
  let prevCodeLen = 8 // the spec's default when code 16 comes first
  while (symbol < alphabetSize) {
    if (maxSymbol === 0) break
    maxSymbol--
    const read = readSymbol(clTable, reader)
    const stepBitStart = reader.bitPosition - read.len
    if (read.symbol < 16) {
      codeLengths[symbol] = read.symbol
      symbol++
      if (read.symbol !== 0) prevCodeLen = read.symbol
      yield {
        type: 'webp:code-length',
        category: 'table',
        bitStart: stepBitStart,
        bitEnd: reader.bitPosition,
        image,
        groupIndex,
        which,
        position: symbol - 1,
        symbol: read.symbol,
      }
    } else {
      const slot = read.symbol - 16
      const extraBits = CODE_LENGTH_REPEAT_EXTRA_BITS[slot]!
      const repeatOffset = CODE_LENGTH_REPEAT_OFFSETS[slot]!
      const extraBitsRaw = reader.readBits(extraBits)
      const repeat = repeatOffset + extraBitsRaw
      if (symbol + repeat > alphabetSize) {
        throw new Error(`code-length repeat ${read.symbol} overruns the alphabet`)
      }
      const value = read.symbol === 16 ? prevCodeLen : 0
      codeLengths.fill(value, symbol, symbol + repeat)
      yield {
        type: 'webp:code-length-repeat',
        category: 'table',
        bitStart: stepBitStart,
        bitEnd: reader.bitPosition,
        image,
        groupIndex,
        which,
        position: symbol,
        op: read.symbol as 16 | 17 | 18,
        repeat,
        extraBitsRaw,
        value,
      }
      symbol += repeat
    }
  }
  lengths = codeLengths

  const table = buildValidatedTable(lengths, which)
  yield {
    type: 'webp:code-table',
    category: 'table',
    bitStart,
    bitEnd: reader.bitPosition,
    image,
    groupIndex,
    which,
    table: table.toInfo(`${CODE_WHICH_NAMES[which]} (${alphabetSize})`),
    maxSymbol: maxSymbolRead ? maxSymbol : undefined,
    description: `${CODE_WHICH_NAMES[which]} code: ${table.symbolCount} symbols, max length ${tableLength(table)}`,
  }
  return table
}

// ---------------------------------------------------------------------------
// Image stream decoding (spec sections 5 + 6)
// ---------------------------------------------------------------------------

export function* decodeImageStream(
  reader: BitReader,
  xsize: number,
  ysize: number,
  isLevel0: boolean,
  image: WebpImageRole,
): Generator<DecodeStep, StreamResult> {
  // Transforms — only for the main (level-0) image.
  let curWidth = xsize
  const transforms: WebpTransformInfo[] = []
  if (isLevel0) {
    while (reader.readBit()) {
      const bitStart = reader.bitPosition - 1
      const typeCode = reader.readBits(2)
      const transformType: WebpTransformType =
        typeCode === 0
          ? 'predictor'
          : typeCode === 1
            ? 'cross-color'
            : typeCode === 2
              ? 'subtract-green'
              : 'color-indexing'
      const record: WebpTransformInfo = {
        type: transformType,
        index: transforms.length,
        widthOut: curWidth,
        widthIn: curWidth,
        bitStart,
        bitEnd: reader.bitPosition,
      }
      if (transformType === 'predictor' || transformType === 'cross-color') {
        const sizeBits = reader.readBits(3) + 2
        const mapWidth = divRoundUp(curWidth, 1 << sizeBits)
        const mapHeight = divRoundUp(ysize, 1 << sizeBits)
        yield {
          type: 'webp:transform',
          category: 'structure',
          bitStart,
          bitEnd: reader.bitPosition,
          index: record.index,
          transformType,
          sizeBits,
          localFieldColors: true,
          bitFields: [
            { group: 'transform', role: 'structure', bitStart, bitEnd: bitStart + 1, label: 'transform present' },
            { group: 'transform', role: 'structure', bitStart: bitStart + 1, bitEnd: bitStart + 3, label: `type = ${transformType}` },
            { group: 'transform', role: 'structure', bitStart: bitStart + 3, bitEnd: bitStart + 6, label: `block size 2^${sizeBits + 0} = ${1 << sizeBits} px` },
          ],
          description: `${transformType === 'predictor' ? 'Predictor' : 'Cross-color'} transform: ${1 << sizeBits}×${1 << sizeBits}-pixel blocks, a ${mapWidth}×${mapHeight} selection map follows`,
        }
        const sub = yield* decodeImageStream(
          reader,
          mapWidth,
          mapHeight,
          false,
          transformType === 'predictor' ? 'predictor' : 'color',
        )
        record.sizeBits = sizeBits
        record.mapWidth = mapWidth
        record.mapHeight = mapHeight
        record.map = sub.pixels
      } else if (transformType === 'color-indexing') {
        const colorTableSize = reader.readBits(8) + 1
        const widthBits =
          colorTableSize <= 2 ? 3 : colorTableSize <= 4 ? 2 : colorTableSize <= 16 ? 1 : 0
        record.colorTableSize = colorTableSize
        record.widthBits = widthBits
        record.widthIn = divRoundUp(curWidth, 1 << widthBits)
        yield {
          type: 'webp:transform',
          category: 'structure',
          bitStart,
          bitEnd: reader.bitPosition,
          index: record.index,
          transformType,
          colorTableSize,
          widthBits,
          localFieldColors: true,
          bitFields: [
            { group: 'transform', role: 'structure', bitStart, bitEnd: bitStart + 1, label: 'transform present' },
            { group: 'transform', role: 'structure', bitStart: bitStart + 1, bitEnd: bitStart + 3, label: 'type = color-indexing' },
            { group: 'transform', role: 'structure', bitStart: bitStart + 3, bitEnd: bitStart + 11, label: `palette size − 1 = ${colorTableSize - 1}` },
          ],
          description: `Color-indexing transform: ${colorTableSize}-entry palette${widthBits > 0 ? `, pixels bundled ${1 << widthBits} per green byte (${8 >> widthBits} bits each), width ${curWidth} → ${record.widthIn}` : ''}`,
        }
        const sub = yield* decodeImageStream(reader, colorTableSize, 1, false, 'palette')
        record.palette = paletteFromDeltas(sub.pixels)
        curWidth = record.widthIn
      } else {
        yield {
          type: 'webp:transform',
          category: 'structure',
          bitStart,
          bitEnd: reader.bitPosition,
          index: record.index,
          transformType,
          localFieldColors: true,
          bitFields: [
            { group: 'transform', role: 'structure', bitStart, bitEnd: bitStart + 1, label: 'transform present' },
            { group: 'transform', role: 'structure', bitStart: bitStart + 1, bitEnd: bitStart + 3, label: 'type = subtract-green (no data)' },
          ],
          description: 'Subtract-green transform: red −= green, blue −= green (no data)',
        }
      }
      record.bitEnd = reader.bitPosition
      transforms.push(record)
    }
  }

  // Color cache info (every image role).
  const cachePresent = reader.readBit() === 1
  let cacheBits = 0
  if (cachePresent) {
    cacheBits = reader.readBits(4)
    if (cacheBits < 1 || cacheBits > 11) {
      throw new Error(`invalid color cache size ${cacheBits} bits (1..11)`)
    }
  }
  yield {
    type: 'webp:color-cache',
    category: 'structure',
    bitStart: reader.bitPosition - (cachePresent ? 5 : 1),
    bitEnd: reader.bitPosition,
    image,
    present: cachePresent,
    bits: cachePresent ? cacheBits : undefined,
    localFieldColors: true,
    bitFields: cachePresent
      ? [
          { group: 'cache', role: 'structure', bitStart: reader.bitPosition - 5, bitEnd: reader.bitPosition - 4, label: 'color cache present' },
          { group: 'cache', role: 'structure', bitStart: reader.bitPosition - 4, bitEnd: reader.bitPosition, label: `cache bits = ${cacheBits} (${1 << cacheBits} entries)` },
        ]
      : [
          { group: 'cache', role: 'structure', bitStart: reader.bitPosition - 1, bitEnd: reader.bitPosition, label: 'color cache absent' },
        ],
    description: cachePresent
      ? `Color cache: ${1 << cacheBits} entries (${cacheBits} bits), index = (0x1e35a7bd × ARGB) >> ${32 - cacheBits}`
      : 'Color cache: off',
  }

  // Meta prefix (the entropy image) — main image only.
  let metaPrefix: WebpMetaPrefixInfo = {
    present: false,
    prefixBits: 0,
    mapWidth: 0,
    mapHeight: 0,
    numGroups: 1,
  }
  if (isLevel0) {
    const metaBitStart = reader.bitPosition
    if (reader.readBit()) {
      const prefixBits = reader.readBits(3) + 2
      const mapWidth = divRoundUp(curWidth, 1 << prefixBits)
      const mapHeight = divRoundUp(ysize, 1 << prefixBits)
      const sub = yield* decodeImageStream(reader, mapWidth, mapHeight, false, 'entropy')
      const map = sub.pixels
      let max = 0
      for (const px of map) max = Math.max(max, (px >>> 8) & 0xffff)
      metaPrefix = { present: true, prefixBits, mapWidth, mapHeight, numGroups: max + 1, map }
      yield {
        type: 'webp:meta-prefix',
        category: 'structure',
        bitStart: metaBitStart,
        bitEnd: reader.bitPosition,
        present: true,
        prefixBits,
        mapWidth,
        mapHeight,
        numGroups: metaPrefix.numGroups,
        localFieldColors: true,
        bitFields: [
          { group: 'meta', role: 'structure', bitStart: metaBitStart, bitEnd: metaBitStart + 1, label: 'meta prefix codes used' },
          { group: 'meta', role: 'structure', bitStart: metaBitStart + 1, bitEnd: metaBitStart + 4, label: `prefix bits = ${prefixBits} (${1 << prefixBits}-pixel blocks)` },
        ],
        description: `Meta prefix codes: a ${mapWidth}×${mapHeight} entropy image picks between ${metaPrefix.numGroups} prefix code groups per ${1 << prefixBits}×${1 << prefixBits} block`,
      }
    } else {
      yield {
        type: 'webp:meta-prefix',
        category: 'structure',
        bitStart: metaBitStart,
        bitEnd: reader.bitPosition,
        present: false,
        bitFields: [
          { group: 'meta', role: 'structure', bitStart: metaBitStart, bitEnd: metaBitStart + 1, label: 'one code group for the whole image' },
        ],
        description: 'Meta prefix codes: one group for the whole image',
      }
    }
  }

  // The prefix code groups: green (+lengths +cache), red, blue, alpha, dist.
  const greenAlphabet = 256 + 24 + (cachePresent ? 1 << cacheBits : 0)
  const numGroups = metaPrefix.present ? metaPrefix.numGroups : 1
  const groups: HuffmanTable[][] = []
  for (let g = 0; g < numGroups; g++) {
    const five: HuffmanTable[] = []
    for (const which of ['green', 'red', 'blue', 'alpha', 'dist'] as const) {
      const alphabetSize = which === 'green' ? greenAlphabet : which === 'dist' ? 40 : 256
      five.push(yield* readHuffmanCode(reader, alphabetSize, image, g, which))
    }
    groups.push(five)
  }

  const pixels = yield* decodeImageData(
    reader,
    curWidth,
    ysize,
    groups,
    metaPrefix.present ? metaPrefix.map : undefined,
    metaPrefix.prefixBits,
    cacheBits,
    image,
  )

  return { pixels, transforms, metaPrefix, colorCacheBits: cacheBits, residualWidth: curWidth }
}

function* decodeImageData(
  reader: BitReader,
  width: number,
  height: number,
  groups: HuffmanTable[][],
  entropyMap: Uint32Array | undefined,
  prefixBits: number,
  cacheBits: number,
  image: WebpImageRole,
): Generator<DecodeStep, Uint32Array> {
  const isMain = image === 'main'
  const total = width * height
  // No pixel cap — same position as PNG: the pixel loop emits one
  // step per ITERATION (a webp:pixel:copy covers a whole LZ77 copy,
  // a cache hit one pixel), so real-world step counts land far below
  // the pixel count, and the global guards (the 10 MiB input hard
  // cap, the dismissible uncompressed-output warning) bound the rest.
  const pixels = new Uint32Array(total)
  const cache = cacheBits > 0 ? new Uint32Array(1 << cacheBits) : null
  const insertCache = (argb: number) => {
    if (cache) cache[Math.imul(CACHE_HASH_MULTIPLIER, argb) >>> (32 - cacheBits)] = argb
  }

  const metaMapWidth = entropyMap ? divRoundUp(width, 1 << prefixBits) : 0
  const groupAt = (x: number, y: number): number => {
    if (!entropyMap) return 0
    const pos = (y >> prefixBits) * metaMapWidth + (x >> prefixBits)
    return (entropyMap[pos]! >>> 8) & 0xffff
  }

  // Scanline (row-completion) bookkeeping — main image only.
  let emittedRows = 0
  const rowFirstBit = new Array<number>(height).fill(-1)
  const noteRowStart = (fromPos: number, toPos: number, bitStart: number) => {
    const fromRow = Math.floor(fromPos / width)
    const toRow = Math.floor((toPos - 1) / width)
    for (let r = fromRow; r <= toRow; r++) {
      if (rowFirstBit[r] === -1) rowFirstBit[r] = bitStart
    }
  }
  function* emitCompletedRows(bitEnd: number): Generator<DecodeStep, void> {
    if (!isMain) return
    while (emittedRows < height && (emittedRows + 1) * width <= pos) {
      const r = emittedRows
      yield {
        type: 'webp:scanline',
        category: 'structure',
        bitStart: rowFirstBit[r] === -1 ? bitEnd : rowFirstBit[r],
        bitEnd,
        rowIndex: r,
        residualStart: r * width * 4,
        residualEnd: (r + 1) * width * 4,
      }
      emittedRows++
    }
  }

  let pos = 0
  while (pos < total) {
    const x = pos % width
    const y = Math.floor(pos / width)
    const groupIndex = groupAt(x, y)
    const group = groups[groupIndex]!
    const stepBitStart = reader.bitPosition

    const s = readSymbol(group[0]!, reader)
    if (s.symbol < 256) {
      // Literal pixel: green (already read), then red, blue, alpha.
      const red = readSymbol(group[1]!, reader)
      const blue = readSymbol(group[2]!, reader)
      const alpha = readSymbol(group[3]!, reader)
      const argb = (alpha.symbol << 24) | (red.symbol << 16) | (s.symbol << 8) | blue.symbol
      pixels[pos] = argb
      insertCache(argb)
      noteRowStart(pos, pos + 1, stepBitStart)
      const outStart = pos * 4
      pos++
      yield {
        type: 'webp:pixel:literal',
        category: 'literal',
        bitStart: stepBitStart,
        bitEnd: reader.bitPosition,
        image,
        groupIndex,
        x,
        y,
        green: s.symbol,
        red: red.symbol,
        blue: blue.symbol,
        alpha: alpha.symbol,
        greenLen: s.len,
        redLen: red.len,
        blueLen: blue.len,
        alphaLen: alpha.len,
        outputStart: isMain ? outStart : undefined,
      }
      yield* emitCompletedRows(reader.bitPosition)
    } else if (s.symbol < 256 + 24) {
      // LZ77 backward reference: length then distance, both prefix-coded.
      const lengthSymbol = s.symbol - 256
      const len = prefixValue(reader, lengthSymbol)
      const distRead = readSymbol(group[4]!, reader)
      const dist = prefixValue(reader, distRead.symbol)
      const distance = planeCodeToDistance(width, dist.value)
      const length = len.value
      if (pos + length > total) {
        throw new Error(
          `backward reference of ${length} pixels overruns the image (${total - pos} left)`,
        )
      }
      if (distance > pos) {
        throw new Error(`distance ${distance} reaches before the start of the image`)
      }
      // Copy pixel by pixel (self-overlapping copies repeat the pattern).
      const src = pos - distance
      for (let i = 0; i < length; i++) {
        const argb = pixels[src + i]!
        pixels[pos + i] = argb
        insertCache(argb)
      }
      noteRowStart(pos, pos + length, stepBitStart)
      const outStart = pos * 4
      pos += length
      yield {
        type: 'webp:pixel:copy',
        category: 'sequence',
        bitStart: stepBitStart,
        bitEnd: reader.bitPosition,
        image,
        groupIndex,
        x,
        y,
        lengthSymbol,
        lengthCodeLen: s.len,
        lengthExtraRaw: len.extraRaw,
        lengthExtraCount: len.extraCount,
        length,
        distSymbol: distRead.symbol,
        distCodeLen: distRead.len,
        distExtraRaw: dist.extraRaw,
        distExtraCount: dist.extraCount,
        distCode: dist.value,
        distance,
        outputStart: isMain ? outStart : undefined,
      }
      yield* emitCompletedRows(reader.bitPosition)
    } else {
      // Color cache hit.
      const cacheIndex = s.symbol - 256 - 24
      if (!cache) throw new Error('color cache code with no cache present')
      const argb = cache[cacheIndex]!
      pixels[pos] = argb
      insertCache(argb)
      noteRowStart(pos, pos + 1, stepBitStart)
      const outStart = pos * 4
      pos++
      yield {
        type: 'webp:pixel:cache',
        category: 'literal',
        bitStart: stepBitStart,
        bitEnd: reader.bitPosition,
        image,
        groupIndex,
        x,
        y,
        cacheIndex,
        argb,
        greenLen: s.len,
        outputStart: isMain ? outStart : undefined,
      }
      yield* emitCompletedRows(reader.bitPosition)
    }
  }

  return pixels
}

/** The animated container's result: no image — the frames decode
 *  lazily (GIF pattern), one model per open frame. */
function animatedResult(
  canvas: { width: number; height: number },
  anim: WebpAnimInfo,
  frames: WebpAnimFrameEntry[],
): WebpDecodeResult {
  return {
    width: canvas.width,
    height: canvas.height,
    alphaIsUsed: false,
    byteStart: 0,
    byteEnd: 0,
    residualWidth: 0,
    pixels: new Uint32Array(0),
    transforms: [],
    metaPrefix: { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
    colorCacheBits: 0,
    anim,
    animFrames: frames,
    alphaArgb: new Uint32Array(0),
    alphaTransforms: [],
    alphaFilter: 0,
    alphaStored: new Uint8Array(0),
    alphaMetaPrefix: { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
    alphaResidualArgb: new Uint32Array(0),
    alphaResidualWidth: 0,
  }
}

// ---------------------------------------------------------------------------
// The file-level generator: RIFF walk + VP8L header + main image
// ---------------------------------------------------------------------------

export function* decodeWebpSteps(bytes: Uint8Array): Generator<DecodeStep, WebpDecodeResult> {
  if (bytes.length < 12) throw new Error('file too small for a RIFF header')
  if (fourCC(bytes, 0) !== 'RIFF') throw new Error('not a RIFF file')
  const riffSize = readLe32(bytes, 4)
  if (fourCC(bytes, 8) !== 'WEBP') throw new Error('not a WebP file (RIFF form type is not WEBP)')
  yield {
    type: 'webp:signature',
    category: 'webpContainer',
    bitStart: 0,
    bitEnd: 96,
    riffSize,
    description: `RIFF ${riffSize.toLocaleString()} B — a WebP container`,
  }

  // Walk the chunks, looking for the VP8L payload (lossless) or the
  // VP8 payload (lossy — the frame header decodes; the macroblocks
  // come in later stages).
  let at = 12
  let vp8l: { byteStart: number; byteEnd: number } | null = null
  let vp8Keyframe: Vp8KeyframeResult | null = null
  // The VP8X canvas (ALPH's dimensions come from it — the alpha
  // chunk sits BEFORE the VP8 chunk in the file).
  let canvas: { width: number; height: number } | null = null
  let alphaPlane: Uint8Array | undefined
  let alphaResidualWidth = 0
  let alphaArgb: Uint32Array = new Uint32Array(0)
  let alphaTransforms: WebpTransformInfo[] = []
  let alphaFilter = 0
  let alphaStored: Uint8Array = new Uint8Array(0)
  let alphaMetaPrefix: WebpMetaPrefixInfo = {
    present: false,
    prefixBits: 0,
    mapWidth: 0,
    mapHeight: 0,
    numGroups: 1,
  }
  let alphaResidualArgb: Uint32Array = new Uint32Array(0)
  // The animation (ANIM + ANMF frames), when VP8X says so.
  let animation = false
  let anim: WebpAnimInfo | null = null
  const frames: WebpAnimFrameEntry[] = []
  while (at + 8 <= bytes.length) {
    const cc = fourCC(bytes, at)
    const size = readLe32(bytes, at + 4)
    const payloadStart = at + 8
    const payloadEnd = payloadStart + size
    if (payloadEnd > bytes.length) {
      throw new Error(`chunk ${cc} at byte ${at} overruns the file`)
    }
    const padded = size % 2 === 1
    if (cc === 'VP8L') {
      yield {
        type: 'webp:chunk',
        category: 'webpContainer',
        bitStart: at * 8,
        bitEnd: payloadStart * 8,
        fourCC: cc,
        size,
        byteStart: payloadStart,
        padded,
        description: `Chunk VP8L: ${size.toLocaleString()} B of lossless bitstream — decoded below`,
      }
      vp8l = { byteStart: payloadStart, byteEnd: payloadEnd }
      break
    }
    if (cc === 'VP8 ') {
      yield {
        type: 'webp:chunk',
        category: 'webpContainer',
        bitStart: at * 8,
        bitEnd: payloadStart * 8,
        fourCC: cc,
        size,
        byteStart: payloadStart,
        padded,
        description: `Chunk VP8: ${size.toLocaleString()} B of lossy (VP8 keyframe) bitstream — fully decoded below`,
      }
      // The full keyframe decode: frame header, macroblock modes,
      // coefficient tokens, reconstruction (prediction + transforms +
      // the loop filter) and the RGBA pixels.
      vp8Keyframe = yield* decodeVp8Keyframe(bytes, payloadStart, payloadEnd)
      at = payloadEnd + (padded ? 1 : 0)
      continue
    }
    if (cc === 'VP8X') {
      if (size < 10) throw new Error(`VP8X chunk too small (${size} B, need 10)`)
      const flags = bytes[payloadStart]!
      const canvasW = (bytes[payloadStart + 4]! | (bytes[payloadStart + 5]! << 8) | (bytes[payloadStart + 6]! << 16)) + 1
      const canvasH = (bytes[payloadStart + 7]! | (bytes[payloadStart + 8]! << 8) | (bytes[payloadStart + 9]! << 16)) + 1
      canvas = { width: canvasW, height: canvasH }
      animation = (flags & 0x02) !== 0
      const flag = (mask: number, name: string): string =>
        flags & mask ? `${name} ✓` : name
      yield {
        type: 'webp:chunk',
        category: 'webpContainer',
        bitStart: at * 8,
        bitEnd: payloadStart * 8,
        fourCC: cc,
        size,
        byteStart: payloadStart,
        padded,
        description:
          `Chunk VP8X (extended format): a ${canvasW}×${canvasH} canvas` +
          (flags & 0x10 ? ' with an alpha channel' : '') +
          (flags & 0x02 ? ', animated' : '') +
          (flags & 0x20 ? ', ICC profile' : '') +
          (flags & 0x08 ? ', EXIF metadata' : '') +
          (flags & 0x04 ? ', XMP metadata' : ''),
      }
      yield {
        type: 'webp:header-field',
        category: 'webpContainer',
        bitStart: payloadStart * 8,
        bitEnd: (payloadStart + 1) * 8,
        field: 'vp8x-flags',
        raw: [flags],
        value: flags,
        meaning: `flags: ${flag(0x02, 'animation')}, ${flag(0x04, 'XMP')}, ${flag(0x08, 'EXIF')}, ${flag(0x10, 'alpha')}, ${flag(0x20, 'ICC')}`,
        description: `VP8X flags byte: 0x${flags.toString(16).padStart(2, '0')}`,
      }
      yield {
        type: 'webp:header-field',
        category: 'webpContainer',
        bitStart: (payloadStart + 4) * 8,
        bitEnd: (payloadStart + 10) * 8,
        field: 'canvas-size',
        value: canvasW,
        meaning: `the canvas is ${canvasW}×${canvasH} pixels`,
        description: `Canvas size: ${canvasW}×${canvasH} (two 24-bit values, each +1)`,
      }
      at = payloadEnd + (padded ? 1 : 0)
      continue
    }
    if (cc === 'ALPH') {
      yield {
        type: 'webp:chunk',
        category: 'webpContainer',
        bitStart: at * 8,
        bitEnd: payloadStart * 8,
        fourCC: cc,
        size,
        byteStart: payloadStart,
        padded,
        description: `Chunk ALPH: ${size.toLocaleString()} B of alpha bitstream — decoded below (file order: the alpha bytes come before the VP8 image)`,
      }
      if (!canvas) {
        throw new Error('an ALPH chunk without a VP8X header (alpha requires the extended format)')
      }
      if (vp8l) {
        throw new Error('an ALPH chunk in a lossless file (alpha for VP8L lives in the pixel stream itself)')
      }
      const decoded = yield* decodeAlphaChunk(
        bytes,
        payloadStart,
        payloadEnd,
        canvas.width,
        canvas.height,
      )
      alphaPlane = decoded.plane
      alphaResidualWidth = decoded.residualWidth
      alphaArgb = decoded.argb
      alphaTransforms = decoded.transforms
      alphaFilter = decoded.filter
      alphaStored = decoded.stored
      alphaMetaPrefix = decoded.metaPrefix
      alphaResidualArgb = decoded.residualArgb
      at = payloadEnd + (padded ? 1 : 0)
      continue
    }
    if (cc === 'ANIM' && animation) {
      if (size < 6) throw new Error(`ANIM chunk too small (${size} B, need 6)`)
      const bg = bytes[payloadStart]!
      const bgR = bytes[payloadStart + 1]!
      const bgG = bytes[payloadStart + 2]!
      const bgB = bytes[payloadStart + 3]!
      const loopCount = bytes[payloadStart + 4]! | (bytes[payloadStart + 5]! << 8)
      anim = { background: [bgR, bgG, bgB, bg], loopCount }
      yield {
        type: 'webp:chunk',
        category: 'webpContainer',
        bitStart: at * 8,
        bitEnd: payloadStart * 8,
        fourCC: cc,
        size,
        byteStart: payloadStart,
        padded,
        description: `Chunk ANIM: the animation's background color and loop count`,
      }
      yield {
        type: 'webp:anim',
        category: 'webpContainer',
        bitStart: payloadStart * 8,
        bitEnd: (payloadStart + 6) * 8,
        background: [bgR, bgG, bgB, bg],
        loopCount,
        bitFields: [
          { group: 'anim', role: 'structure', bitStart: payloadStart * 8, bitEnd: (payloadStart + 1) * 8, label: `background alpha ${bg}` },
          { group: 'anim', role: 'structure', bitStart: (payloadStart + 1) * 8, bitEnd: (payloadStart + 4) * 8, label: `background color (${bgR},${bgG},${bgB})` },
          { group: 'anim', role: 'structure', bitStart: (payloadStart + 4) * 8, bitEnd: (payloadStart + 6) * 8, label: `loop ${loopCount === 0 ? 'forever' : `${loopCount}×`}` },
        ],
        description:
          `ANIM: background rgba(${bgR},${bgG},${bgB},${bg}) (stored BGRA), loop ` +
          (loopCount === 0 ? 'forever' : `${loopCount}×`) +
          ` — ${frames.length === 0 ? '' : 'NOTE: appears after frames'}the frames follow as ANMF chunks`,
      }
      at = payloadEnd + (padded ? 1 : 0)
      continue
    }
    if (cc === 'ANMF') {
      if (!animation) {
        throw new Error('an ANMF chunk without the VP8X animation flag')
      }
      if (!canvas) {
        throw new Error('an ANMF chunk without a VP8X header (animation requires the extended format)')
      }
      if (size < 16) throw new Error(`ANMF chunk too small (${size} B, need 16)`)
      const read24 = (o: number): number =>
        bytes[payloadStart + o]! | (bytes[payloadStart + o + 1]! << 8) | (bytes[payloadStart + o + 2]! << 16)
      const x = read24(0) * 2
      const y = read24(3) * 2
      const width = read24(6) + 1
      const height = read24(9) + 1
      const durationMs = read24(12)
      const flagBits = bytes[payloadStart + 15]!
      const disposeBackground = (flagBits & 1) !== 0
      const noBlend = (flagBits & 2) !== 0
      if (x + width > canvas.width || y + height > canvas.height) {
        throw new Error(
          `ANMF frame ${frames.length} (${width}×${height} at ${x},${y}) exceeds the canvas (${canvas.width}×${canvas.height})`,
        )
      }
      yield {
        type: 'webp:chunk',
        category: 'webpContainer',
        bitStart: at * 8,
        bitEnd: payloadStart * 8,
        fourCC: cc,
        size,
        byteStart: payloadStart,
        padded,
        description: `Chunk ANMF: frame ${frames.length} — ${width}×${height} at (${x},${y}), ${durationMs} ms — decoded when the frame opens`,
      }
      yield {
        type: 'webp:anmf',
        category: 'webpContainer',
        bitStart: payloadStart * 8,
        bitEnd: (payloadStart + 16) * 8,
        frameIndex: frames.length,
        x,
        y,
        width,
        height,
        durationMs,
        disposeBackground,
        noBlend,
        bitFields: [
          { group: 'anmf', role: 'structure', bitStart: payloadStart * 8, bitEnd: (payloadStart + 3) * 8, label: `frame X ${x} (value×2)` },
          { group: 'anmf', role: 'structure', bitStart: (payloadStart + 3) * 8, bitEnd: (payloadStart + 6) * 8, label: `frame Y ${y} (value×2)` },
          { group: 'anmf', role: 'structure', bitStart: (payloadStart + 6) * 8, bitEnd: (payloadStart + 9) * 8, label: `width ${width} (value+1)` },
          { group: 'anmf', role: 'structure', bitStart: (payloadStart + 9) * 8, bitEnd: (payloadStart + 12) * 8, label: `height ${height} (value+1)` },
          { group: 'anmf', role: 'structure', bitStart: (payloadStart + 12) * 8, bitEnd: (payloadStart + 15) * 8, label: `duration ${durationMs} ms` },
          { group: 'anmf', role: 'structure', bitStart: (payloadStart + 15) * 8, bitEnd: (payloadStart + 16) * 8, label: disposeBackground ? 'dispose to background' : 'keep after showing' },
        ],
        description:
          `Frame ${frames.length} header: ${width}×${height} at (${x},${y}), ${durationMs} ms — ` +
          `${noBlend ? 'no blending (overwrite the canvas)' : 'alpha blending'}, ` +
          `${disposeBackground ? 'disposed to background after showing' : 'kept after showing'}`,
      }
      // The frame's subchunks: an optional ALPH, then exactly one
      // VP8 (lossy) or VP8L (lossless) image.
      const frameIndex = frames.length
      let alph: { byteStart: number; byteEnd: number } | null = null
      let image: { byteStart: number; byteEnd: number; fourCC: 'VP8 ' | 'VP8L' } | null = null
      let sub = payloadStart + 16
      while (sub + 8 <= payloadEnd) {
        const subCC = fourCC(bytes, sub)
        const subSize = readLe32(bytes, sub + 4)
        const subStart = sub + 8
        const subEnd = subStart + subSize
        if (subEnd > payloadEnd) throw new Error(`frame ${frameIndex}'s ${subCC} subchunk overruns the ANMF chunk`)
        if (subCC === 'ALPH' && !alph && !image) {
          alph = { byteStart: subStart, byteEnd: subEnd }
        } else if ((subCC === 'VP8 ' || subCC === 'VP8L') && !image) {
          image = { byteStart: subStart, byteEnd: subEnd, fourCC: subCC }
        } else {
          throw new Error(
            `frame ${frameIndex} contains an unexpected ${subCC} subchunk (frames carry one optional ALPH then one VP8/VP8L)`,
          )
        }
        yield {
          type: 'webp:chunk',
          category: 'webpContainer',
          bitStart: sub * 8,
          bitEnd: subStart * 8,
          fourCC: subCC,
          size: subSize,
          byteStart: subStart,
          padded: subSize % 2 === 1,
          description: `Frame ${frameIndex}'s ${subCC}: ${subSize.toLocaleString()} B of bitstream — decoded when the frame opens`,
        }
        sub = subEnd + (subSize % 2 === 1 ? 1 : 0)
      }
      if (!image) throw new Error(`frame ${frameIndex} has no VP8/VP8L image chunk`)
      if (alph && image.fourCC === 'VP8L') {
        throw new Error(`frame ${frameIndex} combines ALPH with a lossless VP8L image (VP8L carries its own alpha)`)
      }
      frames.push({
        index: frameIndex,
        byteStart: payloadStart + 16,
        byteEnd: payloadEnd,
        x,
        y,
        width,
        height,
        durationMs,
        disposeBackground,
        noBlend,
        hasAlpha: !!alph || (image.fourCC === 'VP8L' ? peekVp8lAlphaBit(bytes, image.byteStart) : false),
        format: image.fourCC === 'VP8L' ? 'lossless' : 'lossy',
        alph,
        image,
      })
      at = payloadEnd + (padded ? 1 : 0)
      continue
    }
    yield {
      type: 'webp:chunk',
      category: 'webpContainer',
      bitStart: at * 8,
      bitEnd: payloadStart * 8,
      fourCC: cc,
      size,
      byteStart: payloadStart,
      padded,
      description: `Chunk ${cc}: ${size.toLocaleString()} B — skipped`,
    }
    at = payloadEnd + (padded ? 1 : 0)
  }
  if (animation) {
    return animatedResult(canvas!, anim!, frames)
  }
  if (!vp8l) {
    if (vp8Keyframe) {
      // A lossy keyframe decoded fully — the ALPH alpha (decoded at
      // its file position, before the VP8 chunk) composites into the
      // RGBA.
      const kf = vp8Keyframe
      let pixels = kf.pixels
      let alphaIsUsed = false
      if (alphaPlane) {
        if (canvas && (canvas.width !== kf.header.width || canvas.height !== kf.header.height)) {
          throw new Error(
            `the VP8X canvas (${canvas.width}×${canvas.height}) differs from the VP8 frame ` +
              `(${kf.header.width}×${kf.header.height}) — a still image's frame must fill its canvas`,
          )
        }
        pixels = kf.pixels.slice()
        for (let i = 0; i < alphaPlane.length; i++) {
          pixels[i * 4 + 3] = alphaPlane[i]!
          if (alphaPlane[i]! !== 255) alphaIsUsed = true
        }
      }
      return {
        width: kf.header.width,
        height: kf.header.height,
        alphaIsUsed,
        byteStart: 0,
        byteEnd: 0,
        residualWidth: kf.header.width,
        pixels: new Uint32Array(0),
        transforms: [],
        metaPrefix: { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
        colorCacheBits: 0,
        vp8: kf,
        alphaPlane,
        alphaResidualWidth,
        alphaArgb,
        alphaTransforms,
        alphaFilter,
        alphaStored,
        alphaMetaPrefix,
        alphaResidualArgb,
        ...(pixels !== kf.pixels ? { pixelsOverride: pixels } : {}),
      }
    }
    throw new Error('no VP8L chunk found (animated / metadata-only WebP?)')
  }

  return yield* decodeVp8lImage(bytes, vp8l.byteStart, vp8l.byteEnd)
}

/** Decode one VP8L image chunk (header + the main stream) — shared by
 *  the still walk and the animation frames. */
export function* decodeVp8lImage(
  bytes: Uint8Array,
  byteStart: number,
  byteEnd: number,
): Generator<DecodeStep, WebpDecodeResult> {
  // VP8L image header.
  const reader = new BitReader(bytes, byteStart * 8, byteEnd * 8)
  const sigStart = reader.bitPosition
  const signature = reader.readBits(8)
  if (signature !== 0x2f) {
    throw new Error(`bad VP8L signature 0x${signature.toString(16)} (expected 0x2f)`)
  }
  yield {
    type: 'webp:header-field',
    category: 'webpContainer',
    bitStart: sigStart,
    bitEnd: reader.bitPosition,
    field: 'vp8l-signature',
    raw: [signature],
    value: signature,
    meaning: '0x2f marks a lossless VP8L bitstream',
    description: 'VP8L signature: 0x2f',
  }
  const width = reader.readBits(14) + 1
  yield {
    type: 'webp:header-field',
    category: 'webpContainer',
    bitStart: reader.bitPosition - 14,
    bitEnd: reader.bitPosition,
    field: 'width',
    value: width,
    meaning: `${width} pixels wide`,
    description: `Image width: ${width} (14-bit value + 1)`,
  }
  const height = reader.readBits(14) + 1
  yield {
    type: 'webp:header-field',
    category: 'webpContainer',
    bitStart: reader.bitPosition - 14,
    bitEnd: reader.bitPosition,
    field: 'height',
    value: height,
    meaning: `${height} pixels tall`,
    description: `Image height: ${height} (14-bit value + 1)`,
  }
  const alphaIsUsed = reader.readBit() === 1
  yield {
    type: 'webp:header-field',
    category: 'webpContainer',
    bitStart: reader.bitPosition - 1,
    bitEnd: reader.bitPosition,
    field: 'alpha',
    value: alphaIsUsed,
    meaning: alphaIsUsed ? 'some pixel has alpha ≠ 255' : 'all pixels are opaque',
    description: `alpha_is_used: ${alphaIsUsed ? 1 : 0}`,
  }
  const version = reader.readBits(3)
  if (version !== 0) throw new Error(`unsupported VP8L version ${version} (must be 0)`)
  yield {
    type: 'webp:header-field',
    category: 'webpContainer',
    bitStart: reader.bitPosition - 3,
    bitEnd: reader.bitPosition,
    field: 'version',
    raw: [version],
    value: version,
    meaning: 'must be 0',
    description: 'Version: 0',
  }

  // The main image stream (transforms + entropy-coded pixels).
  const stream = yield* decodeImageStream(reader, width, height, true, 'main')
  const packedWidth = stream.transforms.reduce(
    (w, t) => (t.type === 'color-indexing' ? t.widthIn : w),
    width,
  )

  return {
    width,
    height,
    alphaIsUsed,
    byteStart,
    byteEnd,
    transforms: stream.transforms,
    metaPrefix: stream.metaPrefix,
    colorCacheBits: stream.colorCacheBits,
    pixels: stream.pixels,
    alphaResidualWidth: 0,
    alphaArgb: new Uint32Array(0),
    alphaTransforms: [],
    alphaFilter: 0,
    alphaStored: new Uint8Array(0),
    alphaMetaPrefix: {
      present: false,
      prefixBits: 0,
      mapWidth: 0,
      mapHeight: 0,
      numGroups: 1,
    },
    alphaResidualArgb: new Uint32Array(0),
    residualWidth: packedWidth,
  }
}
