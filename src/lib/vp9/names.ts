/** VP9 display names shared by the lazy decoder and the core step
 *  description. Kept separate from the decoder's lookup tables so the
 *  initial bundle carries only the labels it needs to render a step,
 *  not the VP9 constant/table payload. */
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