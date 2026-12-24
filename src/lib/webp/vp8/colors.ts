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

/** The neutral inter-MB color: an inter macroblock has no intra luma
 *  or chroma prediction mode — its prediction is the motion-compensated
 *  reference. Coloring it by the (unused) ymode/uvmode fields would be
 *  a lie. */
export const INTER_MB_COLOR: readonly [number, number, number] = [71, 85, 105]

/** Inter-mode colors (the Motion tab / the Macroblocks motion view):
 *  NEAREST/NEAR borrow the census candidates, ZERO is the default,
 *  NEW carries a fresh delta, SPLIT is the 4×4 family. */
export const INTER_MODE_COLORS: Readonly<Record<number, readonly [number, number, number]>> = {
  5: [124, 58, 237], // NEARESTMV — violet
  6: [2, 132, 199], // NEARMV — sky
  7: [5, 150, 105], // ZEROMV — emerald
  8: [217, 119, 6], // NEWMV — amber
  9: [234, 88, 12], // SPLITMV — orange
}

/** Reference-picture colors (the Motion tab's vector/fill language):
 *  last = amber (the copied-from-the-past idiom), golden = sky, alt-ref
 *  = violet. */
export const REF_COLORS: Readonly<Record<number, readonly [number, number, number]>> = {
  1: [217, 119, 6],
  2: [2, 132, 199],
  3: [124, 58, 237],
}

/** A macroblock's color in the motion view; an intra-coded MB in an
 *  inter frame gets the neutral slate. */
export function motionMbColor(mb: Vp8Mb): readonly [number, number, number] {
  const ref = mb.refFrame ?? 0
  if (ref === 0) return INTER_MB_COLOR
  return INTER_MODE_COLORS[mb.interMode ?? -1] ?? INTER_MB_COLOR
}

/** A macroblock's cell color for the given view ('skip' colors by the
 *  coefficient-skip bit). */
export function mbColor(mb: Vp8Mb, view: 'ymode' | 'uvmode' | 'segment' | 'skip'): readonly [number, number, number] {
  switch (view) {
    case 'ymode':
      // An inter MB has no intra luma mode: never paint it as DC.
      return (mb.refFrame ?? 0) !== 0 ? INTER_MB_COLOR : (YMODE_COLORS[mb.ymode] ?? [71, 85, 105])
    case 'uvmode':
      return (mb.refFrame ?? 0) !== 0 ? INTER_MB_COLOR : (UVMODE_COLORS[mb.uvmode] ?? [71, 85, 105])
    case 'segment':
      return SEGMENT_COLORS[mb.segmentId] ?? [71, 85, 105]
    case 'skip':
      return mb.skip ? [45, 55, 72] : [5, 150, 105]
  }
}

/** The macroblock-map overlay's views (the Image tab's side column).
 *  `vectors` is the motion-arrow overlay (painted as vectors, not
 *  blended into the bitmap). */
export type Vp8OverlayView = 'off' | 'ymode' | 'uvmode' | 'segment' | 'skip' | 'vectors'

/** Blend the macroblock map over a full-frame RGBA view — the Image
 *  tab's overlay, shared by the WebP lossy image and the VP8 video
 *  scope. B_PRED macroblocks color each 4×4 sub-block by its own
 *  mode (the map IS sub-block resolved there), everything else per
 *  macroblock. `opacity` is 0..1; `view === 'off'` returns the base. */
export function blendVp8MbOverlay(
  base: Uint8Array,
  mbs: readonly Vp8Mb[],
  view: Vp8OverlayView,
  opacity: number,
  width: number,
  height: number,
): Uint8Array {
  if (view === 'off' || view === 'vectors' || opacity <= 0) return base
  const out = new Uint8Array(base.length)
  out.set(base)
  const blend = (
    color: readonly [number, number, number],
    x0: number,
    y0: number,
    w: number,
    h: number,
  ): void => {
    for (let y = y0; y < Math.min(y0 + h, height); y++) {
      for (let x = x0; x < Math.min(x0 + w, width); x++) {
        const o = (y * width + x) * 4
        out[o] = base[o]! * (1 - opacity) + color[0] * opacity
        out[o + 1] = base[o + 1]! * (1 - opacity) + color[1] * opacity
        out[o + 2] = base[o + 2]! * (1 - opacity) + color[2] * opacity
      }
    }
  }
  for (const mb of mbs) {
    const x0 = mb.mbCol * 16
    const y0 = mb.mbRow * 16
    if (view === 'ymode' && (mb.refFrame ?? 0) === 0 && mb.ymode === 4) {
      for (let n = 0; n < 16; n++) {
        blend(
          BMODE_COLORS[mb.bmodes[n] ?? 0] ?? [71, 85, 105],
          x0 + (n % 4) * 4,
          y0 + Math.floor(n / 4) * 4,
          4,
          4,
        )
      }
    } else {
      // The caller narrowed `view` to a real bitmap overlay; the
      // 'vectors' case returned above.
      blend(mbColor(mb, view as 'ymode' | 'uvmode' | 'segment' | 'skip'), x0, y0, 16, 16)
    }
  }
  return out
}
