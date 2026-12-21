/**
 * Display colors for the AVC macroblock views (the Macroblocks tab),
 * following the predictor-map palette idiom (VP8's colors.ts): distinct
 * hue families per mode family, neighboring hues for neighboring
 * directions.
 */

/** The nine intra 4×4 prediction modes (Table 7-13 order:
 * vertical, horizontal, DC, diagonal down-left, diagonal
 * down-right, vertical-right, horizontal-down, vertical-left,
 * horizontal-up). */
export const INTRA_4X4_COLORS: readonly (readonly [number, number, number])[] = [
  [2, 132, 199], // 0 vertical — sky-600
  [217, 119, 6], // 1 horizontal — amber-600
  [100, 116, 139], // 2 DC — slate-500
  [234, 88, 12], // 3 diagonal down-left — orange-600
  [202, 138, 4], // 4 diagonal down-right — yellow-600
  [22, 163, 74], // 5 vertical-right — green-600
  [13, 148, 136], // 6 horizontal-down — teal-600
  [79, 70, 229], // 7 vertical-left — indigo-600
  [190, 18, 60], // 8 horizontal-up — rose-700
]

/** The four intra 16×16 modes (0 DC, 1 vertical, 2 horizontal,
 *  3 plane). */
export const INTRA_16X16_COLORS: readonly (readonly [number, number, number])[] = [
  [100, 116, 139], // 0 DC — slate-500
  [2, 132, 199], // 1 vertical — sky-600
  [217, 119, 6], // 2 horizontal — amber-600
  [124, 58, 237], // 3 plane — violet-600
]

/** The four chroma modes (0 DC, 1 horizontal, 2 vertical, 3 plane). */
export const INTRA_CHROMA_COLORS: readonly (readonly [number, number, number])[] = [
  [100, 116, 139], // 0 DC — slate-500
  [217, 119, 6], // 1 horizontal — amber-600
  [2, 132, 199], // 2 vertical — sky-600
  [124, 58, 237], // 3 plane — violet-600
]

/** I_PCM macroblocks (no prediction — raw samples). */
export const PCM_COLOR: readonly [number, number, number] = [5, 150, 105] // emerald-600

/** The qp view's ramp: sky-600 at qp 0 → rose-700 at qp 51. */
export function qpColor(qp: number): readonly [number, number, number] {
  const t = Math.min(1, Math.max(0, qp / 51))
  return [
    Math.round(2 + (190 - 2) * t),
    Math.round(132 + (18 - 132) * t),
    Math.round(199 + (60 - 199) * t),
  ]
}

/** A residual read step's block cursor in Macroblocks-map
 *  coordinates (one 4×4 sub-block = one pixel): a luma AC block
 *  lights its 4×4 sub-block, a chroma AC block its 2×2 quadrant,
 *  and the DC blocks cover the whole macroblock. Luma AC block
 *  numbers are one-based only for I_16x16 macroblocks (0 is the DC
 *  block's), so the owning MB's kind disambiguates. Works for both
 *  entropy coders — CAVLC's VLC reads and CABAC's bin reads (the
 *  cat-5 8×8 reads light their whole 2×2 quadrant). Null on
 *  non-residual steps. Shared by the Macroblocks tab's cursor and
 *  the tests. */
export function avcBlockRect(
  step:
    | ({ type: string } & Partial<{ mbRow: number; mbCol: number; plane: number; block: number; isDc?: boolean; cat?: number }>)
    | null,
  mbKind?: 'pcm' | '4x4' | '8x8' | '16x16' | 'inter',
): { x: number; y: number; w: number; h: number } | null {
  if (!step || (step.type !== 'avc:cavlc' && step.type !== 'avc:cabac')) return null
  const mbRow = step.mbRow ?? 0
  const mbCol = step.mbCol ?? 0
  const plane = step.plane ?? 0
  const block = step.block ?? 0
  if (step.isDc) return { x: mbCol * 4, y: mbRow * 4, w: 4, h: 4 }
  if (plane === 0) {
    // CABAC cat 5: the 8×8 residual — block is the QUADRANT index,
    // its 64 scan positions cover the quadrant's 2×2 sub-blocks.
    if (step.type === 'avc:cabac' && step.cat === 5) {
      return { x: mbCol * 4 + (block % 2) * 2, y: mbRow * 4 + Math.floor(block / 2) * 2, w: 2, h: 2 }
    }
    const raster = mbKind === '16x16' ? block - 1 : block
    return { x: mbCol * 4 + (raster % 4), y: mbRow * 4 + Math.floor(raster / 4), w: 1, h: 1 }
  }
  const q = block - 1
  return { x: mbCol * 4 + (q % 2) * 2, y: mbRow * 4 + Math.floor(q / 2) * 2, w: 2, h: 2 }
}

/** The CAVLC-only spelling (the VLC reads' cursor). */
export const cavlcBlockRect = avcBlockRect
