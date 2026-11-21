/**
 * The bzip2 decoder (the format behind libbzip2 / bzip2 CLI).
 *
 * Stream: "BZh" + level digit, then blocks, then the sqrt(π) footer magic
 * + combined CRC. Blocks decode as a pipeline — Huffman decode of an
 * MTF+RLE symbol stream (2-6 tables rotating every 50 symbols via
 * MTF-coded selectors), RUNA/RUNB run expansion, move-to-front, and the
 * inverse BWT from origPtr. Every stage is a step.
 *
 * Steps follow decode order; bit ranges anchor to the shared MSB-first
 * numbering. The MTF/run steps build the BWT string (intermediate, like
 * PNG's filtered stream); the BWT walk produces the final output bytes,
 * one step per row up to a cap (large blocks get a single inverse step
 * carrying the bytes).
 */
import type { DecodeStep } from '../steps'
import { MsbBitReader } from '../msb-bit-reader'
import { bzCrc32, combineCrc } from './crc32'
import { bwtInverse } from './bwt'
import { buildDecodeTables, canonicalCodes, type BzDecodeTables } from './huffman'
import { MoveToFront } from './mtf'
import { rle1Decode } from './rle1'

const BLOCK_MAGIC = 0x314159265359n // π digits
const FOOTER_MAGIC = 0x177245385090n // sqrt(π) digits
/** Blocks with more output rows than this get a single BWT-inverse step. */
export const BWT_ROW_STEP_CAP = 100_000
/** Literal spans in the RLE1 expansion are chunked to this many bytes. */
const RLE1_CHUNK = 512
const GROUP_SIZE = 50
const MAX_GROUPS = 6

export interface BzBlockResult {
  blockIndex: number
  streamIndex: number
  byteStart: number
  bitEnd: number
  origPtr: number
  nInUse: number
  usedBytes: number[]
  /** The RLE1-encoded stream recovered by the inverse BWT (BWT output). */
  bwt: Uint8Array
  tables: { lengths: number[]; codes: string[]; minLen: number; maxLen: number }[]
  selectors: number[]
  nMtf: number
  crcExpected: number
  crcActual: number
  crcOk: boolean
  outputStart: number
  outputEnd: number
  stepStart: number
  stepEnd: number
  output: Uint8Array
}

export interface BzStreamResult {
  streamIndex: number
  byteStart: number
  byteEnd: number
  level: number
  combinedCrc: { expected: number; actual: number; ok: boolean }
  blockCount: number
  outputStart: number
  outputEnd: number
}

export interface BzDecodeResult {
  streams: BzStreamResult[]
  blocks: BzBlockResult[]
}

/** Decode a whole .bz2 file (one or more concatenated streams). */
export function* decodeBzip2Steps(bytes: Uint8Array): Generator<DecodeStep, BzDecodeResult> {
  if (bytes.length < 4 || bytes[0] !== 0x42 || bytes[1] !== 0x5a || bytes[2] !== 0x68) {
    throw new Error('not a bzip2 file (expected the "BZh" magic)')
  }

  const streams: BzStreamResult[] = []
  const blocks: BzBlockResult[] = []
  let outputLen = 0
  let cursor = 0

  while (cursor + 4 <= bytes.length && bytes[cursor] === 0x42 && bytes[cursor + 1] === 0x5a && bytes[cursor + 2] === 0x68) {
    const streamIndex = streams.length
    const streamStart = cursor
    const level = bytes[cursor + 3]! - 0x30
    if (level < 1 || level > 9) {
      throw new Error(`invalid block size digit ${bytes[cursor + 3]}`)
    }
    yield {
      type: 'bz:signature',
      category: 'bzContainer',
      bitStart: cursor * 8,
      bitEnd: (cursor + 4) * 8,
      level,
      description: `Stream ${streamIndex}: "BZh${level}" — blocks hold up to ${(level * 100).toLocaleString()} KB`,
    }
    const reader = new MsbBitReader(bytes, cursor + 4, bytes.length)

    let streamBlockCount = 0
    let streamOutputStart = outputLen
    let combined = 0
    let footer: { expected: number; ok: boolean } | null = null

    // ---- blocks ----
    while (footer === null) {
      const magicStart = reader.position
      const magic = readBits48(reader)
      if (magic === FOOTER_MAGIC) {
        const expected = readBits32(reader)
        if (expected !== combined) throw new Error('combined CRC mismatch')
        yield {
          type: 'bz:footer',
          category: 'bzContainer',
          bitStart: magicStart,
          bitEnd: reader.position,
          streamIndex,
          crcExpected: expected,
          crcActual: combined,
          crcOk: expected === combined,
          description: `Stream footer: sqrt(π) magic + combined CRC ${expected === combined ? '✓' : `MISMATCHES (stored 0x${expected.toString(16)}, computed 0x${combined.toString(16)})`}`,
        }
        footer = { expected, ok: true }
        break
      }
      if (magic !== BLOCK_MAGIC) {
        throw new Error(`bad block magic 0x${magic.toString(16)} (expected π 0x314159265359 or the sqrt(π) footer)`)
      }

      const blockIndex = blocks.length
      const crcStart = reader.position
      const crcExpected = readBits32(reader)
      const randomized = reader.readBit()
      if (randomized !== 0) {
        throw new Error('deprecated randomized blocks are not supported (bzip2 ≥ 0.9.0 never produces them)')
      }
      const origPtr = reader.readBits(24)

      yield {
        type: 'bz:field',
        category: 'bzContainer',
        bitStart: magicStart,
        bitEnd: crcStart,
        blockIndex,
        field: 'block-magic',
        raw: magicBytes(BLOCK_MAGIC),
        value: '0x314159265359',
        meaning: 'the block magic (first digits of π)',
        description: `Block #${blockIndex}: π magic (48 bits)`,
      }
      yield {
        type: 'bz:field',
        category: 'bzContainer',
        bitStart: crcStart,
        bitEnd: crcStart + 32,
        blockIndex,
        field: 'block-crc',
        raw: magicBytes(BLOCK_MAGIC),
        value: crcExpected,
        meaning: `CRC-32 of this block's uncompressed data (0x${crcExpected.toString(16)})`,
        description: `Block #${blockIndex} CRC: 0x${crcExpected.toString(16).padStart(8, '0')}`,
      }
      yield {
        type: 'bz:field',
        category: 'bzContainer',
        bitStart: crcStart + 32,
        bitEnd: crcStart + 33,
        blockIndex,
        field: 'randomized',
        raw: [randomized],
        value: randomized,
        meaning: 'deprecated randomization flag — must be 0',
        description: 'Randomized flag: 0 (deprecated feature, never set)',
      }
      yield {
        type: 'bz:field',
        category: 'bzContainer',
        bitStart: crcStart + 33,
        bitEnd: crcStart + 57,
        blockIndex,
        field: 'origptr',
        raw: [],
        value: origPtr,
        meaning: `the BWT row the original rotation starts at (${origPtr.toLocaleString()})`,
        description: `origPtr: ${origPtr.toLocaleString()} — where the inverse BWT walk starts`,
      }

      // ---- symbol map ----
      const mapStart = reader.position
      const inUse16 = new Array<boolean>(16).fill(false)
      for (let i = 0; i < 16; i++) inUse16[i] = reader.readBit() === 1
      const usedBytes: number[] = []
      for (let i = 0; i < 16; i++) {
        if (!inUse16[i]) continue
        for (let j = 0; j < 16; j++) {
          if (reader.readBit() === 1) usedBytes.push(i * 16 + j)
        }
      }
      const nInUse = usedBytes.length
      if (nInUse === 0) throw new Error('symbol map selects no bytes')
      const alphaSize = nInUse + 2
      yield {
        type: 'bz:field',
        category: 'blockHeader',
        bitStart: mapStart,
        bitEnd: reader.position,
        blockIndex,
        field: 'symbol-map',
        raw: [],
        value: nInUse,
        meaning: `${nInUse} of 256 byte values used (alphabet ${alphaSize} symbols incl. RUNA/RUNB/EOB)`,
        description: `Symbol map: ${nInUse} used values → alphabet of ${alphaSize} symbols`,
      }

      // ---- tables & selectors ----
      const groupsStart = reader.position
      const nGroups = reader.readBits(3)
      if (nGroups < 2 || nGroups > MAX_GROUPS) {
        throw new Error(`invalid Huffman table count ${nGroups}`)
      }
      const nSelectors = reader.readBits(15)
      yield {
        type: 'bz:field',
        category: 'blockHeader',
        bitStart: groupsStart,
        bitEnd: groupsStart + 3,
        blockIndex,
        field: 'group-count',
        raw: [],
        value: nGroups,
        meaning: `Huffman tables (${nGroups})`,
        description: `${nGroups} Huffman tables, switching every ${GROUP_SIZE} symbols`,
      }
      yield {
        type: 'bz:field',
        category: 'blockHeader',
        bitStart: groupsStart + 3,
        bitEnd: groupsStart + 18,
        blockIndex,
        field: 'selector-count',
        raw: [],
        value: nSelectors,
        meaning: `selector entries (${nSelectors})`,
        description: `${nSelectors} table selectors (MTF-coded)`,
      }

      // Selectors: unary MTF positions over the table indices.
      const selectorTables: number[] = []
      const tableOrder: number[] = Array.from({ length: nGroups }, (_, i) => i)
      for (let i = 0; i < nSelectors; i++) {
        const from = reader.position
        let j = 0
        while (reader.readBit() === 1) {
          j++
          if (j >= nGroups) throw new Error('selector MTF position out of range')
        }
        const tableIndex = tableOrder[j]!
        tableOrder.splice(j, 1)
        tableOrder.unshift(tableIndex)
        selectorTables.push(tableIndex)
        yield {
          type: 'bz:selector',
          category: 'table',
          bitStart: from,
          bitEnd: reader.position,
          blockIndex,
          selectorIndex: i,
          mtfPosition: j,
          tableIndex,
          description: `Selector ${i}: MTF ${j} → table ${tableIndex}`,
        }
      }

      // Code lengths: 5-bit start + "10"=+1 / "11"=−1 / "0"=end deltas.
      const tables: { lengths: number[]; codes: string[]; minLen: number; maxLen: number }[] = []
      for (let t = 0; t < nGroups; t++) {
        const tableStart = reader.position
        let curr = reader.readBits(5)
        const lengths = new Array<number>(alphaSize).fill(0)
        for (let sym = 0; sym < alphaSize; sym++) {
          const symStart = reader.position
          const before = curr
          while (true) {
            if (curr < 1 || curr > 20) throw new Error(`code length ${curr} out of range`)
            const first = reader.readBit()
            if (first === 0) break
            curr += reader.readBit() === 0 ? 1 : -1
          }
          lengths[sym] = curr
          yield {
            type: 'bz:code-length',
            category: 'table',
            bitStart: symStart,
            bitEnd: reader.position,
            blockIndex,
            tableIndex: t,
            symbolIndex: sym,
            lengthBefore: before,
            lengthAfter: curr,
            description: `Table ${t}, symbol ${sym}: length ${before} → ${curr}`,
          }
        }
        const decodeTables = buildDecodeTables(lengths, alphaSize)
        tables.push({
          lengths,
          codes: canonicalCodes(lengths, alphaSize),
          minLen: decodeTables.minLen,
          maxLen: decodeTables.maxLen,
        })
        yield {
          type: 'bz:table',
          category: 'table',
          bitStart: tableStart,
          bitEnd: reader.position,
          blockIndex,
          tableIndex: t,
          lengths,
          codes: tables[t]!.codes,
          minLen: decodeTables.minLen,
          maxLen: decodeTables.maxLen,
          symbolCount: alphaSize,
          description: `Huffman table ${t} complete (${alphaSize} symbols, lengths ${decodeTables.minLen}–${decodeTables.maxLen})`,
        }
      }

      // ---- MTF + RLE decode ----
      const decodeAll = tables.map((t) => buildDecodeTables(t.lengths, alphaSize))
      const groupTables: BzDecodeTables[] = selectorTables.map((s) => decodeAll[s]!)

      let groupNo = -1
      let groupPos = 0
      let currentTables: BzDecodeTables | null = null

      let symbolReads = 0
      const readSymbol = (): { sym: number; bitStart: number } => {
        const bitStart = reader.position
        if (groupPos === 0) {
          groupNo++
          if (groupNo >= selectorTables.length) throw new Error('selector list exhausted')
          currentTables = groupTables[groupNo]!
          groupPos = GROUP_SIZE
        }
        groupPos--
        symbolReads++
        const t = currentTables!
        let zvec = reader.readBits(t.minLen)
        let zn = t.minLen
        while (zvec > t.limit[zn]!) {
          zn++
          if (zn > 20) throw new Error('invalid Huffman code (ran past length 20)')
          zvec = (zvec << 1) | reader.readBit()
        }
        const index = zvec - t.base[zn]!
        if (index < 0 || index >= alphaSize) throw new Error('invalid Huffman code')
        return { sym: t.perm[index]!, bitStart }
      }

      const mtf = new MoveToFront(usedBytes)
      const bwtString: number[] = []
      let nMtf = 0
      const EOB = nInUse + 1

      let next = readSymbol()
      while (true) {
        if (next.sym === EOB) {
          yield {
            type: 'bz:eob',
            category: 'structure',
            bitStart: next.bitStart,
            bitEnd: reader.position,
            blockIndex,
            symbolReads,
            description: `End-of-block symbol after ${symbolReads.toLocaleString()} symbol reads (${nMtf.toLocaleString()} MTF values)`,
          }
          break
        }
        if (next.sym === 0 || next.sym === 1) {
          // RUNA/RUNB run of the front byte.
          const runStart = next.bitStart
          const digits: number[] = []
          let es = -1
          let n = 1
          do {
            const digit = next.sym === 0 ? 1 : 2
            digits.push(digit)
            es += digit * n
            n *= 2
            if (n > 4 * 1024 * 1024) throw new Error('run length overflow')
            next = readSymbol()
          } while (next.sym === 0 || next.sym === 1)
          es++
          const byte = mtf.front
          for (let i = 0; i < es; i++) bwtString.push(byte)
          nMtf++
          yield {
            type: 'bz:run',
            category: 'sequence',
            bitStart: runStart,
            bitEnd: reader.position,
            blockIndex,
            digits,
            runCount: es,
            byte,
            bwtStart: bwtString.length - es,
            bwtEnd: bwtString.length,
            description: `Run: ${digits.map((d) => (d === 1 ? 'RUNA' : 'RUNB')).join('+')} = ${es.toLocaleString()} × byte 0x${byte.toString(16).padStart(2, '0')} (the MTF front)`,
          }
          if (next.sym === EOB) continue
        }
        // Real MTF symbol: position = symbol − 1.
        const position = next.sym - 1
        if (position < 1 || position >= nInUse) throw new Error(`MTF symbol ${next.sym} out of range`)
        const byte = mtf.move(position)
        bwtString.push(byte)
        nMtf++
        yield {
          type: 'bz:mtf',
          category: 'literal',
          bitStart: next.bitStart,
          bitEnd: reader.position,
          blockIndex,
          position,
          byte,
          bwtStart: bwtString.length - 1,
          bwtEnd: bwtString.length,
          description: `MTF: position ${position} → byte 0x${byte.toString(16).padStart(2, '0')}`,
        }
        next = readSymbol()
      }

      // ---- inverse BWT (recovers the RLE1-encoded stream) ----
      const blockOutputStart = outputLen
      const inverse = bwtInverse(bwtString, origPtr)
      const bwtOutput = inverse.output
      if (bwtOutput.length > level * 100_000) {
        throw new Error(`block size ${bwtOutput.length} exceeds the level-${level} maximum`)
      }

      if (bwtOutput.length <= BWT_ROW_STEP_CAP) {
        for (let k = 0; k < bwtOutput.length; k++) {
          yield {
            type: 'bz:bwt-row',
            category: 'token',
            bitStart: reader.position,
            bitEnd: reader.position,
            blockIndex,
            rowIndex: k,
            byte: bwtOutput[k]!,
            fromRow: inverse.fromRow[k]!,
            rleStart: k,
            description: `BWT row ${inverse.fromRow[k]!.toLocaleString()} → RLE1 byte ${k.toLocaleString()} (0x${bwtOutput[k]!.toString(16).padStart(2, '0')})`,
          }
        }
      } else {
        yield {
          type: 'bz:bwt-inverse',
          category: 'token',
          bitStart: reader.position,
          bitEnd: reader.position,
          blockIndex,
          rowCount: bwtOutput.length,
          description: `Inverse BWT: ${bwtOutput.length.toLocaleString()} rows walked from origPtr ${origPtr.toLocaleString()} (row steps capped)`,
        }
      }

      // ---- RLE1 expansion: 4 identical bytes + a count byte → 4+count copies.
      // This is the inverse of the run-length pass bzip2 applies *before*
      // the BWT; it produces the block's final output bytes.
      const rle = rle1Decode(bwtOutput)
      const blockSize = rle.output.length
      let finalPos = blockOutputStart
      let literalStart = 0
      const emitLiteralsUpTo = function* (end: number): Generator<DecodeStep> {
        while (literalStart < end) {
          const chunkEnd = Math.min(literalStart + RLE1_CHUNK, end)
          const chunk = bwtOutput.slice(literalStart, chunkEnd)
          yield {
            type: 'bz:rle-copy',
            category: 'literal',
            bitStart: reader.position,
            bitEnd: reader.position,
            blockIndex,
            bytes: chunk,
            rleStart: literalStart,
            outputStart: finalPos,
            outputEnd: finalPos + chunk.length,
            description: `RLE1: ${chunk.length.toLocaleString()} literal bytes pass through`,
          }
          finalPos += chunk.length
          literalStart = chunkEnd
        }
      }
      for (const run of rle.runs) {
        yield* emitLiteralsUpTo(run.rleStart)
        const runLen = 4 + run.extra
        yield {
          type: 'bz:rle-run',
          category: 'sequence',
          bitStart: reader.position,
          bitEnd: reader.position,
          blockIndex,
          byte: run.byte,
          extra: run.extra,
          runCount: runLen,
          rleStart: run.rleStart,
          outputStart: finalPos,
          outputEnd: finalPos + runLen,
          description: `RLE1 run: 4 × 0x${run.byte.toString(16).padStart(2, '0')} + count ${run.extra} → ${runLen.toLocaleString()} copies`,
        }
        finalPos += runLen
        literalStart = run.rleStart + 5
      }
      yield* emitLiteralsUpTo(bwtOutput.length)

      // ---- block CRC ----
      const crcActual = bzCrc32(rle.output)
      combined = combineCrc(combined, crcActual)
      outputLen += blockSize

      blocks.push({
        blockIndex,
        streamIndex,
        byteStart: Math.floor(magicStart / 8),
        bitEnd: reader.position,
        origPtr,
        nInUse,
        usedBytes,
        bwt: bwtOutput,
        tables,
        selectors: selectorTables,
        nMtf,
        crcExpected,
        crcActual,
        crcOk: crcExpected === crcActual,
        outputStart: blockOutputStart,
        outputEnd: blockOutputStart + blockSize,
        stepStart: 0,
        stepEnd: 0,
        output: rle.output,
      })
      streamBlockCount++

      yield {
        type: 'bz:block-end',
        category: 'bzContainer',
        bitStart: magicStart,
        bitEnd: reader.position,
        blockIndex,
        crcExpected,
        crcActual,
        crcOk: crcExpected === crcActual,
        outputStart: blockOutputStart,
        outputEnd: blockOutputStart + blockSize,
        description: `Block #${blockIndex} complete: ${blockSize.toLocaleString()} bytes (${bwtOutput.length.toLocaleString()} RLE1-encoded), CRC ${crcExpected === crcActual ? '✓' : `MISMATCHES (stored 0x${crcExpected.toString(16)}, computed 0x${crcActual.toString(16)})`}`,
      }
      if (crcExpected !== crcActual) throw new Error(`block ${blockIndex} CRC mismatch`)
    }

    reader.alignToByte()
    streams.push({
      streamIndex,
      byteStart: streamStart,
      byteEnd: Math.ceil(reader.position / 8),
      level,
      combinedCrc: { expected: footer.expected, actual: combined, ok: footer.ok },
      blockCount: streamBlockCount,
      outputStart: streamOutputStart,
      outputEnd: outputLen,
    })
    cursor = Math.ceil(reader.position / 8)
  }

  if (streams.length === 0) throw new Error('no bzip2 streams found')
  // Trailing garbage: only zero padding is tolerated.
  for (let i = cursor; i < bytes.length; i++) {
    if (bytes[i] !== 0) {
      throw new Error(`trailing garbage after the stream (byte ${i})`)
    }
  }

  return { streams, blocks }
}

function readBits48(reader: MsbBitReader): bigint {
  let value = 0n
  for (let i = 0; i < 48; i++) value = (value << 1n) | BigInt(reader.readBit())
  return value
}

function readBits32(reader: MsbBitReader): number {
  let value = 0
  for (let i = 0; i < 32; i++) value = value * 2 + reader.readBit()
  return value >>> 0
}

function magicBytes(magic: bigint): number[] {
  const out: number[] = []
  for (let i = 5; i >= 0; i--) out.push(Number((magic >> BigInt(i * 8)) & 0xffn))
  return out
}
