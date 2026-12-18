/**
 * Display colors for the VP8 macroblock views (the Modes tab and the
 * sidebar's macroblock cells), following the predictor-map palette
 * idiom: distinct hue families per mode family.
 */
import type { Vp8Mb } from './mb-modes'

/** Luma 16×16 modes + B_PRED (the bitstream values). */
export const YMODE_COLORS: readonly (readonly [number, number, number])[] = [
  [100, 116, 139], // 0 DC_PRED  — slate-500
  [2, 132, 199], // 1 V_PRED   — sky-600
  [217, 119, 6], // 2 H_PRED   — amber-600
  [124, 58, 237], // 3 TM_PRED  — violet-600
  [5, 150, 105], // 4 B_PRED   — emerald-600 (subdivides into 4×4)
]

/** The ten 4×4 sub-block modes (B_PRED macroblocks), the predictor-map
 *  palette reused: directional modes get neighboring hues. */
export const BMODE_COLORS: readonly (readonly [number, number, number])[] = [
  [100, 116, 139], // 0 B_DC_PRED — slate-500
  [124, 58, 237], // 1 B_TM_PRED — violet-600
  [2, 132, 199], // 2 B_VE_PRED — sky-600
  [217, 119, 6], // 3 B_HE_PRED — amber-600
  [234, 88, 12], // 4 B_LD_PRED — orange-600
  [202, 138, 4], // 5 B_RD_PRED — yellow-600
  [22, 163, 74], // 6 B_VR_PRED — green-600
  [13, 148, 136], // 7 B_VL_PRED — teal-600
  [79, 70, 229], // 8 B_HD_PRED — indigo-600
  [190, 18, 60], // 9 B_HU_PRED — rose-700
]

/** Chroma modes (DC / V / H / TM — the bitstream values). */
export const UVMODE_COLORS: readonly (readonly [number, number, number])[] = [
  [100, 116, 139], // 0 DC_PRED — slate-500
  [2, 132, 199], // 1 V_PRED  — sky-600
  [217, 119, 6], // 2 H_PRED  — amber-600
  [124, 58, 237], // 3 TM_PRED — violet-600
]

/** The up-to-4 segments. */
export const SEGMENT_COLORS: readonly (readonly [number, number, number])[] = [
  [100, 116, 139], // segment 0 — slate-500
  [2, 132, 199], // segment 1 — sky-600
  [5, 150, 105], // segment 2 — emerald-600
  [217, 119, 6], // segment 3 — amber-600
]

export const rgbCss = (c: readonly [number, number, number]): string =>
  `rgb(${c[0]}, ${c[1]}, ${c[2]})`

/** A token step's block cursor in Macroblocks-map coordinates (one
 *  4×4 sub-block = one pixel): a luma token lights its sub-block, a
 *  chroma token its 2×2 quadrant (a chroma block covers a quarter of
 *  the macroblock), Y2 the whole macroblock (it feeds all sixteen
 *  blocks' DCs). Null on non-token steps. Shared by the Macroblocks
 *  tab's cursor and the tests. */
export function tokenBlockRect(
  step:
    | ({ type: string } & Partial<{ mbRow: number; mbCol: number; plane: number; block: number }>)
    | null,
): { x: number; y: number; w: number; h: number } | null {
  if (!step || step.type !== 'vp8:token') return null
  const mbRow = step.mbRow ?? 0
  const mbCol = step.mbCol ?? 0
  const plane = step.plane ?? 1
  const block = step.block ?? 0
  if (plane === 0) return { x: mbCol * 4, y: mbRow * 4, w: 4, h: 4 }
  if (plane === 1) {
    return { x: mbCol * 4 + (block % 4), y: mbRow * 4 + Math.floor(block / 4), w: 1, h: 1 }
  }
  return { x: mbCol * 4 + (block % 2) * 2, y: mbRow * 4 + Math.floor(block / 2) * 2, w: 2, h: 2 }
}

/** A macroblock's cell color for the given view ('skip' colors by the
 *  coefficient-skip bit). */
export function mbColor(mb: Vp8Mb, view: 'ymode' | 'uvmode' | 'segment' | 'skip'): readonly [number, number, number] {
  switch (view) {
    case 'ymode':
      return YMODE_COLORS[mb.ymode] ?? [71, 85, 105]
    case 'uvmode':
      return UVMODE_COLORS[mb.uvmode] ?? [71, 85, 105]
    case 'segment':
      return SEGMENT_COLORS[mb.segmentId] ?? [71, 85, 105]
    case 'skip':
      return mb.skip ? [45, 55, 72] : [5, 150, 105]
  }
}
