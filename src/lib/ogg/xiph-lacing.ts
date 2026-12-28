/**
 * Xiph lacing sizes: a size is a run of 255-byte units followed by a
 * remainder (0..254). A size of exactly 255 is `ff 00`; 256 is `ff 01`.
 * Used by Ogg-style CodecPrivate headers and Matroska's Xiph lace type.
 */
export function readXiphLacedSizes(
  bytes: Uint8Array,
  at: number,
  count: number,
  end: number,
): { sizes: number[]; at: number } | null {
  const sizes: number[] = []
  for (let i = 0; i < count; i++) {
    let size = 0
    for (;;) {
      if (at >= end) return null
      const value = bytes[at++]!
      size += value
      if (value < 255) break
    }
    sizes.push(size)
  }
  return { sizes, at }
}

/** Encode sizes the Xiph way (the inverse of readXiphLacedSizes). */
export function writeXiphLacedSizes(sizes: readonly number[]): number[] {
  const out: number[] = []
  for (const size of sizes) {
    let left = size
    while (left >= 255) {
      out.push(255)
      left -= 255
    }
    out.push(left)
  }
  return out
}