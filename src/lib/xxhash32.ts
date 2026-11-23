/**
 * XXH32 — the 32-bit xxHash used by LZ4 frames (frame format v1.6):
 * the header checksum (one byte of it), per-block checksums and the
 * content checksum. Plain 32-bit arithmetic (>>> keeps uint32).
 */
const P1 = 0x9e3779b1 | 0
const P2 = 0x85ebca77 | 0
const P3 = 0xc2b2ae3d | 0
const P4 = 0x27d4eb2f | 0
const P5 = 0x165667b1 | 0

function rotl(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) | 0
}

function readLE32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0
  )
}

/** Full XXH32 digest of `data` (uint32). */
export function xxhash32(data: Uint8Array, seed = 0): number {
  const len = data.length
  let i = 0
  let h: number

  if (len >= 16) {
    let v1 = (seed + P1 + P2) | 0
    let v2 = (seed + P2) | 0
    let v3 = seed | 0
    let v4 = (seed - P1) | 0
    const limit = len - 16
    do {
      v1 = Math.imul(rotl((v1 + Math.imul(readLE32(data, i), P2)) | 0, 13), P1)
      v2 = Math.imul(rotl((v2 + Math.imul(readLE32(data, i + 4), P2)) | 0, 13), P1)
      v3 = Math.imul(rotl((v3 + Math.imul(readLE32(data, i + 8), P2)) | 0, 13), P1)
      v4 = Math.imul(rotl((v4 + Math.imul(readLE32(data, i + 12), P2)) | 0, 13), P1)
      i += 16
    } while (i <= limit)
    h =
      (((rotl(v1, 1) + rotl(v2, 7)) | 0) + ((rotl(v3, 12) + rotl(v4, 18)) | 0)) | 0
  } else {
    h = (seed + P5) | 0
  }

  h = (h + len) | 0

  while (i + 4 <= len) {
    h = Math.imul(rotl((h + Math.imul(readLE32(data, i), P3)) | 0, 17), P4)
    i += 4
  }
  while (i < len) {
    h = Math.imul(rotl((h + Math.imul(data[i]!, P5)) | 0, 11), P1)
    i++
  }

  h ^= h >>> 15
  h = Math.imul(h, P2)
  h ^= h >>> 13
  h = Math.imul(h, P3)
  h ^= h >>> 16
  return h >>> 0
}
