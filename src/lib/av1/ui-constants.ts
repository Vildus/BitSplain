/** AV1 display vocabulary for the UI chunk: mode/reference/partition
 *  names, transform names and deterministic map colors. Kept out of
 *  the decoder so the panels share one honest legend. */
import type { Av1BlockInfo } from './frame-decoder'

export const AV1_INTRA_MODE_NAMES = [
  'DC', 'vertical', 'horizontal', 'D45', 'D135', 'D113', 'D157', 'D203', 'D67',
  'smooth', 'smooth-v', 'smooth-h', 'paeth',
]
export const AV1_UV_MODE_NAMES = [...AV1_INTRA_MODE_NAMES, 'CfL']

export const AV1_REF_FRAME_NAMES = [
  'intra', 'last', 'last2', 'last3', 'golden', 'bwdref', 'altref2', 'altref',
]

export const AV1_INTER_MODE_NAMES: Record<number, string> = {
  13: 'NEARESTMV',
  14: 'NEARMV',
  15: 'GLOBALMV',
  16: 'NEWMV',
  17: 'NEAREST_NEAREST',
  18: 'NEAR_NEAR',
  19: 'NEAREST_NEW',
  20: 'NEW_NEAREST',
  21: 'NEAR_NEW',
  22: 'NEW_NEAR',
  23: 'GLOBAL_GLOBAL',
  24: 'NEW_NEW',
}

export const AV1_PARTITION_NAMES = [
  'none', 'horizontal', 'vertical', 'split', 'horz A', 'horz B',
  'vert A', 'vert B', 'horz 4', 'vert 4',
]

export const AV1_BLOCK_SIZE_NAMES = [
  '4×4', '4×8', '8×4', '8×8', '8×16', '16×8', '16×16', '16×32',
  '32×16', '32×32', '32×64', '64×32', '64×64', '64×128', '128×64',
  '128×128', '4×16', '16×4', '8×32', '32×8', '16×64', '64×16',
]

export const AV1_TX_SIZE_NAMES = [
  '4×4', '8×8', '16×16', '32×32', '64×64', '4×8', '8×4', '8×16', '16×8',
  '16×32', '32×16', '32×64', '64×32', '4×16', '16×4', '8×32', '32×8',
  '16×64', '64×16',
]

export const AV1_TX_TYPE_NAMES = [
  'DCT_DCT', 'ADST_DCT', 'DCT_ADST', 'ADST_ADST',
  'FLIPADST_DCT', 'DCT_FLIPADST', 'FLIPADST_FLIPADST',
  'IDTX', 'V_DCT', 'H_DCT', 'V_ADST', 'H_ADST', 'V_FLIPADST', 'H_FLIPADST',
]

export const AV1_MOTION_MODE_NAMES = ['simple', 'OBMC', 'warped causal']
export const AV1_INTERP_FILTER_NAMES = ['eight-tap', 'eight-tap-smooth', 'eight-tap-sharp', 'bilinear']
export const AV1_COMPOUND_TYPE_NAMES = [
  'average', 'distance-weighted', 'wedge', 'difference-weighted',
]
export const AV1_INTERINTRA_MODE_NAMES = ['DC', 'vertical', 'horizontal', 'smooth']

export const AV1_INTRA_COLOR: [number, number, number] = [100, 116, 139]
/** Intra block copy predicts from the current frame, not a reference. */
export const AV1_INTRABC_COLOR: [number, number, number] = [250, 204, 21]
/** Reference-type colors (1..7). LAST is amber like the other video
 *  formats; the additional AV1 reference types fan out around it. */
export const AV1_REF_COLORS: Record<number, [number, number, number]> = {
  1: [245, 158, 11],
  2: [239, 68, 68],
  3: [132, 204, 22],
  4: [56, 189, 248],
  5: [167, 139, 250],
  6: [20, 184, 166],
  7: [244, 114, 182],
}

/** Reference-tinted chip styles for the Image/Motion tabs. The active
 *  chip is a full fill; an idle chip is a colored outline. */
export const AV1_REF_ACTIVE: Record<number, string> = {
  1: 'border-amber-500 bg-amber-600 text-white',
  2: 'border-red-500 bg-red-600 text-white',
  3: 'border-lime-500 bg-lime-600 text-white',
  4: 'border-sky-500 bg-sky-600 text-white',
  5: 'border-violet-500 bg-violet-600 text-white',
  6: 'border-teal-500 bg-teal-600 text-white',
  7: 'border-pink-500 bg-pink-600 text-white',
}
export const AV1_REF_IDLE: Record<number, string> = {
  1: 'border-amber-800 text-amber-300 hover:border-amber-600',
  2: 'border-red-800 text-red-300 hover:border-red-600',
  3: 'border-lime-800 text-lime-300 hover:border-lime-600',
  4: 'border-sky-800 text-sky-300 hover:border-sky-600',
  5: 'border-violet-800 text-violet-300 hover:border-violet-600',
  6: 'border-teal-800 text-teal-300 hover:border-teal-600',
  7: 'border-pink-800 text-pink-300 hover:border-pink-600',
}

/** Segment ids 0..7 — a distinct categorical palette, deliberately
 *  unrelated to the reference colors so a segment map cannot be read as
 *  a reference map. */
export const AV1_SEGMENT_COLORS: [number, number, number][] = [
  [56, 189, 248], [251, 146, 60], [52, 211, 153], [244, 114, 182],
  [167, 139, 250], [250, 204, 21], [45, 212, 191], [251, 113, 133],
]

const MODE_PALETTE: [number, number, number][] = [
  [56, 189, 248], [129, 140, 248], [167, 139, 250], [192, 132, 252],
  [244, 114, 182], [251, 113, 133], [251, 146, 60], [250, 204, 21],
  [163, 230, 53], [52, 211, 153], [45, 212, 191], [34, 211, 238],
  [96, 165, 250], [148, 163, 184],
]
/** A monotonic blue→green→orange ramp for size legends. The AV1
 *  bsize/tx-size enums are NOT geometric order (64×16 follows 16×64,
 *  and the extended block sizes follow 128×128), so the legends sort by
 *  area/width and assign this ramp in that order. */
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360 / 360
  if (s === 0) {
    const v = Math.round(l * 255)
    return [v, v, v]
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const channel = (t: number): number => {
    let x = t
    if (x < 0) x += 1
    if (x > 1) x -= 1
    if (x < 1 / 6) return p + (q - p) * 6 * x
    if (x < 1 / 2) return q
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6
    return p
  }
  return [
    Math.round(channel(hue + 1 / 3) * 255),
    Math.round(channel(hue) * 255),
    Math.round(channel(hue - 1 / 3) * 255),
  ]
}
function sizeGradient(count: number): [number, number, number][] {
  return Array.from({ length: count }, (_, i) => {
    const t = count <= 1 ? 0 : i / (count - 1)
    return hslToRgb(215 - 200 * t, 0.76, 0.44 + 0.1 * t)
  })
}
function sizeOrder(names: string[]): number[] {
  const dims = (label: string): [number, number] => {
    const [w, h] = label.split('×').map(Number)
    return [w!, h!]
  }
  return names
    .map((label, index) => ({ label, index }))
    .sort((a, b) => {
      const [aw, ah] = dims(a.label)
      const [bw, bh] = dims(b.label)
      return aw * ah - bw * bh || aw - bw || ah - bh || a.index - b.index
    })
    .map((entry) => entry.index)
}

/** Enum indices in geometric (area, then width) order for the legends. */
export const AV1_BLOCK_SIZE_ORDER = sizeOrder(AV1_BLOCK_SIZE_NAMES)
export const AV1_TX_SIZE_ORDER = sizeOrder(AV1_TX_SIZE_NAMES)
const BLOCK_SIZE_RANK = new Map(AV1_BLOCK_SIZE_ORDER.map((enumIndex, rank) => [enumIndex, rank]))
const TX_SIZE_RANK = new Map(AV1_TX_SIZE_ORDER.map((enumIndex, rank) => [enumIndex, rank]))
const SIZE_PALETTE = sizeGradient(AV1_BLOCK_SIZE_NAMES.length)
const TX_SIZE_PALETTE = sizeGradient(AV1_TX_SIZE_NAMES.length)
/** Transform TYPES are categorical, not sizes — keep a distinct palette. */
const TX_TYPE_PALETTE: [number, number, number][] = [
  [56, 189, 248], [129, 140, 248], [167, 139, 250], [244, 114, 182],
  [251, 146, 60], [250, 204, 21], [52, 211, 153], [34, 211, 238],
  [96, 165, 250], [148, 163, 184], [163, 230, 53], [251, 113, 133],
  [45, 212, 191], [251, 191, 36],
]

export type Av1ColorMode =
  | 'partition'
  | 'ymode'
  | 'uvmode'
  | 'skip'
  | 'tx'
  | 'txtype'
  | 'ref'
  | 'motion'
  | 'compound'
  | 'segment'

export function av1BlockColor(
  block: Av1BlockInfo,
  mode: Av1ColorMode,
): [number, number, number] {
  switch (mode) {
    case 'partition':
      return SIZE_PALETTE[BLOCK_SIZE_RANK.get(block.bsize) ?? 0]!
    case 'ymode':
      return block.useIntrabc
        ? AV1_INTRABC_COLOR
        : block.isInter
          ? [56, 189, 248]
          : MODE_PALETTE[block.mode % MODE_PALETTE.length]!
    case 'uvmode':
      return block.useIntrabc
        ? AV1_INTRABC_COLOR
        : block.isInter
          ? [56, 189, 248]
          : MODE_PALETTE[block.uvMode % MODE_PALETTE.length]!
    case 'skip':
      return block.skip ? [20, 184, 166] : [51, 65, 85]
    case 'tx':
      return TX_SIZE_PALETTE[TX_SIZE_RANK.get(block.txSize) ?? 0]!
    case 'txtype':
      return TX_TYPE_PALETTE[(block.txType ?? 0) % TX_TYPE_PALETTE.length]!
    case 'ref':
      return block.useIntrabc
        ? AV1_INTRABC_COLOR
        : block.isInter
          ? (AV1_REF_COLORS[block.refFrame] ?? AV1_INTRA_COLOR)
          : AV1_INTRA_COLOR
    case 'motion':
      return block.useIntrabc
        ? AV1_INTRABC_COLOR
        : block.motionMode === 1
          ? [52, 211, 153]
          : block.motionMode === 2
            ? [244, 114, 182]
            : block.isInter
              ? [56, 189, 248]
              : AV1_INTRA_COLOR
    case 'compound':
      return block.interIntra
        ? [45, 212, 191]
        : block.refFrame1 > 0
          ? [167, 139, 250]
          : block.isInter
            ? [56, 189, 248]
            : AV1_INTRA_COLOR
    case 'segment':
      return AV1_SEGMENT_COLORS[block.segmentId % AV1_SEGMENT_COLORS.length]!
  }
}

export function av1Css(color: [number, number, number]): string {
  return `rgb(${color[0]},${color[1]},${color[2]})`
}

export function av1Legend(
  mode: Av1ColorMode,
): { label: string; color: [number, number, number] }[] {
  switch (mode) {
    case 'partition':
      return AV1_BLOCK_SIZE_ORDER.map((enumIndex, rank) => ({
        label: AV1_BLOCK_SIZE_NAMES[enumIndex]!,
        color: SIZE_PALETTE[rank]!,
      }))
    case 'ymode':
      return AV1_INTRA_MODE_NAMES.map((label, i) => ({
        label,
        color: MODE_PALETTE[i % MODE_PALETTE.length]!,
      }))
    case 'uvmode':
      return AV1_UV_MODE_NAMES.map((label, i) => ({
        label,
        color: MODE_PALETTE[i % MODE_PALETTE.length]!,
      }))
    case 'skip':
      return [
        { label: 'skip (no residual)', color: [20, 184, 166] },
        { label: 'coded', color: [51, 65, 85] },
      ]
    case 'tx':
      return AV1_TX_SIZE_ORDER.map((enumIndex, rank) => ({
        label: AV1_TX_SIZE_NAMES[enumIndex]!,
        color: TX_SIZE_PALETTE[rank]!,
      }))
    case 'txtype':
      return AV1_TX_TYPE_NAMES.map((label, i) => ({
        label,
        color: TX_TYPE_PALETTE[i % TX_TYPE_PALETTE.length]!,
      }))
    case 'ref':
      return [
        ...Object.entries(AV1_REF_COLORS).map(([id, color]) => ({
          label: AV1_REF_FRAME_NAMES[Number(id)]!,
          color,
        })),
        { label: 'intra block copy', color: AV1_INTRABC_COLOR },
        { label: 'intra', color: AV1_INTRA_COLOR },
      ]
    case 'motion':
      return [
        { label: 'simple', color: [56, 189, 248] },
        { label: 'OBMC', color: [52, 211, 153] },
        { label: 'warped causal', color: [244, 114, 182] },
        { label: 'intra block copy', color: AV1_INTRABC_COLOR },
        { label: 'intra', color: AV1_INTRA_COLOR },
      ]
    case 'compound':
      return [
        { label: 'single reference', color: [56, 189, 248] },
        { label: 'compound', color: [167, 139, 250] },
        { label: 'inter-intra', color: [45, 212, 191] },
        { label: 'intra', color: AV1_INTRA_COLOR },
      ]
    case 'segment':
      return AV1_SEGMENT_COLORS.map((color, i) => ({ label: `segment ${i}`, color }))
  }
}

export function av1RefName(refFrame: number): string {
  return AV1_REF_FRAME_NAMES[refFrame] ?? `ref ${refFrame}`
}