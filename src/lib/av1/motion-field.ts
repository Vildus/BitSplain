/** AV1 reference-frame motion fields (decoder chunk).
 *
 *  libaom keeps one motion vector per 8x8 cell for every decoded
 *  reference. When a frame enables use_ref_frame_mvs, projections of
 *  those vectors into the current frame form an extra temporal MV
 *  candidate for each block. This is the motion_field_projection /
 *  av1_setup_motion_field part of the reference decoder; the spatial
 *  candidate stack lives in mv-refs.ts.
 */
import type { Av1SequenceHeader } from './sequence-header'
import type { Av1FrameHeader } from './frame-header'
import type { Av1DecoderState, Av1ReferenceFrame, Av1ReferenceMvField } from './reference'
import type { Mv, MotionFieldContext } from './mv-refs'
import { av1DivMult } from './tables'


const LAST_FRAME = 1
const LAST2_FRAME = 2
const GOLDEN_FRAME = 4
const BWDREF_FRAME = 5
const ALTREF2_FRAME = 6
const ALTREF_FRAME = 7
const MAX_FRAME_DISTANCE = 31
const MV_LIMIT = (1 << 14) - 1

function relativeDist(seq: Av1SequenceHeader, a: number, b: number): number {
  if (!seq.enableOrderHint) return 0
  const bits = seq.orderHintBits
  const m = 1 << (bits - 1)
  const diff = a - b
  return (diff & (m - 1)) - (diff & m)
}

function clampMv(v: number): number {
  return Math.max(-MV_LIMIT, Math.min(MV_LIMIT, v))
}

function roundSigned(value: number, bits: number): number {
  const sign = value < 0 ? -1 : 1
  return sign * ((Math.abs(value) + (1 << (bits - 1))) >> bits)
}

/** libaom's av1_get_mv_projection. */
function projectMv(ref: Mv, num: number, den: number): Mv {
  den = Math.min(den, MAX_FRAME_DISTANCE)
  num = num > 0 ? Math.min(num, MAX_FRAME_DISTANCE) : Math.max(num, -MAX_FRAME_DISTANCE)
  return {
    row: clampMv(roundSigned(ref.row * num * av1DivMult[den]!, 14)),
    col: clampMv(roundSigned(ref.col * num * av1DivMult[den]!, 14)),
  }
}

function refForType(
  header: Av1FrameHeader,
  state: Av1DecoderState,
  refType: number,
): Av1ReferenceFrame | null {
  const slot = header.refFrameIdx[refType - 1]
  if (slot === undefined) return null
  return state.refs[slot] ?? null
}

/** libaom's av1_calculate_ref_frame_side. */
export function referenceFrameSides(
  seq: Av1SequenceHeader,
  header: Av1FrameHeader,
  state: Av1DecoderState,
): number[] {
  const sides = new Array(8).fill(0) as number[]
  for (let type = LAST_FRAME; type <= ALTREF_FRAME; type++) {
    const ref = refForType(header, state, type)
    if (!ref) continue
    if (ref.orderHint === header.orderHint) sides[type] = -1
    else if (relativeDist(seq, ref.orderHint, header.orderHint) > 0) sides[type] = 1
  }
  return sides
}

export function referenceOrderHints(
  header: Av1FrameHeader,
  state: Av1DecoderState,
): number[] {
  const hints = new Array(8).fill(0) as number[]
  for (let type = LAST_FRAME; type <= ALTREF_FRAME; type++) {
    hints[type] = refForType(header, state, type)?.orderHint ?? 0
  }
  return hints
}

/** Build the per-8x8 MV_REF grid libaom saves for a decoded frame. */
export function buildReferenceMvField(
  blocks: { miRow: number; miCol: number; widthMi: number; heightMi: number; isInter: boolean; refFrame: number; refFrame1: number; mv: Mv; mv1: Mv }[],
  miRows: number,
  miCols: number,
  refFrameSide: number[],
): Av1ReferenceMvField {
  const stride = (miCols + 1) >> 1
  const rows = (miRows + 1) >> 1
  const values = Array.from({ length: rows * stride }, () => ({
    refFrame: -1,
    mv: { row: 0, col: 0 },
  }))
  for (const block of blocks) {
    const xMis = Math.min(block.widthMi, miCols - block.miCol)
    const yMis = Math.min(block.heightMi, miRows - block.miRow)
    const xCount = (xMis + 1) >> 1
    const yCount = (yMis + 1) >> 1
    const start = (block.miRow >> 1) * stride + (block.miCol >> 1)
    for (let h = 0; h < yCount; h++) {
      for (let w = 0; w < xCount; w++) {
        // libaom's av1_copy_frame_mvs clears every cell of EVERY
        // coded block, including intra blocks, then fills the last
        // usable reference. A sub-8x8 intra block therefore erases
        // the MV an earlier neighbour left in the same 8x8 cell.
        let refFrame = -1
        let mv = { row: 0, col: 0 }
        const refs = [block.refFrame, block.refFrame1]
        const mvs = [block.mv, block.mv1]
        for (let idx = 0; idx < 2; idx++) {
          const rf = refs[idx]!
          if (rf <= 0) continue
          if (refFrameSide[rf]) continue
          if (Math.abs(mvs[idx]!.row) > 4095 || Math.abs(mvs[idx]!.col) > 4095) continue
          refFrame = rf
          mv = { row: mvs[idx]!.row, col: mvs[idx]!.col }
        }
        values[start + h * stride + w] = { refFrame, mv }
      }
    }
  }
  return { rows, cols: (miCols + 1) >> 1, stride, values }
}

function projectMotionField(
  seq: Av1SequenceHeader,
  header: Av1FrameHeader,
  state: Av1DecoderState,
  miRows: number,
  miCols: number,
  values: { valid: boolean; mv: Mv; refFrameOffset: number }[],
  stride: number,
  startType: number,
  dir: number,
): boolean {
  const start = refForType(header, state, startType)
  if (!start) return false
  if (start.frameType === 'key' || start.frameType === 'intra-only') return false
  // libaom compares the reference's CODED mi dimensions, saved when it
  // was decoded, against the current frame's. Superres changes the
  // display width but not that geometry.
  if (start.miRows !== miRows || start.miCols !== miCols) return false
  const field = start.mvField
  if (!field) return false

  const startOrder = start.orderHint
  const currentOrder = header.orderHint
  let startToCurrent = relativeDist(seq, startOrder, currentOrder)
  if (dir === 2) startToCurrent = -startToCurrent
  const refOffset = new Array(8).fill(0) as number[]
  for (let rf = LAST_FRAME; rf <= ALTREF_FRAME; rf++) {
    refOffset[rf] = relativeDist(seq, startOrder, start.refOrderHints[rf] ?? 0)
  }

  const mvsRows = (miRows + 1) >> 1
  const mvsCols = (miCols + 1) >> 1
  for (let blkRow = 0; blkRow < mvsRows; blkRow++) {
    for (let blkCol = 0; blkCol < mvsCols; blkCol++) {
      const mvRef = field.values[blkRow * field.stride + blkCol]
      if (!mvRef || mvRef.refFrame <= 0) continue
      const refFrameOffset = refOffset[mvRef.refFrame]!
      if (Math.abs(refFrameOffset) > MAX_FRAME_DISTANCE || refFrameOffset <= 0) continue
      if (Math.abs(startToCurrent) > MAX_FRAME_DISTANCE) continue
      const projected = projectMv(mvRef.mv, startToCurrent, refFrameOffset)
      const baseRow = (blkRow >> 3) << 3
      const baseCol = (blkCol >> 3) << 3
      const rowOffset = projected.row >= 0 ? projected.row >> 6 : -((-projected.row) >> 6)
      const colOffset = projected.col >= 0 ? projected.col >> 6 : -((-projected.col) >> 6)
      const signBias = dir >> 1
      const row = signBias ? blkRow - rowOffset : blkRow + rowOffset
      const col = signBias ? blkCol - colOffset : blkCol + colOffset
      if (row < 0 || row >= (miRows >> 1) || col < 0 || col >= (miCols >> 1)) continue
      if (row < baseRow || row >= baseRow + 8) continue
      if (col < baseCol - 8 || col >= baseCol + 16) continue
      values[row * stride + col] = {
        valid: true,
        mv: { row: mvRef.mv.row, col: mvRef.mv.col },
        refFrameOffset,
      }
    }
  }
  return true
}

/** libaom's av1_setup_motion_field. */
export function buildMotionField(
  seq: Av1SequenceHeader,
  header: Av1FrameHeader,
  state: Av1DecoderState,
  miRows: number,
  miCols: number,
): MotionFieldContext | null {
  if (!seq.enableRefFrameMvs || !header.useRefFrameMvs) return null
  const stride = (miCols + 1) >> 1
  const values = Array.from(
    { length: ((miRows + 1) >> 1) * stride },
    () => ({ valid: false, mv: { row: 0, col: 0 }, refFrameOffset: 0 }),
  )
  const hints = referenceOrderHints(header, state)
  let refStamp = 2 // MFMV_STACK_SIZE - 1
  const last = refForType(header, state, LAST_FRAME)
  if (last) {
    const altOfLst = last.refOrderHints[ALTREF_FRAME] ?? 0
    const isLstOverlay = altOfLst === hints[GOLDEN_FRAME]
    if (!isLstOverlay) projectMotionField(seq, header, state, miRows, miCols, values, stride, LAST_FRAME, 2)
    refStamp--
  }
  if (relativeDist(seq, hints[BWDREF_FRAME]!, header.orderHint) > 0) {
    if (projectMotionField(seq, header, state, miRows, miCols, values, stride, BWDREF_FRAME, 0)) refStamp--
  }
  if (relativeDist(seq, hints[ALTREF2_FRAME]!, header.orderHint) > 0) {
    if (projectMotionField(seq, header, state, miRows, miCols, values, stride, ALTREF2_FRAME, 0)) refStamp--
  }
  if (relativeDist(seq, hints[ALTREF_FRAME]!, header.orderHint) > 0 && refStamp >= 0) {
    if (projectMotionField(seq, header, state, miRows, miCols, values, stride, ALTREF_FRAME, 0)) refStamp--
  }
  if (refStamp >= 0) projectMotionField(seq, header, state, miRows, miCols, values, stride, LAST2_FRAME, 2)
  return {
    values,
    stride,
    orderHint: header.orderHint,
    orderHintBits: seq.orderHintBits,
    refOrderHints: hints,
    allowHighPrecisionMv: header.allowHighPrecisionMv,
    forceIntegerMv: header.forceIntegerMv,
  }
}
