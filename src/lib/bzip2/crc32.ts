/**
 * bzip2's CRC-32: the classic non-reflected variant — polynomial
 * 0x04C11DB7 applied MSB-first (unlike gzip's reflected CRC-32), register
 * initialized to 0xFFFFFFFF and finalized by complement.
 */

const TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let crc = i << 24
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80000000 ? ((crc << 1) ^ 0x04c11db7) >>> 0 : (crc << 1) >>> 0
    }
    table[i] = crc >>> 0
  }
  return table
})()

export function bzCrc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0xffffffff
  for (let i = start; i < end; i++) {
    crc = ((crc << 8) ^ TABLE[(crc >>> 24) ^ bytes[i]!]!) >>> 0
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** The stream-level combined CRC: rotate left one bit, then xor the block. */
export function combineCrc(combined: number, blockCrc: number): number {
  return (((combined << 1) | (combined >>> 31)) ^ blockCrc) >>> 0
}
