/** AV1 inverse quantization matrices (decoder chunk).
 *
 *  The matrices are libaom's `iwt_matrix_ref`, generated into tables.ts.
 *  Only the dequantizer is needed: a matrix level weights the ordinary
 *  DC/AC dequantizer per coefficient position. A 1D or identity
 *  transform always uses the flat (unweighted) dequantizer, exactly as
 *  libaom's `av1_get_iqmatrix` does. */
import { av1IwtMatrixRef, av1TxSizeHigh, av1TxSizeWide } from './tables'

const AOM_QM_BITS = 5
export const AV1_NUM_QM_LEVELS = 16

/** libaom's av1_get_adjusted_tx_size: 64-wide/high transforms reuse the
 *  32-pixel matrix of the same other dimension. */
export function av1AdjustedQmTxSize(txSize: number): number {
  if (txSize === 4 || txSize === 11 || txSize === 12) return 3 // 64x64/64x32/32x64 -> 32x32
  if (txSize === 17) return 9 // 64x16 -> 32x16
  if (txSize === 18) return 10 // 16x64 -> 16x32
  return txSize
}

const QM_OFFSETS = (() => {
  const offsets = new Int32Array(19).fill(-1)
  let current = 0
  for (let tx = 0; tx < 19; tx++) {
    const adjusted = av1AdjustedQmTxSize(tx)
    if (tx === adjusted) {
      offsets[tx] = current
      current += av1TxSizeWide[tx]! * av1TxSizeHigh[tx]!
    }
  }
  if (current !== 3344) throw new Error(`AV1 qmatrix layout mismatch: ${current}`)
  for (let tx = 0; tx < 19; tx++) {
    if (offsets[tx]! < 0) offsets[tx] = offsets[av1AdjustedQmTxSize(tx)]!
  }
  return offsets
})()

/** The byte offset of a transform size's matrix in a 3344-entry plane. */
export function av1QMatrixOffset(txSize: number): number {
  return QM_OFFSETS[txSize]!
}

/** Apply the quantization matrix to a base DC/AC dequantizer.
 *  `plane` 0 uses the luma matrix; U and V share the chroma matrix. */
export function av1QMatrixDequant(
  baseDq: number,
  qmLevel: number,
  plane: number,
  txSize: number,
  txType: number,
  coeffPos: number,
  enabled: boolean,
): number {
  if (!enabled || qmLevel < 0 || qmLevel >= AV1_NUM_QM_LEVELS - 1 || txType >= 9) {
    return baseDq
  }
  const matrix = av1IwtMatrixRef[qmLevel]![plane === 0 ? 0 : 1]!
  const weight = matrix[av1QMatrixOffset(txSize) + coeffPos]!
  return ((weight * baseDq) + (1 << (AOM_QM_BITS - 1))) >> AOM_QM_BITS
}