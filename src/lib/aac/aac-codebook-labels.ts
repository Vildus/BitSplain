/** Labels for the generated AAC Huffman tables — the tree leaves and
 *  code lists must explain WHAT a code produces, not just its symbol
 *  index (the "68785 of WHAT?" rule). */

/** A tuple preview from the packed vector code. Sign-coded codebooks
 *  show magnitudes with a ± marker; the actual signs are side bits on
 *  the step and are shown there. */
export function aacSpectralTuplePreview(codebook: number, vectorCode: number): string {
  if (codebook <= 2) {
    const table = [-1, 0, 1]
    const values = [0, 1, 2, 3].map((i) => table[(vectorCode >> (2 * i)) & 3] ?? '?')
    return `[${values.join(', ')}]`
  }
  if (codebook <= 4) {
    const values = [0, 1, 2, 3].map((i) => {
      const magnitude = (vectorCode >> (2 * i)) & 3
      return magnitude === 0 ? '0' : `±${magnitude}`
    })
    return `[${values.join(', ')}]`
  }
  if (codebook <= 6) {
    const values = [0, 1].map((i) => ((vectorCode >> (4 * i)) & 15) - 4)
    return `[${values.join(', ')}]`
  }
  if (codebook <= 10) {
    const values = [0, 1].map((i) => {
      const magnitude = (vectorCode >> (4 * i)) & 15
      return magnitude === 0 ? '0' : `±${magnitude}`
    })
    return `[${values.join(', ')}]`
  }
  const escapeMask = vectorCode >> 8
  const values = [0, 1].map((i) => {
    if (escapeMask & (1 << i)) return 'esc'
    const magnitude = (vectorCode >> (4 * i)) & 15
    return magnitude === 0 ? '0' : `±${magnitude}`
  })
  return `[${values.join(', ')}]`
}

/** "quad" for codebooks 1–4, "pair" for 5–11. */
export function aacSpectralShape(codebook: number): 'quad' | 'pair' {
  return codebook <= 4 ? 'quad' : 'pair'
}

/** A scalefactor symbol's meaning: symbol 60 is the zero delta. */
export function aacScalefactorSymbolLabel(symbol: number): string {
  const delta = symbol - 60
  return `symbol ${symbol} (Δ ${delta >= 0 ? '+' : ''}${delta})`
}
/** Compact tree-leaf label (no brackets) for dense codebooks. */
export function aacSpectralTupleCompact(codebook: number, vectorCode: number): string {
  const preview = aacSpectralTuplePreview(codebook, vectorCode)
  return preview.startsWith('[') && preview.endsWith(']') ? preview.slice(1, -1) : preview
}
