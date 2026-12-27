/** Shared VP9 map/overlay colors. The reference language matches the
 *  Image tab chips and the Motion tab: last amber, golden sky,
 *  alt-ref violet, intra slate; the mode views use the same palette
 *  as the Macroblocks tab so the two surfaces cannot drift. */
import type { Vp9DecodedBlock } from './block-walk'
import {
  BLOCK_NAMES,
  INTRA_MODE_NAMES,
  REF_FRAME_NAMES,
  TX_SIZE_NAMES,
  TX_TYPE_NAMES,
} from './constants'

export type Vp9Rgb = readonly [number, number, number]

export const VP9_PALETTE: readonly Vp9Rgb[] = [
  [56, 189, 248], [245, 158, 11], [167, 139, 250], [52, 211, 153],
  [251, 113, 133], [250, 204, 21], [45, 212, 191], [244, 114, 182],
  [129, 140, 248], [163, 230, 53], [251, 146, 60], [148, 163, 184], [226, 232, 240],
]

export const VP9_REF_COLORS: Record<number, Vp9Rgb> = {
  1: [245, 158, 11],
  2: [56, 189, 248],
  3: [167, 139, 250],
}
export const VP9_INTRA_COLOR: Vp9Rgb = [100, 116, 139]
export const VP9_INTER_COLOR: Vp9Rgb = [56, 189, 248]
export const VP9_SKIP_COLOR: Vp9Rgb = [45, 55, 72]
export const VP9_CODED_COLOR: Vp9Rgb = [5, 150, 105]

export type Vp9ColorMode = 'partition' | 'ymode' | 'uvmode' | 'segment' | 'skip' | 'tx' | 'ref'

export function vp9BlockColor(block: Vp9DecodedBlock, view: Vp9ColorMode): Vp9Rgb {
  switch (view) {
    case 'partition':
      return VP9_PALETTE[block.bsize % VP9_PALETTE.length]!
    case 'ymode':
      return block.isInter ? VP9_INTER_COLOR : VP9_PALETTE[block.mode % VP9_PALETTE.length]!
    case 'uvmode':
      return VP9_PALETTE[(block.uvMode ?? 0) % VP9_PALETTE.length]!
    case 'segment':
      return VP9_PALETTE[block.segmentId % VP9_PALETTE.length]!
    case 'skip':
      return block.skip ? VP9_SKIP_COLOR : VP9_CODED_COLOR
    case 'tx':
      return VP9_PALETTE[(block.txSize + block.txType * 4) % VP9_PALETTE.length]!
    case 'ref':
      return block.isInter ? (VP9_REF_COLORS[block.refFrame] ?? VP9_INTRA_COLOR) : VP9_INTRA_COLOR
  }
}

export interface Vp9LegendEntry {
  color: Vp9Rgb
  label: string
}

/** The complete legend for a Macroblocks-tab view. Every color the
 *  map can paint has a named entry — a legend with holes is a lie. */
export function vp9Legend(view: Vp9ColorMode): Vp9LegendEntry[] {
  switch (view) {
    case 'partition':
      return BLOCK_NAMES.map((label, i) => ({ color: VP9_PALETTE[i % VP9_PALETTE.length]!, label }))
    case 'ymode':
      return [
        ...INTRA_MODE_NAMES.map((label, i) => ({ color: VP9_PALETTE[i % VP9_PALETTE.length]!, label })),
        { color: VP9_INTER_COLOR, label: 'inter (motion-compensated)' },
      ]
    case 'uvmode':
      return INTRA_MODE_NAMES.map((label, i) => ({ color: VP9_PALETTE[i % VP9_PALETTE.length]!, label }))
    case 'segment':
      return Array.from({ length: 8 }, (_, i) => ({
        color: VP9_PALETTE[i % VP9_PALETTE.length]!,
        label: `segment ${i}`,
      }))
    case 'skip':
      return [
        { color: VP9_SKIP_COLOR, label: 'skipped (no coefficients)' },
        { color: VP9_CODED_COLOR, label: 'has coefficients' },
      ]
    case 'tx': {
      const out: Vp9LegendEntry[] = []
      for (let type = 0; type < TX_TYPE_NAMES.length; type++) {
        for (let size = 0; size < TX_SIZE_NAMES.length; size++) {
          out.push({
            color: VP9_PALETTE[(size + type * 4) % VP9_PALETTE.length]!,
            label: `${TX_SIZE_NAMES[size]} ${TX_TYPE_NAMES[type]}`,
          })
        }
      }
      return out
    }
    case 'ref':
      return [
        { color: VP9_REF_COLORS[1]!, label: REF_FRAME_NAMES[1]! },
        { color: VP9_REF_COLORS[2]!, label: REF_FRAME_NAMES[2]! },
        { color: VP9_REF_COLORS[3]!, label: REF_FRAME_NAMES[3]! },
        { color: VP9_INTRA_COLOR, label: 'intra' },
      ]
  }
}

export function vp9Css(color: Vp9Rgb): string {
  return `rgb(${color[0]},${color[1]},${color[2]})`
}
