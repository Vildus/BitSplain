/**
 * CRC-32 (ISO 3309, as used by gzip — RFC 1952 section 2.3.1) and the
 * 16-bit header checksum FHCRC (the low 16 bits of the CRC-32 of the header
 * bytes preceding it).
 */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

/** Incremental CRC-32. Feed bytes chunk by chunk; call `.finish()` for the value. */
export class Crc32 {
  private state = 0xffffffff

  update(data: Uint8Array): this {
    let c = this.state
    for (let i = 0; i < data.length; i++) {
      c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
    }
    this.state = c
    return this
  }

  finish(): number {
    return (this.state ^ 0xffffffff) >>> 0
  }
}

export function crc32(data: Uint8Array): number {
  return new Crc32().update(data).finish()
}
