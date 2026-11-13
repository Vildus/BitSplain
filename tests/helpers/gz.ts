/**
 * Shared helpers for building test .gz fixtures with node:zlib (the oracle)
 * and for hand-crafting raw bit streams.
 */
import { gzipSync, constants as zlibConstants } from 'node:zlib'

export function makeGz(
  data: Uint8Array | string,
  options: {
    level?: number
    strategy?: number
  } = {},
): Uint8Array {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  // NOTE: node's zlib has no MTIME option; tests that need one patch the header bytes.
  return gzipSync(bytes, {
    level: options.level,
    strategy: options.strategy,
  })
}

export function randomBytes(length: number, seed = 1234): Uint8Array {
  // xorshift32 — deterministic "random" data for reproducible tests.
  let state = seed || 1
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    out[i] = state & 0xff
  }
  return out
}

export function repetitiveText(length: number): Uint8Array {
  const phrase = 'the quick brown fox jumps over the lazy dog. '
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = phrase.charCodeAt(i % phrase.length)!
  }
  return out
}

export const STRATEGIES = {
  default: undefined,
  fixed: zlibConstants.Z_FIXED,
  huffmanOnly: zlibConstants.Z_HUFFMAN_ONLY,
  rle: zlibConstants.Z_RLE,
}

/**
 * Bit writer with DEFLATE packing: integers LSB-first, Huffman codes MSB-first.
 */
export class BitWriter {
  private bytes: number[] = []
  private bitCount = 0

  /** Write an integer LSB-first (extra bits, header fields). */
  writeBits(value: number, count: number): this {
    for (let i = 0; i < count; i++) {
      this.writeBit((value >>> i) & 1)
    }
    return this
  }

  /** Write a Huffman code, MSB first. */
  writeCode(codeBinary: string): this {
    for (const ch of codeBinary) {
      this.writeBit(ch === '1' ? 1 : 0)
    }
    return this
  }

  writeBit(bit: number): this {
    const byteIndex = this.bitCount >>> 3
    while (this.bytes.length <= byteIndex) this.bytes.push(0)
    if (bit) {
      this.bytes[byteIndex]! |= 1 << (this.bitCount & 7)
    }
    this.bitCount++
    return this
  }

  alignToByte(): this {
    this.bitCount = (this.bitCount + 7) & ~7
    return this
  }

  writeByte(byte: number): this {
    this.alignToByte()
    this.bytes.push(byte & 0xff)
    this.bitCount = this.bytes.length * 8
    return this
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.bytes)
  }

  get length(): number {
    return this.bytes.length
  }
}

/** A standard 10-byte gzip header (FLG=0) followed by the given raw DEFLATE bytes. */
export function gzWrapDeflate(deflate: Uint8Array, mtime = 0): Uint8Array {
  const header = [0x1f, 0x8b, 0x08, 0x00]
  header.push(mtime & 0xff, (mtime >> 8) & 0xff, (mtime >> 16) & 0xff, (mtime >> 24) & 0xff)
  header.push(0x00, 0x03) // XFL, OS=Unix
  return Uint8Array.from([...header, ...deflate])
}
