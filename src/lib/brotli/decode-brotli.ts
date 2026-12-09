/**
 * The Brotli decoder (RFC 7932): WBITS header, meta-blocks with block
 * switching + context maps + Huffman tree groups, context-modeled
 * literals, insert-and-copy commands with the distance ring buffer,
 * and the static dictionary with word transforms.
 *
 * Bit order: integers LSB-first, Huffman codes MSB-first — matching the
 * reference bit reader. Every read is a step.
 */
import type { DecodeStep } from '../steps'
import { BitReader } from '../bit-reader'
import { readHuffmanCode, readHuffmanSymbol, type BrotliHuffmanCode } from './huffman'
import {
  BLOCK_LENGTH_PREFIX_RANGES,
  CMD_LUT,
  CONTEXT_LOOKUP,
  DICT_OFFSETS,
  DICT_SIZE_BITS,
  TRANSFORMS,
} from './tables'
import { brotliDictionary, transformDictionaryWord } from './dictionary'

const NUM_LITERAL_SYMBOLS = 256
const NUM_COMMAND_SYMBOLS = 704
const NUM_BLOCK_LEN_SYMBOLS = 26
const NUM_DISTANCE_SHORT_CODES = 16
const LITERAL_CONTEXT_BITS = 6
const DISTANCE_CONTEXT_BITS = 2
const MIN_DICT_WORD_LENGTH = 4
const MAX_DICT_WORD_LENGTH = 24

const CATEGORY_NAMES = ['literal', 'insert-copy', 'distance']

export interface BrotliMetablockInfo {
  index: number
  isLast: boolean
  isEmpty: boolean
  isUncompressed: boolean
  isMetadata: boolean
  dataLength: number
  byteStart: number
  byteEnd: number
}

export interface BrotliDecodeResult {
  windowBits: number
  metablocks: BrotliMetablockInfo[]
  output: Uint8Array
}

/** Decodes a number in [0..255] (RFC 7932 9.1: 1-11 bits). */
function readVarLenUint8(reader: BitReader): number {
  if (reader.readBit() === 0) return 0
  const n = reader.readBits(3)
  if (n === 0) return 1
  return (1 << n) + reader.readBits(n)
}

/** Read a block length: symbol + extra bits through the prefix ranges. */
function readBlockLength(code: BrotliHuffmanCode, reader: BitReader): number {
  const { symbol } = readHuffmanSymbol(code, () => reader.readBit())
  const range = BLOCK_LENGTH_PREFIX_RANGES[symbol]!
  return range.offset + (range.nbits > 0 ? reader.readBits(range.nbits) : 0)
}

/** Context id from the previous two bytes + mode (RFC 7932 7.1). */
function contextId(p1: number, p2: number, mode: number): number {
  const lut = CONTEXT_LOOKUP.subarray(mode << 9)
  return lut[p1]! | lut[256 + p2]!
}

/** The distance alphabet size for NPOSTFIX/NDIRECT (constants.h). */
function distanceAlphabetSize(npostfix: number, ndirect: number, maxBits: number): number {
  return NUM_DISTANCE_SHORT_CODES + ndirect + (maxBits << (npostfix + 1))
}

/** The NPOSTFIX/NDIRECT distance LUT: extra bits + base offset per code. */
export function distanceLut(npostfix: number, ndirect: number, alphabetSize: number) {
  const extraBits = new Uint8Array(alphabetSize)
  const offsets = new Int32Array(alphabetSize)
  let i = NUM_DISTANCE_SHORT_CODES
  for (let j = 0; j < ndirect; j++) {
    offsets[i] = j + 1
    i++
  }
  const postfix = 1 << npostfix
  let bits = 1
  let half = 0
  while (i < alphabetSize) {
    const base = ndirect + ((((2 + half) << bits) - 4) << npostfix) + 1
    for (let j = 0; j < postfix; j++) {
      extraBits[i] = bits
      offsets[i] = base + j
      i++
    }
    bits += half
    half ^= 1
  }
  return { extraBits, offsets }
}

/** Decode a whole .br stream, yielding a step per read. */
export function* decodeBrotliSteps(bytes: Uint8Array): Generator<DecodeStep, BrotliDecodeResult> {
  const reader = new BitReader(bytes)
  const bit = () => reader.bitPosition

  // ---- WBITS (RFC 7932 9.1) ----
  let windowBits: number
  {
    const wbitsStart = bit()
    if (reader.readBit() === 0) {
      windowBits = 16
    } else {
      const n = reader.readBits(3)
      if (n !== 0) {
        windowBits = 17 + n
      } else {
        const m = reader.readBits(3)
        if (m === 1) throw new Error('large-window Brotli is not supported')
        if (m === 0) throw new Error('invalid WBITS (reserved value 0)')
        windowBits = 8 + m
      }
    }
    yield {
      type: 'br:wbits',
      category: 'brContainer',
      bitStart: wbitsStart,
      bitEnd: bit(),
      windowBits,
      description: `WBITS: ${windowBits}-bit window (${(1 << windowBits).toLocaleString()} B of history)`,
    }
  }

  const out: number[] = []
  const metablocks: BrotliMetablockInfo[] = []
  // RFC 7932 9.1: the maximum backward distance is 2^WBITS − 16
  // (BROTLI_WINDOW_GAP), not the full window.
  const maxBackwardDistance = (1 << windowBits) - 16

  // Ring buffer + block-switching state persist across meta-blocks.
  const distRb = [16, 15, 11, 4]
  let distRbIdx = 0
  // Ring of the last two block types per category [prev, current],
  // initialized once per stream (state.c) and carried across
  // meta-blocks.
  const blockTypeRb: [number, number][] = [
    [1, 0],
    [1, 0],
    [1, 0],
  ]
  // Per-meta-block block-switch state (hoisted so switchBlock can see
  // them; re-initialized at the top of each meta-block header).
  let numBlockTypes = [1, 1, 1]
  let blockTypeCodes: (BrotliHuffmanCode | null)[] = [null, null, null]
  let blockLenCodes: (BrotliHuffmanCode | null)[] = [null, null, null]
  let blockLength = [0, 0, 0]
  let blockIndex = 0

  metablockLoop: while (true) {
    const headerStartBit = bit()
    const isLast = reader.readBit() === 1
    let isEmpty = false
    let isUncompressed = false
    let isMetadata = false
    let dataLength = 0

    if (isLast) {
      isEmpty = reader.readBit() === 1
      if (isEmpty) {
        const mb: BrotliMetablockInfo = {
          index: metablocks.length,
          isLast,
          isEmpty,
          isUncompressed: false,
          isMetadata: false,
          dataLength: 0,
          byteStart: Math.floor(headerStartBit / 8),
          byteEnd: Math.ceil(bit() / 8),
        }
        metablocks.push(mb)
        yield {
          type: 'br:metablock',
          category: 'brContainer',
          bitStart: headerStartBit,
          bitEnd: bit(),
          blockIndex: mb.index,
          isLast,
          isEmpty,
          isUncompressed: false,
          isMetadata: false,
          dataLength: 0,
          description: `Last (empty) meta-block — the stream is complete`,
        }
        break metablockLoop
      }
    }

    const nibbles = reader.readBits(2)
    if (nibbles === 3) {
      // Metadata meta-block.
      isMetadata = true
      if (reader.readBit() !== 0) throw new Error('reserved bit in a metadata header must be 0')
      const metaNibbles = reader.readBits(2)
      if (metaNibbles !== 0) {
        for (let i = 0; i < metaNibbles; i++) {
          const b = reader.readBits(8)
          if (i + 1 === metaNibbles && metaNibbles > 1 && b === 0) {
            throw new Error('empty metadata length nibble')
          }
          dataLength |= b << (i * 8)
        }
        dataLength++
      }
    } else {
      const sizeNibbles = nibbles + 4
      for (let i = 0; i < sizeNibbles; i++) {
        const b = reader.readBits(4)
        if (i + 1 === sizeNibbles && sizeNibbles > 4 && b === 0) {
          throw new Error('MLEN nibble is zero (exuberant length)')
        }
        dataLength |= b << (i * 4)
      }
      dataLength++
      if (!isLast) isUncompressed = reader.readBit() === 1
    }

    blockIndex = metablocks.length
    const mb: BrotliMetablockInfo = {
      index: blockIndex,
      isLast,
      isEmpty: false,
      isUncompressed,
      isMetadata,
      dataLength,
      byteStart: Math.floor(headerStartBit / 8),
      byteEnd: bytes.length,
    }

    yield {
      type: 'br:metablock',
      category: 'brContainer',
      bitStart: headerStartBit,
      bitEnd: bit(),
      blockIndex,
      isLast,
      isEmpty: false,
      isUncompressed,
      isMetadata,
      dataLength,
      description: isMetadata
        ? `Meta-block ${blockIndex} (metadata, ${dataLength.toLocaleString()} B)`
        : `Meta-block ${blockIndex}: ${dataLength.toLocaleString()} B${isUncompressed ? ' (uncompressed)' : ''}${isLast ? ' — last' : ''}`,
    }

    if (isMetadata) {
      reader.alignToByte()
      for (let i = 0; i < dataLength; i++) reader.readBits(8)
      mb.byteEnd = Math.ceil(bit() / 8)
      metablocks.push(mb)
      continue
    }

    const outputStart = out.length

    if (isUncompressed) {
      reader.alignToByte()
      const rawStart = bit()
      for (let i = 0; i < dataLength; i++) out.push(reader.readBits(8))
      yield {
        type: 'br:uncompressed',
        category: 'token',
        bitStart: rawStart,
        bitEnd: bit(),
        blockIndex,
        outputStart,
        outputEnd: out.length,
        description: `Uncompressed meta-block: ${dataLength.toLocaleString()} raw bytes`,
      }
      mb.byteEnd = Math.ceil(bit() / 8)
      metablocks.push(mb)
      continue
    }

    // ---- block switching (RFC 7932 6) ----
    // The hoisted numBlockTypes/blockTypeCodes/... are re-initialized
    // per meta-block; blockTypeRb (outside the loop) persists.
    const headerBodyStart = bit()
    numBlockTypes = [1, 1, 1]
    blockTypeCodes = [null, null, null]
    blockLenCodes = [null, null, null]
    blockLength = [0, 0, 0]

    for (let cat = 0; cat < 3; cat++) {
      const nblStart = bit()
      numBlockTypes[cat] = readVarLenUint8(reader) + 1
      yield {
        type: 'br:block-types',
        category: 'table',
        bitStart: nblStart,
        bitEnd: bit(),
        blockIndex,
        blockCategory: cat as 0 | 1 | 2,
        count: numBlockTypes[cat]!,
        description: `${CATEGORY_NAMES[cat]!} block types: ${numBlockTypes[cat]!}`,
      }
      if (numBlockTypes[cat]! >= 2) {
        blockTypeCodes[cat] = yield* readTreeStep(
          numBlockTypes[cat]! + 2,
          `${CATEGORY_NAMES[cat]!} block-type`,
          reader,
          blockIndex,
        )
        blockLenCodes[cat] = yield* readTreeStep(
          NUM_BLOCK_LEN_SYMBOLS,
          `${CATEGORY_NAMES[cat]!} block-length`,
          reader,
          blockIndex,
        )
        blockLength[cat] = readBlockLength(blockLenCodes[cat]!, reader)
      } else {
        blockLength[cat] = 1 << 30
      }
    }

    // NPOSTFIX + NDIRECT (RFC 7932 9.2).
    const postfixBits6 = reader.readBits(6)
    const npostfix = postfixBits6 & 3
    const ndirect = (postfixBits6 >> 2) << npostfix

    // Context modes for each literal block type.
    const contextModes = new Uint8Array(numBlockTypes[0]!)
    for (let i = 0; i < numBlockTypes[0]!; i++) contextModes[i] = reader.readBits(2)

    // Literal context map.
    const literalContextMapSize = numBlockTypes[0]! << LITERAL_CONTEXT_BITS
    const numLiteralHtrees = { value: 0 }
    const literalContextMap = yield* readContextMap(
      literalContextMapSize,
      numLiteralHtrees,
      reader,
      blockIndex,
      0,
    )

    // Distance context map.
    const distContextMapSize = numBlockTypes[2]! << DISTANCE_CONTEXT_BITS
    const numDistHtrees = { value: 0 }
    const distContextMap = yield* readContextMap(
      distContextMapSize,
      numDistHtrees,
      reader,
      blockIndex,
      1,
    )

    // ---- tree groups ----
    const literalGroup = yield* readTreeGroup(
      NUM_LITERAL_SYMBOLS,
      numLiteralHtrees.value,
      reader,
      blockIndex,
      'literal',
    )
    const commandGroup = yield* readTreeGroup(
      NUM_COMMAND_SYMBOLS,
      numBlockTypes[1]!,
      reader,
      blockIndex,
      'insert-copy',
    )
    const distAlphabetMax = distanceAlphabetSize(npostfix, ndirect, 24)
    const distGroup = yield* readTreeGroup(distAlphabetMax, numDistHtrees.value, reader, blockIndex, 'distance')

    // ---- the NPOSTFIX/NDIRECT distance LUT ----
    const { extraBits: distExtraBits, offsets: distOffset } = distanceLut(npostfix, ndirect, distAlphabetMax)

    yield {
      type: 'br:header-end',
      category: 'table',
      bitStart: headerBodyStart,
      bitEnd: bit(),
      blockIndex,
      npostfix,
      ndirect,
      contextModes: [...contextModes],
      description: `Meta-block ${blockIndex} header complete: ${numLiteralHtrees.value} literal trees (${numBlockTypes[0]!} block types), ${numBlockTypes[1]!} command trees, ${numDistHtrees.value} distance trees, NPOSTFIX ${npostfix}, NDIRECT ${ndirect}`,
    }

    // ---- the decode loop (RFC 7932 5) ----
    let metaBlockRemaining = dataLength
    let commandHtree = commandGroup[0]!
    let distanceContext = 0

    const distHtreeIndexFor = (context: number): number =>
      distContextMap[(blockTypeRb[2]![1] << DISTANCE_CONTEXT_BITS) + context] ?? 0

    commandLoop: while (metaBlockRemaining > 0) {
      // Command block switch.
      if (blockLength[1]! === 0) {
        yield* switchBlock(1)
        commandHtree = commandGroup[blockTypeRb[1]![1]] ?? commandGroup[0]!
      }

      // ---- the command (RFC 7932 5): insert + copy lengths first,
      // then literals, THEN the distance — the bit order. ----
      const cmdStart = bit()
      const cmdOutStart = out.length
      const { symbol: cmdCode, length: cmdCodeLen, codeValue: cmdHuffCode } = readHuffmanSymbol(commandHtree, () => reader.readBit())
      const v = CMD_LUT[cmdCode]!
      let insertLength = v.insertLenOffset
      if (v.insertLenExtraBits > 0) insertLength += reader.readBits(v.insertLenExtraBits)
      const copyLength = v.copyLenOffset + (v.copyLenExtraBits > 0 ? reader.readBits(v.copyLenExtraBits) : 0)
      blockLength[1]!--

      // ---- literals ----
      metaBlockRemaining -= insertLength
      for (let i = 0; i < insertLength; i++) {
        if (blockLength[0]! === 0) {
          yield* switchBlock(0)
        }
        const litStart = bit()
        const p1 = out.length >= 1 ? out[out.length - 1]! : 0
        const p2 = out.length >= 2 ? out[out.length - 2]! : 0
        const literalBlockType = blockTypeRb[0]![1]!
        const context = contextId(p1, p2, contextModes[literalBlockType]! & 3)
        const htreeIndex = literalContextMap[(literalBlockType << LITERAL_CONTEXT_BITS) + context] ?? 0
        const tree = literalGroup[htreeIndex] ?? literalGroup[0]!
        const { symbol: literal, codeValue: litHuffCode, length: litCodeLen } = readHuffmanSymbol(tree, () => reader.readBit())
        blockLength[0]!--
        out.push(literal)
        yield {
          type: 'br:literal',
          category: 'literal',
          bitStart: litStart,
          bitEnd: bit(),
          blockIndex,
          byte: literal,
          context,
          htreeIndex,
          outputStart: out.length - 1,
          huffmanCode: litHuffCode,
          codeLength: litCodeLen,
          description: `Literal 0x${literal.toString(16).padStart(2, '0')} (context ${context} → tree ${htreeIndex})`,
        }
      }

      // If the literals exhausted the meta-block, the copy is skipped.
      if (metaBlockRemaining <= 0) {
        yield {
          type: 'br:command',
          category: 'structure',
          bitStart: cmdStart,
          bitEnd: bit(),
          blockIndex,
          outputStart: cmdOutStart,
          cmdCode,
          htreeIndex: blockTypeRb[1]![1]!,
          huffmanCode: cmdHuffCode,
          codeLength: cmdCodeLen,
          insertLength,
          copyLength: 0,
          distance: 0,
          description: `Command: insert ${insertLength} (the copy is skipped — the meta-block is full)`,
        }
        break commandLoop
      }

      // ---- the distance (after the literals) ----
      let distance: number
      if (v.distanceCode >= 0) {
        // Implicit distance: the command tells the context, the
        // distance comes from the ring buffer.
        distanceContext = v.distanceCode === 0 ? 1 : 0
        distRbIdx--
        distance = distRb[distRbIdx & 3]!
      } else {
        distanceContext = 0
        if (blockLength[2]! === 0) {
          yield* switchBlock(2)
        }
        const distStart = bit()
        const distHtreeIndex = distHtreeIndexFor(v.context)
        const distTree = distGroup[distHtreeIndex] ?? distGroup[0]!
        const { symbol: dcode, codeValue: distHuffCode, length: distCodeLen } = readHuffmanSymbol(distTree, () => reader.readBit())
        const distCodeEnd = bit()
        const distCodeField = [
          { group: 'br-distance', role: 'code' as const, bitStart: distStart, bitEnd: distCodeEnd, label: `distance code ${dcode}` },
        ]
        blockLength[2]!--
        if (dcode < NUM_DISTANCE_SHORT_CODES) {
          // Short code: ring reference with deltas (RFC 7932 4).
          if (dcode <= 3) {
            // RFC 7932 4: 0=last, 1=2nd-last, 2=3rd-last, 3=4th-last.
            distance = distRb[(distRbIdx + 3 - dcode) & 3]!
            distRbIdx -= 1 >> dcode
            distanceContext = 1 >> dcode
          } else {
            const deltaTable = 0x605142
            let indexDelta: number
            let base: number
            if (dcode < 10) {
              base = dcode - 4
              indexDelta = 3
            } else {
              base = dcode - 10
              indexDelta = 2
            }
            const delta = ((deltaTable >> (4 * base)) & 0xf) - 3
            distance = distRb[(distRbIdx + indexDelta) & 3]! + delta
            if (distance <= 0) distance = 0x7fffffff
          }
          yield {
            type: 'br:distance',
            category: 'sequence',
            bitStart: distStart,
            bitEnd: bit(),
            blockIndex,
            code: dcode,
            htreeIndex: distHtreeIndex,
            huffmanCode: distHuffCode,
            codeLength: distCodeLen,
            distance,
            localFieldColors: true,
            bitFields: distCodeField,
            description: `Ring distance code ${dcode} → ${distance}`,
          }
        } else {
          const extraStart = bit()
          const extra = distExtraBits[dcode]! > 0 ? reader.readBits(distExtraBits[dcode]!) : 0
          distance = distOffset[dcode]! + (extra << npostfix)
          yield {
            type: 'br:distance',
            category: 'sequence',
            bitStart: distStart,
            bitEnd: bit(),
            blockIndex,
            code: dcode,
            htreeIndex: distHtreeIndex,
            huffmanCode: distHuffCode,
            codeLength: distCodeLen,
            distance,
            localFieldColors: true,
            bitFields: [
              ...distCodeField,
              ...(distExtraBits[dcode]! > 0
                ? [{ group: 'br-distance', role: 'argument' as const, bitStart: extraStart, bitEnd: bit(), label: `+ ${distExtraBits[dcode]} extra bits → distance ${distance}` }]
                : []),
            ],
            description: `Distance code ${dcode} + extra → ${distance}`,
          }
        }
      }

      yield {
        type: 'br:command',
        category: 'structure',
        bitStart: cmdStart,
        bitEnd: bit(),
        blockIndex,
        outputStart: cmdOutStart,
        cmdCode,
        htreeIndex: blockTypeRb[1]![1]!,
        huffmanCode: cmdHuffCode,
        codeLength: cmdCodeLen,
        insertLength,
        copyLength,
        distance,
        description: `Command: insert ${insertLength}, copy ${copyLength}, distance ${distance === 0x7fffffff ? 'invalid' : distance}`,
      }

      // ---- the copy ----
      const copyStart = out.length

      if (distance > 0 && distance <= Math.min(out.length, maxBackwardDistance)) {
        // LZ77 back-reference. Ring buffer update.
        distRb[distRbIdx & 3] = distance
        distRbIdx++
        let src = out.length - distance
        for (let i = 0; i < copyLength; i++) out.push(out[src + i]!)
        metaBlockRemaining -= copyLength
        yield {
          type: 'br:copy',
          category: 'sequence',
          bitStart: cmdStart,
          bitEnd: bit(),
          blockIndex,
          distance,
          length: copyLength,
          outputStart: copyStart,
          outputEnd: out.length,
          description: `Copy ${copyLength} B from distance ${distance}`,
        }
      } else if (
        copyLength >= MIN_DICT_WORD_LENGTH &&
        copyLength <= MAX_DICT_WORD_LENGTH &&
        (DICT_SIZE_BITS[copyLength] ?? 0) > 0
      ) {
        // Static dictionary word (RFC 7932 8).
        const address = distance - Math.min(out.length, maxBackwardDistance) - 1
        const shift = DICT_SIZE_BITS[copyLength]!
        const wordIdx = address & ((1 << shift) - 1)
        const transformIdx = address >>> shift
        if (transformIdx >= TRANSFORMS.length || transformIdx < 0) {
          throw new Error(`invalid dictionary reference (distance ${distance}, length ${copyLength})`)
        }
        const dict = brotliDictionary()
        const wordOffset = DICT_OFFSETS[copyLength]! + wordIdx * copyLength
        const word = dict.subarray(wordOffset, wordOffset + copyLength)
        const produced = transformIdx === 0 ? word : transformDictionaryWord(word, transformIdx)
        // Compensate the double ring roll for dictionary items.
        distRbIdx += distanceContext
        for (const b of produced) out.push(b)
        metaBlockRemaining -= produced.length
        yield {
          type: 'br:dictionary',
          category: 'sequence',
          bitStart: cmdStart,
          bitEnd: bit(),
          blockIndex,
          distance,
          wordLength: copyLength,
          wordIndex: wordIdx,
          transformIndex: transformIdx,
          wordOffset,
          distanceContext,
          outputStart: copyStart,
          outputEnd: out.length,
          description: `Dictionary word (len ${copyLength}, #${wordIdx}, transform ${transformIdx}) → ${produced.length} B`,
        }
      } else {
        throw new Error(`invalid backward reference (distance ${distance}, length ${copyLength})`)
      }
    }

    mb.byteEnd = Math.ceil(bit() / 8)
    metablocks.push(mb)
    if (isLast) break
  }

  return {
    windowBits,
    metablocks,
    output: Uint8Array.from(out),
  }

  // ---- helper: block switch (closure over shared state) ----
  function* switchBlock(cat: number): Generator<DecodeStep, void> {
    const code = blockTypeCodes[cat]!
    if (!code) return
    const switchStart = bit()
    const { symbol: blockTypeCode } = readHuffmanSymbol(code, () => reader.readBit())
    let blockType: number
    if (blockTypeCode === 0) {
      blockType = blockTypeRb[cat]![0]!
    } else if (blockTypeCode === 1) {
      blockType = blockTypeRb[cat]![1]! + 1
    } else {
      blockType = blockTypeCode - 2
    }
    if (blockType >= numBlockTypes[cat]!) blockType -= numBlockTypes[cat]!
    blockTypeRb[cat] = [blockTypeRb[cat]![1]!, blockType]
    blockLength[cat] = readBlockLength(blockLenCodes[cat]!, reader)
    yield {
      type: 'br:block-switch',
      category: 'structure',
      bitStart: switchStart,
      bitEnd: bit(),
      blockIndex,
      blockCategory: cat as 0 | 1 | 2,
      blockType,
      blockLength: blockLength[cat]!,
      description: `${CATEGORY_NAMES[cat]!} block switch → type ${blockType} (${blockLength[cat]!} left)`,
    }
  }
}

/** Read a context map (RFC 7932 7.3): RLE zeros + inverse MTF. */
function* readContextMap(
  size: number,
  numTrees: { value: number },
  reader: BitReader,
  blockIndex: number,
  mapKind: 0 | 1,
): Generator<DecodeStep, Uint8Array> {
  const mapStart = reader.bitPosition
  numTrees.value = readVarLenUint8(reader) + 1
  const map = new Uint8Array(size)
  if (numTrees.value > 1) {
    // RLE flag: 1 bit; if set, 4 more bits → max run length prefix.
    let maxRunLengthPrefix = 0
    if (reader.readBit() === 1) {
      maxRunLengthPrefix = reader.readBits(4) + 1
    }

    // The map's Huffman code over (numTrees + maxRunLengthPrefix) symbols.
    const alphabet = numTrees.value + maxRunLengthPrefix
    const { code } = yield* readHuffmanCode(alphabet, () => reader.readBit(), (n) => reader.readBits(n), {
      blockIndex,
      group: `${mapKind === 0 ? 'literal' : 'distance'} context map`,
      treeIndex: 0,
      pos: () => reader.bitPosition,
    })

    let index = 0
    while (index < size) {
      const { symbol } = readHuffmanSymbol(code, () => reader.readBit())
      if (symbol === 0) {
        map[index++] = 0
        continue
      }
      if (symbol <= maxRunLengthPrefix) {
        // RLE for zeros.
        const reps = (1 << symbol) + reader.readBits(symbol)
        if (index + reps > size) throw new Error('context map RLE overruns the map')
        index += reps
        continue
      }
      map[index++] = symbol - maxRunLengthPrefix
    }

    // Inverse move-to-front.
    if (reader.readBit() === 1) {
      const mtf = Array.from({ length: 256 }, (_, i) => i)
      for (let i = 0; i < size; i++) {
        const v = map[i]!
        map[i] = mtf[v]!
        mtf.splice(v, 1)
        mtf.unshift(map[i]!)
      }
      yield {
        type: 'br:context-map',
        category: 'table',
        bitStart: mapStart,
        bitEnd: reader.bitPosition,
        blockIndex,
        mapKind,
        size,
        numTrees: numTrees.value,
        map,
        imtf: true,
        description: `${mapKind === 0 ? 'Literal' : 'Distance'} context map: ${size} entries → ${numTrees.value} trees (inverse MTF applied)`,
      }
      return map
    }
  }
  yield {
    type: 'br:context-map',
    category: 'table',
    bitStart: mapStart,
    bitEnd: reader.bitPosition,
    blockIndex,
    mapKind,
    size,
    numTrees: numTrees.value,
    map,
    imtf: false,
    description: `${mapKind === 0 ? 'Literal' : 'Distance'} context map: ${size} entries → ${numTrees.value} trees`,
  }
  return map
}

/**
 * Read one Huffman code as a br:tree step; returns the built code.
 * Used for tree groups (with treeIndex) and the block-switch codes.
 */
function* readTreeStep(
  alphabetSize: number,
  name: string,
  reader: BitReader,
  blockIndex: number,
  treeIndex = 0,
): Generator<DecodeStep, BrotliHuffmanCode> {
  const start = reader.bitPosition
  const result = yield* readHuffmanCode(
    alphabetSize,
    () => reader.readBit(),
    (n) => reader.readBits(n),
    { blockIndex, group: name, treeIndex, pos: () => reader.bitPosition },
  )
  yield {
    type: 'br:tree',
    category: 'table',
    bitStart: start,
    bitEnd: reader.bitPosition,
    blockIndex,
    group: name,
    treeIndex,
    kind: result.kind,
    simpleSymbols: result.simpleSymbols,
    treeSelect: result.treeSelect,
    hskip: result.hskip,
    lengths: result.complexLengths,
    metaLengths: result.metaLengths,
    order: result.order,
    description:
      `${name} tree ${treeIndex}: ` +
      (result.kind === 'simple'
        ? `${result.simpleSymbols!.length} symbol${result.simpleSymbols!.length === 1 ? '' : 's'} [${result.simpleSymbols!.join(', ')}]`
        : `complex code (HSKIP ${result.hskip})`),
  }
  return result.code
}

/** Read a group of Huffman trees. */
function* readTreeGroup(
  alphabetSize: number,
  numTrees: number,
  reader: BitReader,
  blockIndex: number,
  name: string,
): Generator<DecodeStep, BrotliHuffmanCode[]> {
  const trees: BrotliHuffmanCode[] = []
  for (let i = 0; i < numTrees; i++) {
    trees.push(yield* readTreeStep(alphabetSize, name, reader, blockIndex, i))
  }
  return trees
}
