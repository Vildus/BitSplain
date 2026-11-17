/**
 * FLAC checksums (RFC 9639): CRC-8 for frame headers, CRC-16 for whole
 * frames. Both are the plain (non-reflected) CRCs with the polynomials
 * x⁸+x²+x+1 and x¹⁶+x¹⁵+x²+1, initialized with zero.
 */

const CRC8_POLY = 0x07
const CRC16_POLY = 0x8005

export function crc8(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0
  for (let i = start; i < end; i++) {
    crc ^= bytes[i]!
    for (let b = 0; b < 8; b++) {
      crc = crc & 0x80 ? ((crc << 1) ^ CRC8_POLY) & 0xff : (crc << 1) & 0xff
    }
  }
  return crc
}

export function crc16(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0
  for (let i = start; i < end; i++) {
    crc ^= bytes[i]! << 8
    for (let b = 0; b < 8; b++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ CRC16_POLY) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc
}

/** MD5 (RFC 1321) — used for the STREAMINFO checksum of the decoded audio. */
export function md5(bytes: Uint8Array): Uint8Array {
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
    14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15,
    21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ]
  const K = new Uint32Array(64)
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32)

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476

  const blocks = Math.ceil((bytes.length + 9) / 64)
  const block = new Uint8Array(64)
  const M = new Uint32Array(16)

  for (let b = 0; b < blocks; b++) {
    const start = b * 64
    const inBlock = Math.min(64, bytes.length - start)
    block.fill(0)
    block.set(bytes.subarray(start, start + inBlock))
    if (inBlock < 64) block[inBlock] = 0x80
    if (b === blocks - 1) {
      const bitLen = bytes.length * 8
      block[56] = bitLen & 0xff
      block[57] = (bitLen >>> 8) & 0xff
      block[58] = (bitLen >>> 16) & 0xff
      block[59] = (bitLen >>> 24) & 0xff
      block[60] = Math.floor(bitLen / 2 ** 32) & 0xff
      block[61] = Math.floor(bitLen / 2 ** 40) & 0xff
      block[62] = Math.floor(bitLen / 2 ** 48) & 0xff
      block[63] = Math.floor(bitLen / 2 ** 56) & 0xff
    }
    for (let i = 0; i < 16; i++) {
      M[i] =
        block[i * 4]! | (block[i * 4 + 1]! << 8) | (block[i * 4 + 2]! << 16) | (block[i * 4 + 3]! << 24)
    }
    let [A, B, C, D] = [a0, b0, c0, d0]
    for (let i = 0; i < 64; i++) {
      let F: number
      let g: number
      if (i < 16) {
        F = (B & C) | (~B & D)
        g = i
      } else if (i < 32) {
        F = (D & B) | (~D & C)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        F = B ^ C ^ D
        g = (3 * i + 5) % 16
      } else {
        F = C ^ (B | ~D)
        g = (7 * i) % 16
      }
      F = (F + A + K[i]! + M[g]!) >>> 0
      A = D
      D = C
      C = B
      B = (B + ((F << S[i]!) | (F >>> (32 - S[i]!)))) >>> 0
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }

  const out = new Uint8Array(16)
  const words = [a0, b0, c0, d0]
  for (let i = 0; i < 4; i++) {
    out[i * 4] = words[i]! & 0xff
    out[i * 4 + 1] = (words[i]! >>> 8) & 0xff
    out[i * 4 + 2] = (words[i]! >>> 16) & 0xff
    out[i * 4 + 3] = (words[i]! >>> 24) & 0xff
  }
  return out
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}
