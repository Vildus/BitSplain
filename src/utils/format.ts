/** Formatting helpers (pure, unit-tested). */

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

/** "byte 42, bit 3" from an absolute bit position. */
export function formatBitPosition(bit: number): string {
  const byte = Math.floor(bit / 8)
  const offset = bit % 8
  if (offset === 0) return `byte ${byte}`
  return `byte ${byte}, bit ${offset}`
}

/** Two-digit uppercase hex byte. */
export function hex(byte: number): string {
  return byte.toString(16).padStart(2, '0').toUpperCase()
}

/** Hex dump of raw bytes with spaces. */
export function hexList(bytes: number[] | Uint8Array): string {
  return [...bytes].map(hex).join(' ')
}

/** 32-bit value as 8-digit hex. */
export function hex32(value: number): string {
  return (value >>> 0).toString(16).padStart(8, '0')
}

/** Render an output byte for text display (latin-1, printable or ·). */
export function displayChar(byte: number): string {
  if (byte >= 0x20 && byte < 0x7f) return String.fromCharCode(byte)
  if (byte === 0x0a) return '⏎'
  if (byte === 0x09) return '⇥'
  return '·'
}

/**
 * Display token for a literal byte in Huffman tables: printable chars as
 * themselves, '<space>' for a space (a bare space is invisible), named
 * escapes for newline/tab, and hex for everything else.
 */
export function literalMeaning(byte: number): string {
  if (byte === 0x20) return '<space>'
  if (byte === 0x0a) return 'newline'
  if (byte === 0x09) return 'tab'
  if (byte > 0x20 && byte < 0x7f) return String.fromCharCode(byte)
  return `0x${byte.toString(16).padStart(2, '0')}`
}

/** Group a binary string into nibble-separated quartets for readability. */
export function groupBinary(code: string): string {
  return code.replace(/(.{4})(?=.)/g, '$1 ')
}
