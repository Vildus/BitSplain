/** Vorbis codebook configuration and codeword decoding (Vorbis I §3.2). */
import { ilog, type VorbisBitReader } from './bit-reader'

export interface VorbisCodebook {
  index: number
  dimensions: number
  entries: number
  ordered: boolean
  sparse: boolean
  /** Codeword length per entry (0 = unused/sparse). */
  lengths: Uint8Array
  lookupType: number
  minValue: number
  deltaValue: number
  valueBits: number
  sequenceP: boolean
  multiplicands: number[]
  /** Lazily built per-length code → entry maps (decode only). */
  decode?: Map<number, Map<number, number>>
  /** Type-1 lookup: the number of distinct scalar values per dimension. */
  lookupValues?: number
  usedEntries: number
  minLength: number
  maxLength: number
}

export interface CodebookRead {
  entry: number
  code: number
  codeLen: number
}

/** Vorbis's 32-bit float representation (not IEEE): 21-bit mantissa,
 *  1 sign bit, 10-bit exponent with bias 788. */
export function vorbisFloat32(value: number): number {
  const mantissa = value & 0x1fffff
  const sign = (value & 0x80000000) !== 0 ? -1 : 1
  let exponent = ((value >>> 21) & 0x3ff) - 788
  // libvorbis clamps excessive exponents to keep the unpack finite.
  if (exponent > 63) exponent = 63
  if (exponent < -63) exponent = -63
  return sign * mantissa * 2 ** exponent
}

/** Type-1 vector quantization: `entries` scalar combinations spread over
 *  `dimensions`, so the per-dimension radix is floor(entries^(1/dim)). */
export function lookup1Values(entries: number, dimensions: number): number {
  if (dimensions <= 0 || entries <= 0) return 0
  let value = Math.max(1, Math.floor(Math.exp(Math.log(entries) / dimensions)))
  const fits = (v: number): boolean => {
    let product = 1
    for (let i = 0; i < dimensions; i++) {
      product *= v
      if (product > entries) return false
    }
    return true
  }
  while (value > 1 && !fits(value)) value--
  while (fits(value + 1)) value++
  return value
}

export function lookupValuesFor(entries: number, dimensions: number, lookupType: number): number {
  if (lookupType === 1) return lookup1Values(entries, dimensions)
  if (lookupType === 2) return entries * dimensions
  return 0
}

/** Parse one codebook configuration from the setup packet. */
export function parseCodebook(
  reader: VorbisBitReader,
  index: number,
): { codebook: VorbisCodebook; bitStart: number; bitEnd: number } {
  const bitStart = reader.pos
  const sync = reader.readBits(24)
  if (sync !== 0x564342) throw new Error(`codebook ${index}: bad sync 0x${sync.toString(16)} (expected 0x564342)`)
  const dimensions = reader.readBits(16)
  const entries = reader.readBits(24)
  if (dimensions < 1) throw new Error(`codebook ${index}: zero dimensions`)
  if (entries < 1) throw new Error(`codebook ${index}: zero entries`)
  // libvorbis's unpacking guard: the two sizes must fit in 24 bits of
  // information, and an unordered length list must fit in the packet.
  if (ilog(dimensions) + ilog(entries) > 24) {
    throw new Error(`codebook ${index}: dimensions ${dimensions} and entries ${entries} exceed the 24-bit size guard`)
  }
  if (entries > 0x100000) {
    throw new Error(`codebook ${index}: ${entries.toLocaleString()} entries exceeds the browser's codebook limit`)
  }
  const lengths = new Uint8Array(entries)
  const ordered = reader.readBit() === 1
  let sparse = false
  if (!ordered) {
    sparse = reader.readBit() === 1
    const lengthBytes = Math.ceil((entries * (sparse ? 1 : 5)) / 8)
    if (lengthBytes > Math.ceil(reader.remaining / 8)) {
      throw new Error(`codebook ${index}: ${entries} entry lengths do not fit in the setup packet`)
    }
    for (let i = 0; i < entries; i++) {
      if (reader.overran) break
      if (sparse) {
        const used = reader.readBit() === 1
        lengths[i] = used ? reader.readBits(5) + 1 : 0
      } else {
        lengths[i] = reader.readBits(5) + 1
      }
    }
  } else {
    let currentEntry = 0
    let currentLength = reader.readBits(5) + 1
    while (currentEntry < entries) {
      const remaining = entries - currentEntry
      const count = reader.readBits(ilog(remaining))
      if (count > remaining) throw new Error(`codebook ${index}: ordered length run ${count} exceeds ${remaining} entries`)
      for (let i = 0; i < count; i++) lengths[currentEntry++] = currentLength
      if (currentEntry < entries) {
        currentLength++
        if (currentLength > 32) throw new Error(`codebook ${index}: ordered codeword length exceeds 32`)
      }
    }
  }
  const lookupType = reader.readBits(4)
  if (lookupType > 2) throw new Error(`codebook ${index}: unsupported lookup type ${lookupType}`)
  let minValue = 0
  let deltaValue = 0
  let valueBits = 0
  let sequenceP = false
  const multiplicands: number[] = []
  if (lookupType !== 0) {
    minValue = vorbisFloat32(reader.readBits(32))
    deltaValue = vorbisFloat32(reader.readBits(32))
    valueBits = reader.readBits(4) + 1
    sequenceP = reader.readBit() === 1
    const count = lookupValuesFor(entries, dimensions, lookupType)
    if (count * valueBits > reader.remaining) {
      throw new Error(`codebook ${index}: ${count} VQ multiplicands do not fit in the setup packet`)
    }
    for (let i = 0; i < count; i++) multiplicands.push(reader.readBits(valueBits))
  }
  let usedEntries = 0
  let minLength = 255
  let maxLength = 0
  for (const length of lengths) {
    if (length > 0) {
      usedEntries++
      minLength = Math.min(minLength, length)
      maxLength = Math.max(maxLength, length)
    }
  }
  if (minLength === 255) minLength = 0
  const codebook: VorbisCodebook = {
    index,
    dimensions,
    entries,
    ordered,
    sparse,
    lengths,
    lookupType,
    minValue,
    deltaValue,
    valueBits,
    sequenceP,
    multiplicands,
    usedEntries,
    minLength,
    maxLength,
  }
  return { codebook, bitStart, bitEnd: reader.pos }
}

/** Build the prefix-code lookup (length → code → entry).
 *
 * Vorbis assigns codewords in ENTRY order, not length-sorted order:
 * each new entry takes the lowest available code of its length, and
 * shorter codes already claimed prune the longer branches below them.
 * This is libvorbis's `_make_words` marker construction. Codes are
 * stored numerically MSB-first; the reader accumulates bits in that
 * same order, so no bit reversal is needed here. */
export function codebookDecodeTable(codebook: VorbisCodebook): Map<number, Map<number, number>> {
  if (codebook.decode) return codebook.decode
  // Prefix-tree completeness (Kraft sum in 2^-32 units). A single
  // used entry of length 1 is the spec's retconned underpopulated
  // exception; every other partial tree is undecodable.
  let kraft = 0
  for (let entry = 0; entry < codebook.entries; entry++) {
    const length = codebook.lengths[entry]!
    if (length > 0) kraft += 2 ** (32 - length)
  }
  const singleEntry =
    codebook.usedEntries === 1 && codebook.minLength === 1 && codebook.maxLength === 1
  if (kraft > 2 ** 32) throw new Error(`codebook ${codebook.index}: overpopulated codeword tree`)
  // An all-unused sparse codebook has no codewords at all; libvorbis
  // accepts it and simply never decodes a symbol from it.
  if (kraft < 2 ** 32 && !singleEntry && codebook.usedEntries > 0) {
    throw new Error(`codebook ${codebook.index}: underpopulated codeword tree`)
  }
  const table = new Map<number, Map<number, number>>()
  const marker = new Uint32Array(33)
  for (let entry = 0; entry < codebook.entries; entry++) {
    const length = codebook.lengths[entry]!
    if (length === 0) continue
    let code = marker[length]!
    if (length < 32 && code >>> length !== 0) {
      throw new Error(`codebook ${codebook.index}: overpopulated codeword tree`)
    }
    let byLength = table.get(length)
    if (!byLength) {
      byLength = new Map()
      table.set(length, byLength)
    }
    byLength.set(code >>> 0, entry)
    // Claim the node and every branch below it, then advance the
    // ancestor marker so the next codeword of this length is free.
    for (let j = length; j > 0; j--) {
      if ((marker[j]! & 1) !== 0) {
        if (j === 1) marker[1] = marker[1]! + 1
        else marker[j] = marker[j - 1]! << 1
        break
      }
      marker[j] = marker[j]! + 1
    }
    for (let j = length + 1; j < 33; j++) {
      if ((marker[j]! >>> 1) === code) {
        code = marker[j]!
        marker[j] = marker[j - 1]! << 1
      } else {
        break
      }
    }
  }
  codebook.decode = table
  return table
}

export function readCodebookEntry(
  reader: VorbisBitReader,
  codebook: VorbisCodebook,
): CodebookRead | null {
  const table = codebookDecodeTable(codebook)
  // The single-entry extension: the one codeword is "0", but the
  // decoder must consume one bit and return the entry for either bit
  // value (libvorbis's 2-entry fast table).
  if (codebook.usedEntries === 1 && codebook.minLength === 1 && codebook.maxLength === 1) {
    reader.readBit()
    const entry = codebook.lengths.findIndex((length) => length === 1)
    return { entry, code: 0, codeLen: 1 }
  }
  let code = 0
  const max = Math.min(32, codebook.maxLength || 32)
  for (let length = 1; length <= max; length++) {
    code = (code * 2 + reader.readBit()) >>> 0
    const byLength = table.get(length)
    if (byLength) {
      const entry = byLength.get(code)
      if (entry !== undefined) return { entry, code, codeLen: length }
    }
  }
  return null
}

/** The scalar vector an entry represents (empty for lookup type 0).
 *  `sequenceP` accumulates each value onto the previous one. */
export function codebookValues(codebook: VorbisCodebook, entry: number): number[] {
  if (codebook.lookupType === 0) return []
  const dims = codebook.dimensions
  const quant: number[] = new Array(dims).fill(0)
  if (codebook.lookupType === 1) {
    const lookupValues = codebook.lookupValues ??= lookup1Values(codebook.entries, dims)
    let remainder = entry
    for (let i = 0; i < dims; i++) {
      // Type 1 stores a small scalar quantizer table; the entry's
      // base-`lookupValues` digits INDEX that table (libvorbis
      // `_book_unquantize`), they are not the values themselves.
      const digit = remainder % lookupValues
      quant[i] = codebook.multiplicands[digit] ?? 0
      remainder = Math.floor(remainder / lookupValues)
    }
  } else {
    for (let i = 0; i < dims; i++) quant[i] = codebook.multiplicands[entry * dims + i] ?? 0
  }
  const values = new Array<number>(dims)
  let previous = 0
  for (let i = 0; i < dims; i++) {
    let value = quant[i]! * codebook.deltaValue + codebook.minValue
    if (codebook.sequenceP) {
      value += previous
      previous = value
    }
    values[i] = value
  }
  return values
}

/** Convert a codebook to the shared table shape used by the UI's
 *  HuffmanTableView (one row per used entry, read-order codeword). */
export function codebookTableEntries(
  codebook: VorbisCodebook,
): { symbol: number; codeLength: number; codeBinary: string }[] {
  const table = codebookDecodeTable(codebook)
  const rows: { symbol: number; codeLength: number; codeBinary: string }[] = []
  for (const [length, byLength] of [...table.entries()].sort((a, b) => a[0] - b[0])) {
    for (const [code, entry] of byLength) {
      rows.push({
        symbol: entry,
        codeLength: length,
        codeBinary: code.toString(2).padStart(length, '0'),
      })
    }
  }
  return rows
}