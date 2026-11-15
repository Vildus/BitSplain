/**
 * PNG scanline filters (W3C PNG 3rd edition, §9 "Filtering").
 *
 * Every scanline is prefixed with one filter-type byte; the decoder reverses
 * the filter to reconstruct raw bytes. a/b/c are the reconstructed bytes to
 * the left / above / upper-left; "left" distances use bpp (bytes per pixel,
 * or 1 when the bit depth is below 8).
 */

export const FILTER_NAMES = ['None', 'Sub', 'Up', 'Average', 'Paeth'] as const
export type FilterType = 0 | 1 | 2 | 3 | 4

export function filterName(type: number): string {
  return FILTER_NAMES[type] ?? `invalid (${type})`
}

/** The Paeth predictor (§9.4): nearest of a, b, a+b−c. */
export function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Reverses one filter in place over `row` (filtered → reconstructed). */
export function unfilterRow(
  filterType: FilterType,
  row: Uint8Array,
  previous: Uint8Array | null,
  bpp: number,
): void {
  switch (filterType) {
    case 0: // None
      return
    case 1: // Sub: Recon(x) = Filt(x) + Recon(a)
      for (let i = bpp; i < row.length; i++) {
        row[i] = (row[i]! + row[i - bpp]!) & 0xff
      }
      return
    case 2: // Up: Recon(x) = Filt(x) + Recon(b)
      if (!previous) return
      for (let i = 0; i < row.length; i++) {
        row[i] = (row[i]! + previous[i]!) & 0xff
      }
      return
    case 3: // Average: Recon(x) = Filt(x) + floor((Recon(a) + Recon(b)) / 2)
      for (let i = 0; i < row.length; i++) {
        const left = i >= bpp ? row[i - bpp]! : 0
        const up = previous ? previous[i]! : 0
        row[i] = (row[i]! + Math.floor((left + up) / 2)) & 0xff
      }
      return
    case 4: // Paeth
      for (let i = 0; i < row.length; i++) {
        const left = i >= bpp ? row[i - bpp]! : 0
        const up = previous ? previous[i]! : 0
        const upperLeft = previous && i >= bpp ? previous[i - bpp]! : 0
        row[i] = (row[i]! + paethPredictor(left, up, upperLeft)) & 0xff
      }
      return
  }
}

/**
 * The bytes-per-pixel stride used by the left-neighbor filters: the sample
 * count per pixel rounded up — but always 1 for bit depths below 8 (§7.3
 * "Filtering ... on byte sequences"; sub-byte pixels have no byte-aligned
 * left neighbor).
 */
export function filterBpp(bytesPerPixel: number, bitDepth: number): number {
  return bitDepth < 8 ? 1 : bytesPerPixel
}
