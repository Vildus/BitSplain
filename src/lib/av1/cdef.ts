/** AV1 constrained directional enhancement filter (decoder chunk).
 *
 *  Ported from libaom's cdef_block.c: an 8x8 direction search over the
 *  deblocked luma, then the primary/secondary constrained filters for
 *  luma and the co-located chroma block. The frame is processed from a
 *  2-pixel CDEF_VERY_LARGE border so edge blocks see the same sentinel
 *  neighbours as the reference. */
import type { Av1FrameHeader } from './frame-header'
import type { Av1Plane } from './intra-predict'


export interface CdefFrame {
  header: Av1FrameHeader
  miRows: number
  miCols: number
  miGrid: ({ skip: boolean } | null)[]
  /** Per 64x64 unit (key "unitX,unitY" in 8x8-cell units) CDEF strength
   *  index, or absent when the unit's blocks are all skipped. */
  cdefStrength: Map<string, number>
  y: Av1Plane
  u: Av1Plane
  v: Av1Plane
}

const CDEF_VERY_LARGE = 0x4000
const BORDER = 2
const CDEF_PRI_TAPS = [
  [4, 2],
  [3, 3],
]
const CDEF_SEC_TAPS = [2, 1]
const CDEF_DIRECTION_OFFSETS: [number, number][] = [
  [-1, 1], [-2, 2],
  [0, 1], [-1, 2],
  [0, 1], [0, 2],
  [0, 1], [1, 2],
  [1, 1], [2, 2],
  [1, 0], [2, 1],
  [1, 0], [2, 0],
  [1, 0], [2, -1],
]
const DIV_TABLE = [0, 840, 420, 280, 210, 168, 140, 120, 105]

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

function msb(value: number): number {
  let n = 0
  while (value > 1) { value >>= 1; n++ }
  return n
}

function constrain(diff: number, threshold: number, damping: number): number {
  if (threshold === 0) return 0
  const shift = Math.max(0, damping - msb(threshold))
  const magnitude = Math.min(threshold - (Math.abs(diff) >> shift), Math.abs(diff))
  return diff < 0 ? -Math.max(0, magnitude) : Math.max(0, magnitude)
}

function padPlane(plane: Av1Plane): { data: Uint16Array; stride: number } {
  const stride = plane.width + BORDER * 2
  const data = new Uint16Array(stride * (plane.height + BORDER * 2))
  data.fill(CDEF_VERY_LARGE)
  for (let y = 0; y < plane.height; y++) {
    for (let x = 0; x < plane.width; x++) {
      data[(y + BORDER) * stride + x + BORDER] = plane.data[y * plane.stride + x]!
    }
  }
  return { data, stride }
}

function findDir(img: Uint16Array, stride: number, x0: number, y0: number): { dir: number; variance: number } {
  const partial: number[][] = Array.from({ length: 8 }, () => new Array<number>(15).fill(0))
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) {
      const x = img[(y0 + BORDER + i) * stride + x0 + BORDER + j]! - 128
      partial[0]![i + j]! += x
      partial[1]![i + Math.floor(j / 2)]! += x
      partial[2]![i]! += x
      partial[3]![3 + i - Math.floor(j / 2)]! += x
      partial[4]![7 + i - j]! += x
      partial[5]![3 - Math.floor(i / 2) + j]! += x
      partial[6]![j]! += x
      partial[7]![Math.floor(i / 2) + j]! += x
    }
  }
  const cost = new Array<number>(8).fill(0)
  for (let i = 0; i < 8; i++) {
    cost[2]! += partial[2]![i]! * partial[2]![i]!
    cost[6]! += partial[6]![i]! * partial[6]![i]!
  }
  cost[2]! *= DIV_TABLE[8]!
  cost[6]! *= DIV_TABLE[8]!
  for (let i = 0; i < 7; i++) {
    cost[0]! += (partial[0]![i]! * partial[0]![i]! +
      partial[0]![14 - i]! * partial[0]![14 - i]!) * DIV_TABLE[i + 1]!
    cost[4]! += (partial[4]![i]! * partial[4]![i]! +
      partial[4]![14 - i]! * partial[4]![14 - i]!) * DIV_TABLE[i + 1]!
  }
  cost[0]! += partial[0]![7]! * partial[0]![7]! * DIV_TABLE[8]!
  cost[4]! += partial[4]![7]! * partial[4]![7]! * DIV_TABLE[8]!
  for (let i = 1; i < 8; i += 2) {
    for (let j = 0; j < 5; j++) cost[i]! += partial[i]![3 + j]! * partial[i]![3 + j]!
    cost[i]! *= DIV_TABLE[8]!
    for (let j = 0; j < 3; j++) {
      cost[i]! += (partial[i]![j]! * partial[i]![j]! +
        partial[i]![10 - j]! * partial[i]![10 - j]!) * DIV_TABLE[2 * j + 2]!
    }
  }
  let bestDir = 0
  let bestCost = 0
  for (let i = 0; i < 8; i++) {
    if (cost[i]! > bestCost) { bestCost = cost[i]!; bestDir = i }
  }
  const variance = (bestCost - cost[(bestDir + 4) & 7]!) >> 10
  return { dir: bestDir, variance }
}

function adjustStrength(strength: number, variance: number): number {
  if (variance === 0) return 0
  const i = variance >> 6 ? Math.min(msb(variance >> 6), 12) : 0
  return (strength * (4 + i) + 8) >> 4
}

interface FilterParams {
  primary: number
  secondary: number
  dir: number
  damping: number
}

function filterBlock(
  out: Uint8Array,
  outStride: number,
  src: Uint16Array,
  srcStride: number,
  x0: number,
  y0: number,
  width: number,
  height: number,
  params: FilterParams,
): void {
  const priTaps = CDEF_PRI_TAPS[(params.primary >> 0) & 1]!
  const secTaps = CDEF_SEC_TAPS
  const clipping = params.primary !== 0 && params.secondary !== 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = x0 + BORDER + x
      const sy = y0 + BORDER + y
      const center = src[sy * srcStride + sx]!
      let sum = 0
      let max = center
      let min = center
      if (params.primary !== 0) {
        for (let k = 0; k < 2; k++) {
          const [dy, dx] = CDEF_DIRECTION_OFFSETS[params.dir * 2 + k]!
          const p0 = src[(sy + dy) * srcStride + sx + dx]!
          const p1 = src[(sy - dy) * srcStride + sx - dx]!
          sum += priTaps[k]! * constrain(p0 - center, params.primary, params.damping)
          sum += priTaps[k]! * constrain(p1 - center, params.primary, params.damping)
          if (clipping) {
            if (p0 !== CDEF_VERY_LARGE) max = Math.max(max, p0)
            if (p1 !== CDEF_VERY_LARGE) max = Math.max(max, p1)
            min = Math.min(min, p0, p1)
          }
        }
      }
      if (params.secondary !== 0) {
        for (let k = 0; k < 2; k++) {
          for (const dir of [params.dir + 2, params.dir - 2]) {
            const [dy, dx] = CDEF_DIRECTION_OFFSETS[((dir % 8) + 8) % 8 * 2 + k]!
            const s0 = src[(sy + dy) * srcStride + sx + dx]!
            const s1 = src[(sy - dy) * srcStride + sx - dx]!
            sum += secTaps[k]! * constrain(s0 - center, params.secondary, params.damping)
            sum += secTaps[k]! * constrain(s1 - center, params.secondary, params.damping)
            if (clipping) {
              if (s0 !== CDEF_VERY_LARGE) max = Math.max(max, s0)
              if (s1 !== CDEF_VERY_LARGE) max = Math.max(max, s1)
              min = Math.min(min, s0, s1)
            }
          }
        }
      }
      let value = center + ((8 + sum - (sum < 0 ? 1 : 0)) >> 4)
      if (clipping) value = clamp(value, min, max)
      out[(y0 + y) * outStride + x0 + x] = value & 0xff
    }
  }
}

/** Apply CDEF to all three planes in place (post-deblock, pre-restoration). */
export function applyAv1Cdef(frame: CdefFrame): void {
  const { header, miGrid, miCols, miRows } = frame
  const cdef = header.cdef
  const yStrengths = cdef.yPriStrength
  const ySec = cdef.ySecStrength
  const uvStrengths = cdef.uvPriStrength
  const uvSec = cdef.uvSecStrength
  // libaom's do_cdef gate tests the FIRST PACKED strength entry:
  // cdef_strengths[0] = primary * CDEF_SEC_STRENGTHS + secondary, so a
  // non-zero secondary in the sole entry enables CDEF even when the
  // primary is zero. With cdef_bits > 0 the bit count enables it.
  if (cdef.bits === 0 &&
      (yStrengths[0] ?? 0) === 0 && (ySec[0] ?? 0) === 0 &&
      (uvStrengths[0] ?? 0) === 0 && (uvSec[0] ?? 0) === 0) return
  const anyStrength = yStrengths.some((v) => v !== 0) || ySec.some((v) => v !== 0) ||
    uvStrengths.some((v) => v !== 0) || uvSec.some((v) => v !== 0)
  if (!anyStrength) return

  const yPad = padPlane(frame.y)
  const uPad = padPlane(frame.u)
  const vPad = padPlane(frame.v)
  const yOut = new Uint8Array(frame.y.width * frame.y.height)
  const uOut = new Uint8Array(frame.u.width * frame.u.height)
  const vOut = new Uint8Array(frame.v.width * frame.v.height)
  // The planes are tightly packed in the model only after cropping, so
  // copy with the source stride explicitly.
  for (let y = 0; y < frame.y.height; y++) {
    yOut.set(frame.y.data.subarray(y * frame.y.stride, y * frame.y.stride + frame.y.width), y * frame.y.width)
  }
  for (let y = 0; y < frame.u.height; y++) {
    uOut.set(frame.u.data.subarray(y * frame.u.stride, y * frame.u.stride + frame.u.width), y * frame.u.width)
    vOut.set(frame.v.data.subarray(y * frame.v.stride, y * frame.v.stride + frame.v.width), y * frame.v.width)
  }

  const cellsX = Math.ceil(frame.y.width / 8)
  const cellsY = Math.ceil(frame.y.height / 8)
  for (let by = 0; by < cellsY; by++) {
    for (let bx = 0; bx < cellsX; bx++) {
      const unitKey = `${Math.floor(bx / 8) * 8},${Math.floor(by / 8) * 8}`
      const strengthIndex = frame.cdefStrength.get(unitKey)
      if (strengthIndex === undefined) continue
      // CDEF skips an 8x8 luma cell only when every MI in it is skipped.
      let allSkip = true
      for (let r = by * 2; r < Math.min(by * 2 + 2, miRows); r++) {
        for (let c = bx * 2; c < Math.min(bx * 2 + 2, miCols); c++) {
          const block = miGrid[r * miCols + c]
          if (!block || !block.skip) { allSkip = false; break }
        }
        if (!allSkip) break
      }
      if (allSkip) continue

      const { dir, variance } = findDir(yPad.data, yPad.stride, bx * 8, by * 8)
      const priY = yStrengths[strengthIndex] ?? 0
      const secY = ySec[strengthIndex] ?? 0
      const adjusted = adjustStrength(priY, variance)
      if (adjusted !== 0 || secY !== 0) {
        const width = Math.min(8, frame.y.width - bx * 8)
        const height = Math.min(8, frame.y.height - by * 8)
        filterBlock(yOut, frame.y.width, yPad.data, yPad.stride, bx * 8, by * 8, width, height, {
          primary: adjusted,
          secondary: secY,
          dir: priY !== 0 ? dir : 0,
          damping: cdef.damping,
        })
      }
      const priUv = uvStrengths[strengthIndex] ?? 0
      const secUv = uvSec[strengthIndex] ?? 0
      if (priUv !== 0 || secUv !== 0) {
        const width = Math.min(4, frame.u.width - bx * 4)
        const height = Math.min(4, frame.u.height - by * 4)
        const params = {
          primary: priUv,
          secondary: secUv,
          dir: priUv !== 0 ? dir : 0,
          damping: cdef.damping - 1,
        }
        if (width > 0 && height > 0) {
          filterBlock(uOut, frame.u.width, uPad.data, uPad.stride, bx * 4, by * 4, width, height, params)
          filterBlock(vOut, frame.v.width, vPad.data, vPad.stride, bx * 4, by * 4, width, height, params)
        }
      }
    }
  }

  for (let y = 0; y < frame.y.height; y++) {
    frame.y.data.set(yOut.subarray(y * frame.y.width, (y + 1) * frame.y.width), y * frame.y.stride)
  }
  for (let y = 0; y < frame.u.height; y++) {
    frame.u.data.set(uOut.subarray(y * frame.u.width, (y + 1) * frame.u.width), y * frame.u.stride)
    frame.v.data.set(vOut.subarray(y * frame.v.width, (y + 1) * frame.v.width), y * frame.v.stride)
  }
}
