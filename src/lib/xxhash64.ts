/**
 * XXH64 — the 64-bit xxHash used by Zstandard frame checksums (RFC 8878
 * §3.1.1). Only the low 32 bits are stored in a frame. Uses BigInt for the
 * 64-bit arithmetic — files are capped well below any performance concern.
 */
const P1 = 0x9e3779b185ebca87n
const P2 = 0xc2b2ae3d27d4eb4fn
const P3 = 0x165667b19e3779f9n
const P4 = 0x85ebca77c2b2ae63n
const P5 = 0x27d4eb2f165667c5n
const MASK = 0xffffffffffffffffn

function rotl(value: bigint, bits: number): bigint {
  const b = BigInt(bits)
  return ((value << b) | (value >> (64n - b))) & MASK
}

function readLE64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n
  for (let i = 7; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[offset + i] ?? 0)
  }
  return value
}

function readLE32(bytes: Uint8Array, offset: number): bigint {
  let value = 0n
  for (let i = 3; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[offset + i] ?? 0)
  }
  return value
}

function round(acc: bigint, input: bigint): bigint {
  acc = (acc + input * P2) & MASK
  acc = rotl(acc, 31)
  return (acc * P1) & MASK
}

function mergeRound(acc: bigint, value: bigint): bigint {
  value = round(0n, value)
  acc ^= value
  return (acc * P1 + P4) & MASK
}

/** Full XXH64 digest of `data` (seed 0, as used by zstd). */
export function xxhash64(data: Uint8Array, seed = 0n): bigint {
  const len = data.length
  const seedBig = BigInt(seed)
  let i = 0
  let h: bigint

  if (len >= 32) {
    let v1 = (seedBig + P1 + P2) & MASK
    let v2 = (seedBig + P2) & MASK
    let v3 = seedBig
    let v4 = (seedBig - P1) & MASK
    const limit = len - 32
    do {
      v1 = round(v1, readLE64(data, i))
      v2 = round(v2, readLE64(data, i + 8))
      v3 = round(v3, readLE64(data, i + 16))
      v4 = round(v4, readLE64(data, i + 24))
      i += 32
    } while (i <= limit)
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) & MASK
    h = mergeRound(h, v1)
    h = mergeRound(h, v2)
    h = mergeRound(h, v3)
    h = mergeRound(h, v4)
  } else {
    h = (seedBig + P5) & MASK
  }

  h = (h + BigInt(len)) & MASK

  while (i + 8 <= len) {
    h ^= round(0n, readLE64(data, i))
    h = (rotl(h, 27) * P1 + P4) & MASK
    i += 8
  }
  if (i + 4 <= len) {
    h ^= (readLE32(data, i) * P1) & MASK
    h = (rotl(h, 23) * P2 + P3) & MASK
    i += 4
  }
  while (i < len) {
    h ^= (BigInt(data[i]!) * P5) & MASK
    h = (rotl(h, 11) * P1) & MASK
    i++
  }

  h ^= h >> 33n
  h = (h * P2) & MASK
  h ^= h >> 29n
  h = (h * P3) & MASK
  h ^= h >> 32n
  return h
}

/** The 32-bit value stored in a zstd frame's Content_Checksum field. */
export function zstdChecksum(data: Uint8Array): number {
  return Number(xxhash64(data) & 0xffffffffn)
}
