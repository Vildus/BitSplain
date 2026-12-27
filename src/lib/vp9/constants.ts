/** VP9 block/partition constants and the small lookup helpers the
 *  decoder and the UI share. The large tables are generated into
 *  tables.ts; these are the structural enums and names. */

export const BLOCK_NAMES = [
  '4×4', '4×8', '8×4', '8×8', '8×16', '16×8', '16×16',
  '16×32', '32×16', '32×32', '32×64', '64×32', '64×64',
] as const

export const PARTITION_NAMES = ['none', 'horizontal', 'vertical', 'split'] as const

export const TX_SIZE_NAMES = ['4×4', '8×8', '16×16', '32×32'] as const

export const TX_TYPE_NAMES = ['DCT_DCT', 'ADST_DCT', 'DCT_ADST', 'ADST_ADST'] as const

export const INTRA_MODE_NAMES = [
  'DC_PRED', 'V_PRED', 'H_PRED', 'D45_PRED', 'D135_PRED',
  'D117_PRED', 'D153_PRED', 'D207_PRED', 'D63_PRED', 'TM_PRED',
] as const

export const INTER_MODE_NAMES = ['NEARESTMV', 'NEARMV', 'ZEROMV', 'NEWMV'] as const

export const REF_FRAME_NAMES = ['intra', 'last', 'golden', 'alt-ref'] as const

export const INTERP_FILTER_NAMES = [
  'eighttap', 'smooth', 'sharp', 'bilinear', 'switchable',
] as const

export const SEG_FEATURE_NAMES = ['quantizer', 'loop filter', 'reference frame', 'skip'] as const

export const PLANE_NAMES = ['Y', 'U', 'V'] as const

/** Block dimensions in pixels, [width, height], indexed by BLOCK_SIZE. */
export const BLOCK_DIMS: readonly (readonly [number, number])[] = [
  [4, 4], [4, 8], [8, 4], [8, 8], [8, 16], [16, 8], [16, 16],
  [16, 32], [32, 16], [32, 32], [32, 64], [64, 32], [64, 64],
]

/** The four partition outcomes for a parent block size index. */
export function partitionSubsize(partition: number, bsize: number): number {
  const table = VP9_SUBSIZE_LOOKUP[partition]
  return table?.[bsize] ?? 13
}

/** The partition type a parent block takes for a given child bsize
 *  (used to derive partition trees for the UI). */
export function partitionForChild(parent: number, child: number): number {
  const row = VP9_PARTITION_LOOKUP[parent]
  return row?.[child] ?? 4
}

/** Number of 8×8 mode-info cells a block spans. */
export function miWidth(bsize: number): number {
  return VP9_NUM_8X8_BLOCKS_WIDE_LOOKUP[bsize] ?? 1
}
export function miHeight(bsize: number): number {
  return VP9_NUM_8X8_BLOCKS_HIGH_LOOKUP[bsize] ?? 1
}

/** The max transform size for a block size. */
export function maxTxSize(bsize: number): number {
  return VP9_MAX_TXSIZE_LOOKUP[bsize] ?? 0
}

/** The chroma transform size for a luma tx size and subsampling. */
export function uvTxSize(bsize: number, txSize: number, subsamplingX: number, subsamplingY: number): number {
  return VP9_UV_TXSIZE_LOOKUP[bsize]?.[txSize]?.[subsamplingX]?.[subsamplingY] ?? 0
}

/** The block size that carries a transform of this size (4×4, 8×8, …). */
export function txSizeToBsize(txSize: number): number {
  return VP9_TXSIZE_TO_BSIZE[txSize] ?? 0
}

/** The transform type an intra mode uses (for coefficient scan/type). */
export function intraModeToTxType(mode: number): number {
  return VP9_INTRA_MODE_TO_TX_TYPE[mode] ?? 0
}

/** Transform block dimensions in pixels. */
export function txDims(txSize: number): [number, number] {
  const side = 4 << txSize
  return [side, side]
}

// Imported at the bottom to keep the helpers above readable; the
// generated tables are pure constants.
import {
  VP9_SUBSIZE_LOOKUP,
  VP9_PARTITION_LOOKUP,
  VP9_NUM_8X8_BLOCKS_WIDE_LOOKUP,
  VP9_NUM_8X8_BLOCKS_HIGH_LOOKUP,
  VP9_MAX_TXSIZE_LOOKUP,
  VP9_UV_TXSIZE_LOOKUP,
  VP9_TXSIZE_TO_BSIZE,
  VP9_INTRA_MODE_TO_TX_TYPE,
} from './tables'
