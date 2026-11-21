/**
 * GIF interlacing: the LZW stream delivers pixels row-grouped in four
 * passes (rows 0,8,16,… then 4,12,… then 2,6,… then 1,3,5,…) — the
 * Adam7 idea with four passes instead of seven. This maps decode-order
 * positions to raster positions.
 */

export const INTERLACE_PASSES: readonly [number, number][] = [
  [0, 8],
  [4, 8],
  [2, 4],
  [1, 2],
]

/** Decode-order position → raster position (identity for non-interlaced). */
export function interlaceDest(width: number, height: number): Int32Array {
  const map = new Int32Array(width * height)
  let p = 0
  for (const [start, step] of INTERLACE_PASSES) {
    for (let row = start; row < height; row += step) {
      const base = row * width
      for (let col = 0; col < width; col++) map[p++] = base + col
    }
  }
  return map
}

/** Raster position → decode-order position (the inverse map). */
export function interlaceSource(width: number, height: number): Int32Array {
  const dest = interlaceDest(width, height)
  const inverse = new Int32Array(width * height)
  for (let p = 0; p < dest.length; p++) inverse[dest[p]!] = p
  return inverse
}
