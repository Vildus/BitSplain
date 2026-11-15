/**
 * CRC-64 as used by the .xz format: reflected, polynomial
 * 0xC96C5795D7870F42, init/final XOR 0xFFFFFFFFFFFFFFFF (the "ECMA-182"
 * variant xz uses). Verified against the reference C code in the spec.
 */

const POLY = 0xc96c5795d7870f42n

const TABLE = (() => {
  const table = new BigUint64Array(256)
  for (let i = 0n; i < 256n; i++) {
    let crc = i
    for (let j = 0; j < 8; j++) {
      crc = crc & 1n ? (crc >> 1n) ^ POLY : crc >> 1n
    }
    table[Number(i)] = crc
  }
  return table
})()

export function crc64(bytes: Uint8Array): bigint {
  let crc = 0xffffffffffffffffn
  for (let i = 0; i < bytes.length; i++) {
    const index = (bytes[i]! ^ Number(crc & 0xffn)) & 0xff
    crc = TABLE[index]! ^ (crc >> 8n)
  }
  return (crc ^ 0xffffffffffffffffn) & 0xffffffffffffffffn
}
