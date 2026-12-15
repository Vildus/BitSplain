/**
 * Static VP8L tables (the WebP lossless bitstream specification,
 * developers.google.com/speed/webp — 2023-03-09 revision).
 */

/** The read order of the 19 code-length code lengths (normal code). */
export const CODE_LENGTH_CODE_ORDER: readonly number[] = [
  17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
]

/** Repeat-operator extra bits / minimum counts for codes 16, 17, 18. */
export const CODE_LENGTH_REPEAT_EXTRA_BITS: readonly number[] = [2, 3, 7]
export const CODE_LENGTH_REPEAT_OFFSETS: readonly number[] = [3, 3, 11]

/**
 * Distance codes 1..120 map to a close 2D neighborhood of the current
 * pixel: (xi, yi) means "xi pixels left, yi rows up" (xi may be negative
 * — to the right). Codes above 120 are raw scan-line distances, offset
 * by 120.
 */
export const DISTANCE_MAP: readonly (readonly [number, number])[] = [
  [0, 1], [1, 0], [1, 1], [-1, 1], [0, 2], [2, 0], [1, 2],
  [-1, 2], [2, 1], [-2, 1], [2, 2], [-2, 2], [0, 3], [3, 0],
  [1, 3], [-1, 3], [3, 1], [-3, 1], [2, 3], [-2, 3], [3, 2],
  [-3, 2], [0, 4], [4, 0], [1, 4], [-1, 4], [4, 1], [-4, 1],
  [3, 3], [-3, 3], [2, 4], [-2, 4], [4, 2], [-4, 2], [0, 5],
  [3, 4], [-3, 4], [4, 3], [-4, 3], [5, 0], [1, 5], [-1, 5],
  [5, 1], [-5, 1], [2, 5], [-2, 5], [5, 2], [-5, 2], [4, 4],
  [-4, 4], [3, 5], [-3, 5], [5, 3], [-5, 3], [0, 6], [6, 0],
  [1, 6], [-1, 6], [6, 1], [-6, 1], [2, 6], [-2, 6], [6, 2],
  [-6, 2], [4, 5], [-4, 5], [5, 4], [-5, 4], [3, 6], [-3, 6],
  [6, 3], [-6, 3], [0, 7], [7, 0], [1, 7], [-1, 7], [5, 5],
  [-5, 5], [7, 1], [-7, 1], [4, 6], [-4, 6], [6, 4], [-6, 4],
  [2, 7], [-2, 7], [7, 2], [-7, 2], [3, 7], [-3, 7], [7, 3],
  [-7, 3], [5, 6], [-5, 6], [6, 5], [-6, 5], [8, 0], [4, 7],
  [-4, 7], [7, 4], [-7, 4], [8, 1], [8, 2], [6, 6], [-6, 6],
  [8, 3], [5, 7], [-5, 7], [7, 5], [-7, 5], [8, 4], [6, 7],
  [-6, 7], [7, 6], [-7, 6], [8, 5], [7, 7], [-7, 7], [8, 6],
  [8, 7],
]

/** Names of the 14 prediction modes (predictor transform). */
export const PREDICTOR_NAMES: readonly string[] = [
  'black',
  'L',
  'T',
  'TR',
  'TL',
  'Avg2(Avg2(L,TR),T)',
  'Avg2(L,TL)',
  'Avg2(L,T)',
  'Avg2(TL,T)',
  'Avg2(T,TR)',
  'Avg2(Avg2(L,TL),Avg2(T,TR))',
  'Select(L,T,TL)',
  'ClampAddSubtractFull(L,T,TL)',
  'ClampAddSubtractHalf(Avg2(L,T),TL)',
]

export const TRANSFORM_NAMES: readonly string[] = [
  'predictor',
  'cross-color',
  'subtract-green',
  'color-indexing',
]

/** Display names for the five prefix codes of a group. */
export const CODE_WHICH_NAMES: Record<string, string> = {
  green: 'green + length + cache',
  red: 'red',
  blue: 'blue',
  alpha: 'alpha',
  dist: 'distance',
}

/** Display colors for the 14 prediction modes (shared by the strip and
 *  the predictor-map image view). */
export const PREDICTOR_COLORS: readonly (readonly [number, number, number])[] = [
  [100, 116, 139], // 0 black          — slate-500
  [190, 18, 60], // 1 L               — rose-700
  [234, 88, 12], // 2 T               — orange-600
  [217, 119, 6], // 3 TR              — amber-600
  [202, 138, 4], // 4 TL              — yellow-600
  [132, 204, 22], // 5                 — lime-600
  [22, 163, 74], // 6                 — green-600
  [5, 150, 105], // 7                 — emerald-600
  [13, 148, 136], // 8                 — teal-600
  [2, 132, 199], // 9                 — sky-600
  [37, 99, 235], // 10                — blue-600
  [79, 70, 229], // 11                — indigo-600
  [124, 58, 237], // 12                — violet-600
  [192, 38, 211], // 13                — fuchsia-600
]

/** The 2D plane-code offsets of a WebP distance code 1..120: (xi, yi)
 *  means "xi pixels left, yi rows up" (xi may be negative — right).
 *  Returns null for raw codes above 120. */
export function planeOffsetOf(distCode: number): readonly [number, number] | null {
  if (distCode > 120) return null
  return DISTANCE_MAP[distCode - 1] ?? null
}

/** A stable, distinct color per entropy group index (golden-angle hue
 *  walk — neighboring indices stay visually separate). */export function groupIndexColor(index: number): readonly [number, number, number] {
  const hue = (index * 137.508) % 360
  const s = 0.62
  const l = 0.55
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1))
  const m = l - c / 2
  let r = 0
  let g = 0
  let b = 0
  if (hue < 60) [r, g, b] = [c, x, 0]
  else if (hue < 120) [r, g, b] = [x, c, 0]
  else if (hue < 180) [r, g, b] = [0, c, x]
  else if (hue < 240) [r, g, b] = [0, x, c]
  else if (hue < 300) [r, g, b] = [x, 0, c]
  else [r, g, b] = [c, 0, x]
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)]
}

/** DIV_ROUND_UP from the spec. */
export function divRoundUp(num: number, den: number): number {
  return (num + den - 1) / den | 0
}
