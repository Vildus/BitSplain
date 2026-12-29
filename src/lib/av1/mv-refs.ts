/** AV1 single-reference motion-vector candidate stack (decoder chunk).
 *
 *  This is the spatial part of libaom's setup_ref_mv_list for the
 *  single-reference case: scan the neighbouring mode-info grid, weight
 *  and rank candidate MVs, derive the mode context, and extend the
 *  stack to MAX_MV_REF_CANDIDATES. Temporal MV projection
 *  (use_ref_frame_mvs) and compound references live in this module
 *  too; the candidate rules mirror libaom's setup_ref_mv_list.
 */
import { av1DivMult, av1MiSizeHigh, av1MiSizeWide } from './tables'


export interface Mv {
  /** 1/8-pixel units, row first (AV1's MV component order). */
  row: number
  col: number
}

export interface MvRefBlock {
  bsize: number
  miRow: number
  miCol: number
  widthMi: number
  heightMi: number
  isInter: boolean
  /** First reference (0 = INTRA_FRAME, 1..7 = LAST..ALTREF, -1 = NONE). */
  refFrame: number
  /** Second reference for compound blocks (-1 = NONE, 0 = INTRA). */
  refFrame1: number
  /** AV1 prediction mode. */
  mode: number
  mv: Mv
  /** Second motion vector for compound blocks. */
  mv1: Mv
  partition: number
}

export interface MotionFieldContext {
  /** Temporal MV candidates on the (miRows+1)>>1 by (miCols+1)>>1 grid. */
  values: { valid: boolean; mv: Mv; refFrameOffset: number }[]
  stride: number
  orderHint: number
  orderHintBits: number
  /** Current frame's reference order hints, indexed by ref type 1..7. */
  refOrderHints: number[]
  allowHighPrecisionMv: boolean
  forceIntegerMv: boolean
}

export interface MvGridContext {
  miRows: number
  miCols: number
  tileMiRowStart: number
  tileMiRowEnd: number
  tileMiColStart: number
  tileMiColEnd: number
  sbMiSize: number
  miGrid: (MvRefBlock | null)[]
  /** Per reference type (1..7): true when the reference is in the future. */
  refFrameSignBias: boolean[]
  /** Present when the frame uses reference-frame motion vectors. */
  motion?: MotionFieldContext | null
}

export interface MvRefQuery {
  miRow: number
  miCol: number
  bsize: number
  widthMi: number
  heightMi: number
  partition: number
  /** Global-motion vectors for this block's two references. */
  gm0?: Mv
  gm1?: Mv
  /** True when the reference's global model is non-translational. */
  gm0NonTranslation?: boolean
  gm1NonTranslation?: boolean
}

export interface MvRefResult {
  modeContext: number
  refMvCount: number
  stack: Mv[]
  weights: number[]
  /** [nearest, near], zero-filled when the stack is short. */
  mvRefList: [Mv, Mv]
}

const MAX_REF_MV_STACK_SIZE = 8
const MAX_MV_REF_CANDIDATES = 2
const REF_CAT_LEVEL = 640
const MV_BORDER = 16 << 3
const BLOCK_8X8 = 3
const BLOCK_16X16 = 6
const BLOCK_64X64 = 12
const PARTITION_VERT_A = 6

const zeroMv = (): Mv => ({ row: 0, col: 0 })
const sameMv = (a: Mv, b: Mv) => a.row === b.row && a.col === b.col

function isInside(ctx: MvGridContext, miRow: number, miCol: number, rowOff: number, colOff: number): boolean {
  const r = miRow + rowOff
  const c = miCol + colOff
  return (
    r >= ctx.tileMiRowStart &&
    r < ctx.tileMiRowEnd &&
    c >= ctx.tileMiColStart &&
    c < ctx.tileMiColEnd
  )
}

function blockAt(ctx: MvGridContext, miRow: number, miCol: number, rowOff: number, colOff: number): MvRefBlock | null {
  if (!isInside(ctx, miRow, miCol, rowOff, colOff)) return null
  return ctx.miGrid[(miRow + rowOff) * ctx.miCols + (miCol + colOff)] ?? null
}

function hasNewmv(mode: number): boolean {
  return mode === 16 || mode === 24 || mode === 19 || mode === 20 || mode === 21 || mode === 22
}

function candidateMv(candidate: MvRefBlock, refIndex: number): Mv {
  return refIndex === 0 ? candidate.mv : candidate.mv1
}

function addRefMvCandidate(
  q: MvRefQuery,
  candidate: MvRefBlock | null,
  refFrame: number,
  weight: number,
  stack: Mv[],
  weights: number[],
  counts: { refMatch: number; newMv: number },
): void {
  if (!candidate || !candidate.isInter) return
  const candidateGlobal = (candidate.mode === 15 || candidate.mode === 23) &&
    Math.min(av1MiSizeWide[candidate.bsize]!, av1MiSizeHigh[candidate.bsize]!) >= 2
  for (let refIndex = 0; refIndex < 2; refIndex++) {
    const candidateRef = refIndex === 0 ? candidate.refFrame : candidate.refFrame1
    if (candidateRef !== refFrame) continue
    let mv = candidateMv(candidate, refIndex)
    if (candidateGlobal && q.gm0NonTranslation) mv = q.gm0 ?? zeroMv()
    let index = 0
    for (; index < stack.length; index++) {
      if (sameMv(stack[index]!, mv)) {
        weights[index]! += weight
        break
      }
    }
    if (index === stack.length && stack.length < MAX_REF_MV_STACK_SIZE) {
      stack.push({ row: mv.row, col: mv.col })
      weights.push(weight)
    }
    if (hasNewmv(candidate.mode)) counts.newMv++
    counts.refMatch++
  }
}

export function hasTopRight(ctx: MvGridContext, q: MvRefQuery): boolean {
  const sb = ctx.sbMiSize
  const maskRow = q.miRow & (sb - 1)
  const maskCol = q.miCol & (sb - 1)
  let bs = Math.max(q.widthMi, q.heightMi)
  if (bs > av1MiSizeWide[BLOCK_64X64]!) return false

  let hasTr = !((maskRow & bs) && (maskCol & bs))
  while (bs < sb) {
    if (maskCol & bs) {
      if (maskCol & (2 * bs) && maskRow & (2 * bs)) {
        hasTr = false
        break
      }
    } else {
      break
    }
    bs <<= 1
  }

  if (q.widthMi < q.heightMi) {
    const isLastVerticalRect = ((q.miCol + q.widthMi) & (q.heightMi - 1)) === 0
    if (!isLastVerticalRect) hasTr = true
  }
  if (q.widthMi > q.heightMi) {
    const isFirstHorizontalRect = (q.miRow & (q.widthMi - 1)) === 0
    if (!isFirstHorizontalRect) hasTr = false
  }
  if (q.partition === PARTITION_VERT_A && q.widthMi === q.heightMi) {
    if (maskRow & bs) hasTr = false
  }
  return hasTr
}

function scanRow(
  ctx: MvGridContext,
  q: MvRefQuery,
  refFrame: number,
  rowOffset: number,
  maxRowOffset: number,
  stack: Mv[],
  weights: number[],
  counts: { refMatch: number; newMv: number },
): number {
  const width8 = av1MiSizeWide[BLOCK_8X8]!
  const width16 = av1MiSizeWide[BLOCK_16X16]!
  let endMi = Math.min(q.widthMi, ctx.miCols - q.miCol, av1MiSizeWide[BLOCK_64X64]!)
  let colOffset = 0
  if (Math.abs(rowOffset) > 1) {
    colOffset = 1
    if ((q.miCol & 1) && q.widthMi < width8) colOffset--
  }
  const useStep16 = q.widthMi >= 16
  let processed = 0
  for (let i = 0; i < endMi; ) {
    const candidate = blockAt(ctx, q.miRow, q.miCol, rowOffset, colOffset + i)
    const candidateBsize = candidate?.bsize ?? 0
    const n4w = av1MiSizeWide[candidateBsize]! ?? 1
    let len = Math.min(q.widthMi, n4w)
    if (useStep16) len = Math.max(width16, len)
    else if (Math.abs(rowOffset) > 1) len = Math.max(len, width8)

    let weight = 2
    if (q.widthMi >= width8 && q.widthMi <= n4w) {
      const inc = Math.min(-maxRowOffset + rowOffset + 1, av1MiSizeHigh[candidateBsize]!)
      weight = Math.max(weight, inc)
      processed = inc - rowOffset - 1
    }
    addRefMvCandidate(q, candidate, refFrame, len * weight, stack, weights, counts)
    i += len
  }
  return processed
}

function scanCol(
  ctx: MvGridContext,
  q: MvRefQuery,
  refFrame: number,
  colOffset: number,
  maxColOffset: number,
  stack: Mv[],
  weights: number[],
  counts: { refMatch: number; newMv: number },
): number {
  const height8 = av1MiSizeHigh[BLOCK_8X8]!
  const height16 = av1MiSizeHigh[BLOCK_16X16]!
  let endMi = Math.min(q.heightMi, ctx.miRows - q.miRow, av1MiSizeHigh[BLOCK_64X64]!)
  let rowOffset = 0
  if (Math.abs(colOffset) > 1) {
    rowOffset = 1
    if ((q.miRow & 1) && q.heightMi < height8) rowOffset--
  }
  const useStep16 = q.heightMi >= 16
  let processed = 0
  for (let i = 0; i < endMi; ) {
    const candidate = blockAt(ctx, q.miRow, q.miCol, rowOffset + i, colOffset)
    const candidateBsize = candidate?.bsize ?? 0
    const n4h = av1MiSizeHigh[candidateBsize]!
    let len = Math.min(q.heightMi, n4h)
    if (useStep16) len = Math.max(height16, len)
    else if (Math.abs(colOffset) > 1) len = Math.max(len, height8)

    let weight = 2
    if (q.heightMi >= height8 && q.heightMi <= n4h) {
      const inc = Math.min(-maxColOffset + colOffset + 1, av1MiSizeWide[candidateBsize]!)
      weight = Math.max(weight, inc)
      processed = inc - colOffset - 1
    }
    addRefMvCandidate(q, candidate, refFrame, len * weight, stack, weights, counts)
    i += len
  }
  return processed
}

function scanBlk(
  ctx: MvGridContext,
  q: MvRefQuery,
  refFrame: number,
  rowOffset: number,
  colOffset: number,
  stack: Mv[],
  weights: number[],
  counts: { refMatch: number; newMv: number },
): void {
  const candidate = blockAt(ctx, q.miRow, q.miCol, rowOffset, colOffset)
  addRefMvCandidate(q, candidate, refFrame, 2 * av1MiSizeWide[BLOCK_8X8]!, stack, weights, counts)
}

function scanRowCompound(
  ctx: MvGridContext,
  q: MvRefQuery,
  ref0: number,
  ref1: number,
  rowOffset: number,
  maxRowOffset: number,
  stack0: Mv[],
  stack1: Mv[],
  weights: number[],
  counts: CompoundCounts,
): number {
  const width8 = av1MiSizeWide[BLOCK_8X8]!
  const width16 = av1MiSizeWide[BLOCK_16X16]!
  const endMi = Math.min(q.widthMi, ctx.miCols - q.miCol, av1MiSizeWide[BLOCK_64X64]!)
  let colOffset = 0
  if (Math.abs(rowOffset) > 1) {
    colOffset = 1
    if ((q.miCol & 1) && q.widthMi < width8) colOffset--
  }
  const useStep16 = q.widthMi >= 16
  let processed = 0
  for (let i = 0; i < endMi; ) {
    const candidate = blockAt(ctx, q.miRow, q.miCol, rowOffset, colOffset + i)
    const candidateBsize = candidate?.bsize ?? 0
    const n4w = av1MiSizeWide[candidateBsize]! ?? 1
    let len = Math.min(q.widthMi, n4w)
    if (useStep16) len = Math.max(width16, len)
    else if (Math.abs(rowOffset) > 1) len = Math.max(len, width8)
    let weight = 2
    if (q.widthMi >= width8 && q.widthMi <= n4w) {
      const inc = Math.min(-maxRowOffset + rowOffset + 1, av1MiSizeHigh[candidateBsize]!)
      weight = Math.max(weight, inc)
      processed = inc - rowOffset - 1
    }
    addCompoundRefMvCandidate(q, candidate, ref0, ref1, len * weight, stack0, stack1, weights, counts)
    i += len
  }
  return processed
}

function scanColCompound(
  ctx: MvGridContext,
  q: MvRefQuery,
  ref0: number,
  ref1: number,
  colOffset: number,
  maxColOffset: number,
  stack0: Mv[],
  stack1: Mv[],
  weights: number[],
  counts: CompoundCounts,
): number {
  const height8 = av1MiSizeHigh[BLOCK_8X8]!
  const height16 = av1MiSizeHigh[BLOCK_16X16]!
  const endMi = Math.min(q.heightMi, ctx.miRows - q.miRow, av1MiSizeHigh[BLOCK_64X64]!)
  let rowOffset = 0
  if (Math.abs(colOffset) > 1) {
    rowOffset = 1
    if ((q.miRow & 1) && q.heightMi < height8) rowOffset--
  }
  const useStep16 = q.heightMi >= 16
  let processed = 0
  for (let i = 0; i < endMi; ) {
    const candidate = blockAt(ctx, q.miRow, q.miCol, rowOffset + i, colOffset)
    const candidateBsize = candidate?.bsize ?? 0
    const n4h = av1MiSizeHigh[candidateBsize]! ?? 1
    let len = Math.min(q.heightMi, n4h)
    if (useStep16) len = Math.max(height16, len)
    else if (Math.abs(colOffset) > 1) len = Math.max(len, height8)
    let weight = 2
    if (q.heightMi >= height8 && q.heightMi <= n4h) {
      const inc = Math.min(-maxColOffset + colOffset + 1, av1MiSizeWide[candidateBsize]!)
      weight = Math.max(weight, inc)
      processed = inc - colOffset - 1
    }
    addCompoundRefMvCandidate(q, candidate, ref0, ref1, len * weight, stack0, stack1, weights, counts)
    i += len
  }
  return processed
}

function scanBlkCompound(
  ctx: MvGridContext,
  q: MvRefQuery,
  ref0: number,
  ref1: number,
  rowOffset: number,
  colOffset: number,
  stack0: Mv[],
  stack1: Mv[],
  weights: number[],
  counts: CompoundCounts,
): void {
  const candidate = blockAt(ctx, q.miRow, q.miCol, rowOffset, colOffset)
  addCompoundRefMvCandidate(
    q, candidate, ref0, ref1, 2 * av1MiSizeWide[BLOCK_8X8]!,
    stack0, stack1, weights, counts,
  )
}

function processSingleRefCandidate(
  candidate: MvRefBlock | null,
  refFrame: number,
  signBias: boolean[],
  stack: Mv[],
  weights: number[],
): void {
  if (!candidate || !candidate.isInter) return
  for (let refIndex = 0; refIndex < 2; refIndex++) {
    const candidateRef = refIndex === 0 ? candidate.refFrame : candidate.refFrame1
    if (candidateRef <= 0) continue
    let mv = candidateMv(candidate, refIndex)
    if (signBias[candidateRef] !== signBias[refFrame]) {
      mv = { row: -mv.row, col: -mv.col }
    }
    let found = false
    for (let i = 0; i < stack.length; i++) {
      if (sameMv(stack[i]!, mv)) { found = true; break }
    }
    if (!found) {
      // libaom caps the extension LOOP at MAX_MV_REF_CANDIDATES, but a
      // single neighbour can still push both of its references: the
      // loop can therefore observe three candidates afterwards.
      stack.push({ row: mv.row, col: mv.col })
      weights.push(2)
    }
  }
}

interface CompoundCounts {
  refMatch: number
  newMv: number
}

function addCompoundRefMvCandidate(
  q: MvRefQuery,
  candidate: MvRefBlock | null,
  ref0: number,
  ref1: number,
  weight: number,
  stack0: Mv[],
  stack1: Mv[],
  weights: number[],
  counts: CompoundCounts,
): void {
  if (!candidate || !candidate.isInter) return
  if (candidate.refFrame !== ref0 || candidate.refFrame1 !== ref1) return
  const candidateGlobal = (candidate.mode === 15 || candidate.mode === 23) &&
    Math.min(av1MiSizeWide[candidate.bsize]!, av1MiSizeHigh[candidate.bsize]!) >= 2
  const mv0 = candidateGlobal && q.gm0NonTranslation ? (q.gm0 ?? zeroMv()) : candidate.mv
  const mv1 = candidateGlobal && q.gm1NonTranslation ? (q.gm1 ?? zeroMv()) : candidate.mv1
  let index = 0
  for (; index < stack0.length; index++) {
    if (sameMv(stack0[index]!, mv0) && sameMv(stack1[index]!, mv1)) {
      weights[index]! += weight
      break
    }
  }
  if (index === stack0.length && stack0.length < MAX_REF_MV_STACK_SIZE) {
    stack0.push({ row: mv0.row, col: mv0.col })
    stack1.push({ row: mv1.row, col: mv1.col })
    weights.push(weight)
  }
  if (hasNewmv(candidate.mode)) counts.newMv++
  counts.refMatch++
}

function processCompoundRefCandidate(
  candidate: MvRefBlock | null,
  ref0: number,
  ref1: number,
  signBias: boolean[],
  refId: Mv[][],
  refIdCount: number[],
  refDiff: Mv[][],
  refDiffCount: number[],
): void {
  if (!candidate || !candidate.isInter) return
  const targets = [ref0, ref1]
  for (let rfIdx = 0; rfIdx < 2; rfIdx++) {
    const canRf = rfIdx === 0 ? candidate.refFrame : candidate.refFrame1
    if (canRf <= 0) continue
    const canMv = candidateMv(candidate, rfIdx)
    for (let cmpIdx = 0; cmpIdx < 2; cmpIdx++) {
      if (canRf === targets[cmpIdx] && refIdCount[cmpIdx]! < 2) {
        refId[cmpIdx]!.push({ row: canMv.row, col: canMv.col })
        refIdCount[cmpIdx] = refIdCount[cmpIdx]! + 1
      } else if (canRf > 0 && refDiffCount[cmpIdx]! < 2) {
        let mv = { row: canMv.row, col: canMv.col }
        if (signBias[canRf] !== signBias[targets[cmpIdx]!]) {
          mv = { row: -mv.row, col: -mv.col }
        }
        refDiff[cmpIdx]!.push(mv)
        refDiffCount[cmpIdx] = refDiffCount[cmpIdx]! + 1
      }
    }
  }
}

function sortCompoundStack(
  stack0: Mv[],
  stack1: Mv[],
  weights: number[],
  nearestCount: number,
): void {
  const swap = (a: number, b: number): void => {
    const m0 = stack0[a]!; stack0[a] = stack0[b]!; stack0[b] = m0
    const m1 = stack1[a]!; stack1[a] = stack1[b]!; stack1[b] = m1
    const w = weights[a]!; weights[a] = weights[b]!; weights[b] = w
  }
  let len = nearestCount
  while (len > 0) {
    let nrLen = 0
    for (let idx = 1; idx < len; idx++) {
      if (weights[idx - 1]! < weights[idx]!) { swap(idx - 1, idx); nrLen = idx }
    }
    len = nrLen
  }
  let total = stack0.length
  while (total > nearestCount) {
    let nrLen = nearestCount
    for (let idx = nearestCount + 1; idx < total; idx++) {
      if (weights[idx - 1]! < weights[idx]!) { swap(idx - 1, idx); nrLen = idx }
    }
    total = nrLen
  }
}

function sortStack(stack: Mv[], weights: number[], nearestCount: number): void {
  let len = nearestCount
  while (len > 0) {
    let nrLen = 0
    for (let idx = 1; idx < len; idx++) {
      if (weights[idx - 1]! < weights[idx]!) {
        const mv = stack[idx - 1]!
        stack[idx - 1] = stack[idx]!
        stack[idx] = mv
        const w = weights[idx - 1]!
        weights[idx - 1] = weights[idx]!
        weights[idx] = w
        nrLen = idx
      }
    }
    len = nrLen
  }
  let total = stack.length
  while (total > nearestCount) {
    let nrLen = nearestCount
    for (let idx = nearestCount + 1; idx < total; idx++) {
      if (weights[idx - 1]! < weights[idx]!) {
        const mv = stack[idx - 1]!
        stack[idx - 1] = stack[idx]!
        stack[idx] = mv
        const w = weights[idx - 1]!
        weights[idx - 1] = weights[idx]!
        weights[idx] = w
        nrLen = idx
      }
    }
    total = nrLen
  }
}

function clampMvRef(mv: Mv, ctx: MvGridContext, q: MvRefQuery): void {
  const bw = q.widthMi * 4
  const bh = q.heightMi * 4
  const left = -(q.miCol * 4) * 8 - bw * 8 - MV_BORDER
  const right = (ctx.miCols - q.widthMi - q.miCol) * 4 * 8 + bw * 8 + MV_BORDER
  const top = -(q.miRow * 4) * 8 - bh * 8 - MV_BORDER
  const bottom = (ctx.miRows - q.heightMi - q.miRow) * 4 * 8 + bh * 8 + MV_BORDER
  if (mv.col < left) mv.col = left
  else if (mv.col > right) mv.col = right
  if (mv.row < top) mv.row = top
  else if (mv.row > bottom) mv.row = bottom
}

export interface MvCompoundRefResult {
  modeContext: number
  refMvCount: number
  stack0: Mv[]
  stack1: Mv[]
  weights: number[]
  mvRefList0: [Mv, Mv]
  mvRefList1: [Mv, Mv]
}

/** Build the compound-reference candidate stack for one reference pair. */
export function findCompoundMvRefs(
  ctx: MvGridContext,
  q: MvRefQuery,
  ref0: number,
  ref1: number,
): MvCompoundRefResult {
  const stack0: Mv[] = []
  const stack1: Mv[] = []
  const weights: number[] = []
  const rowAdj = q.heightMi < 2 && (q.miRow & 1) ? 1 : 0
  const colAdj = q.widthMi < 2 && (q.miCol & 1) ? 1 : 0
  let maxRowOffset = 0
  let maxColOffset = 0
  if (q.miRow > ctx.tileMiRowStart) {
    maxRowOffset = -(3 << 1) + rowAdj
    if (q.heightMi < 2) maxRowOffset = -(2 << 1) + rowAdj
    maxRowOffset = Math.max(
      ctx.tileMiRowStart - q.miRow,
      Math.min(ctx.tileMiRowEnd - q.miRow - 1, maxRowOffset),
    )
  }
  if (q.miCol > ctx.tileMiColStart) {
    maxColOffset = -(3 << 1) + colAdj
    if (q.widthMi < 2) maxColOffset = -(2 << 1) + colAdj
    maxColOffset = Math.max(
      ctx.tileMiColStart - q.miCol,
      Math.min(ctx.tileMiColEnd - q.miCol - 1, maxColOffset),
    )
  }
  const rowCounts = { refMatch: 0, newMv: 0 }
  const colCounts = { refMatch: 0, newMv: 0 }
  let processedRows = 0
  let processedCols = 0
  if (Math.abs(maxRowOffset) >= 1) {
    processedRows = scanRowCompound(ctx, q, ref0, ref1, -1, maxRowOffset, stack0, stack1, weights, rowCounts)
  }
  if (Math.abs(maxColOffset) >= 1) {
    processedCols = scanColCompound(ctx, q, ref0, ref1, -1, maxColOffset, stack0, stack1, weights, colCounts)
  }
  if (hasTopRight(ctx, q)) {
    scanBlkCompound(ctx, q, ref0, ref1, -1, q.widthMi, stack0, stack1, weights, rowCounts)
  }
  const nearestMatch = (rowCounts.refMatch > 0 ? 1 : 0) + (colCounts.refMatch > 0 ? 1 : 0)
  const nearestRefmvCount = stack0.length
  for (let idx = 0; idx < nearestRefmvCount; idx++) weights[idx]! += REF_CAT_LEVEL

  let modeContext = addTemporalCandidates(ctx, q, ref0, ref1, stack0, stack1, weights)

  const outerRowCounts = { refMatch: rowCounts.refMatch, newMv: 0 }
  scanBlkCompound(ctx, q, ref0, ref1, -1, -1, stack0, stack1, weights, outerRowCounts)
  rowCounts.refMatch = outerRowCounts.refMatch
  for (let idx = 2; idx <= 3; idx++) {
    const rowOffset = -(idx << 1) + 1 + rowAdj
    const colOffset = -(idx << 1) + 1 + colAdj
    if (Math.abs(rowOffset) <= Math.abs(maxRowOffset) && Math.abs(rowOffset) > processedRows) {
      const counts = { refMatch: rowCounts.refMatch, newMv: 0 }
      processedRows = scanRowCompound(ctx, q, ref0, ref1, rowOffset, maxRowOffset, stack0, stack1, weights, counts)
      rowCounts.refMatch = counts.refMatch
    }
    if (Math.abs(colOffset) <= Math.abs(maxColOffset) && Math.abs(colOffset) > processedCols) {
      const counts = { refMatch: colCounts.refMatch, newMv: 0 }
      processedCols = scanColCompound(ctx, q, ref0, ref1, colOffset, maxColOffset, stack0, stack1, weights, counts)
      colCounts.refMatch = counts.refMatch
    }
  }
  const refMatchCount =
    (rowCounts.refMatch > 0 ? 1 : 0) + (colCounts.refMatch > 0 ? 1 : 0)
  if (nearestMatch === 0) {
    if (refMatchCount >= 1) modeContext |= 1
    if (refMatchCount === 1) modeContext |= 1 << 4
    else if (refMatchCount >= 2) modeContext |= 2 << 4
  } else if (nearestMatch === 1) {
    modeContext |= rowCounts.newMv + colCounts.newMv > 0 ? 2 : 3
    if (refMatchCount === 1) modeContext |= 3 << 4
    else if (refMatchCount >= 2) modeContext |= 4 << 4
  } else {
    modeContext |= rowCounts.newMv + colCounts.newMv >= 1 ? 4 : 5
    modeContext |= 5 << 4
  }
  sortCompoundStack(stack0, stack1, weights, nearestRefmvCount)

  const miWidth = Math.min(av1MiSizeWide[BLOCK_64X64]!, q.widthMi, ctx.miCols - q.miCol)
  const miHeight = Math.min(av1MiSizeHigh[BLOCK_64X64]!, q.heightMi, ctx.miRows - q.miRow)
  const miSize = Math.min(miWidth, miHeight)
  if (stack0.length < MAX_MV_REF_CANDIDATES) {
    const refId: Mv[][] = [[], []]
    const refDiff: Mv[][] = [[], []]
    const refIdCount = [0, 0]
    const refDiffCount = [0, 0]
    for (let idx = 0; Math.abs(maxRowOffset) >= 1 && idx < miSize;) {
      const candidate = blockAt(ctx, q.miRow, q.miCol, -1, idx)
      processCompoundRefCandidate(candidate, ref0, ref1, ctx.refFrameSignBias, refId, refIdCount, refDiff, refDiffCount)
      idx += candidate ? av1MiSizeWide[candidate.bsize]! : 1
    }
    for (let idx = 0; Math.abs(maxColOffset) >= 1 && idx < miSize;) {
      const candidate = blockAt(ctx, q.miRow, q.miCol, idx, -1)
      processCompoundRefCandidate(candidate, ref0, ref1, ctx.refFrameSignBias, refId, refIdCount, refDiff, refDiffCount)
      idx += candidate ? av1MiSizeHigh[candidate.bsize]! : 1
    }
    const compList: [Mv, Mv][] = []
    for (let idx = 0; idx < 2; idx++) {
      let compIdx = 0
      const comp: Mv[] = []
      for (let n = 0; n < refIdCount[idx]! && compIdx < MAX_MV_REF_CANDIDATES; n++, compIdx++) {
        comp.push(refId[idx]![n]!)
      }
      for (let n = 0; n < refDiffCount[idx]! && compIdx < MAX_MV_REF_CANDIDATES; n++, compIdx++) {
        comp.push(refDiff[idx]![n]!)
      }
      const gm = idx === 0 ? (q.gm0 ?? zeroMv()) : (q.gm1 ?? zeroMv())
      for (; compIdx < MAX_MV_REF_CANDIDATES; compIdx++) comp.push({ row: gm.row, col: gm.col })
      compList.push([comp[0]!, comp[1]!])
    }
    if (stack0.length) {
      const same = sameMv(compList[0]![0], stack0[0]!) && sameMv(compList[1]![0], stack1[0]!)
      const chosen = same ? 1 : 0
      stack0.push({ ...compList[0]![chosen]! })
      stack1.push({ ...compList[1]![chosen]! })
    } else {
      for (let idx = 0; idx < MAX_MV_REF_CANDIDATES; idx++) {
        stack0.push({ ...compList[0]![idx]! })
        stack1.push({ ...compList[1]![idx]! })
      }
    }
    weights.push(2)
  }
  for (let idx = 0; idx < stack0.length; idx++) {
    clampMvRef(stack0[idx]!, ctx, q)
    clampMvRef(stack1[idx]!, ctx, q)
  }
  const mvRefList0: [Mv, Mv] = [zeroMv(), zeroMv()]
  const mvRefList1: [Mv, Mv] = [zeroMv(), zeroMv()]
  for (let idx = 0; idx < Math.min(MAX_MV_REF_CANDIDATES, stack0.length); idx++) {
    mvRefList0[idx] = { row: stack0[idx]!.row, col: stack0[idx]!.col }
    mvRefList1[idx] = { row: stack1[idx]!.row, col: stack1[idx]!.col }
  }
  return {
    modeContext,
    refMvCount: stack0.length,
    stack0,
    stack1,
    weights,
    mvRefList0,
    mvRefList1,
  }
}

const MAX_FRAME_DISTANCE = 31
const MV_PROJ_LIMIT = (1 << 14) - 1

function relativeMvDist(bits: number, a: number, b: number): number {
  const m = 1 << (bits - 1)
  const diff = a - b
  return (diff & (m - 1)) - (diff & m)
}

function roundSignedMv(value: number, bits: number): number {
  const sign = value < 0 ? -1 : 1
  return sign * ((Math.abs(value) + (1 << (bits - 1))) >> bits)
}

function projectMvCandidate(ref: Mv, num: number, den: number): Mv {
  den = Math.min(den, MAX_FRAME_DISTANCE)
  num = num > 0 ? Math.min(num, MAX_FRAME_DISTANCE) : Math.max(num, -MAX_FRAME_DISTANCE)
  const project = (v: number): number => {
    const projected = roundSignedMv(v * num * av1DivMult[den]!, 14)
    return Math.max(-MV_PROJ_LIMIT, Math.min(MV_PROJ_LIMIT, projected))
  }
  return { row: project(ref.row), col: project(ref.col) }
}

interface TplCandidate {
  called: boolean
  available: boolean
  thisMv: Mv
  compMv: Mv
}

/** libaom's add_tpl_ref_mv for one sample position. */
function addTplRefMv(
  ctx: MvGridContext,
  q: MvRefQuery,
  ref0: number,
  ref1: number,
  blkRow: number,
  blkCol: number,
  stack0: Mv[],
  stack1: Mv[] | null,
  weights: number[],
): TplCandidate {
  const motion = ctx.motion!
  const none = { called: true, available: false, thisMv: zeroMv(), compMv: zeroMv() }
  const posRow = (q.miRow & 1) ? blkRow : blkRow + 1
  const posCol = (q.miCol & 1) ? blkCol : blkCol + 1
  const tplRow = q.miRow + posRow
  const tplCol = q.miCol + posCol
  if (
    tplRow < ctx.tileMiRowStart || tplRow >= ctx.tileMiRowEnd ||
    tplCol < ctx.tileMiColStart || tplCol >= ctx.tileMiColEnd
  ) return none
  const tpl = motion.values[(tplRow >> 1) * motion.stride + (tplCol >> 1)]
  if (!tpl || !tpl.valid) return none

  const offset0 = relativeMvDist(
    motion.orderHintBits,
    motion.orderHint,
    motion.refOrderHints[ref0] ?? 0,
  )
  const thisMv = lowerMvPrecision(
    projectMvCandidate(tpl.mv, offset0, tpl.refFrameOffset),
    motion.allowHighPrecisionMv,
    motion.forceIntegerMv,
  )
  let compMv = zeroMv()
  if (ref1 > 0) {
    const offset1 = relativeMvDist(
      motion.orderHintBits,
      motion.orderHint,
      motion.refOrderHints[ref1] ?? 0,
    )
    compMv = lowerMvPrecision(
      projectMvCandidate(tpl.mv, offset1, tpl.refFrameOffset),
      motion.allowHighPrecisionMv,
      motion.forceIntegerMv,
    )
  }

  if (stack1) {
    let idx = 0
    for (; idx < stack0.length; idx++) {
      if (sameMv(stack0[idx]!, thisMv) && sameMv(stack1[idx]!, compMv)) break
    }
    if (idx < stack0.length) weights[idx]! += 2
    else if (stack0.length < MAX_REF_MV_STACK_SIZE) {
      stack0.push(thisMv)
      stack1.push(compMv)
      weights.push(2)
    }
  } else {
    let idx = 0
    for (; idx < stack0.length; idx++) {
      if (sameMv(stack0[idx]!, thisMv)) break
    }
    if (idx < stack0.length) weights[idx]! += 2
    else if (stack0.length < MAX_REF_MV_STACK_SIZE) {
      stack0.push(thisMv)
      weights.push(2)
    }
  }
  return { called: true, available: true, thisMv, compMv }
}

function checkSbBorder(miRow: number, miCol: number, rowOffset: number, colOffset: number): boolean {
  const sb = 16
  const row = miRow & (sb - 1)
  const col = miCol & (sb - 1)
  return row + rowOffset >= 0 && row + rowOffset < sb && col + colOffset >= 0 && col + colOffset < sb
}

/** Add the temporal candidates and return the GLOBALMV context bit
 *  implied by the first (0,0) sample position. */
function addTemporalCandidates(
  ctx: MvGridContext,
  q: MvRefQuery,
  ref0: number,
  ref1: number,
  stack0: Mv[],
  stack1: Mv[] | null,
  weights: number[],
): number {
  if (!ctx.motion) return 0
  const voffset = Math.max(av1MiSizeHigh[BLOCK_8X8]!, q.heightMi)
  const hoffset = Math.max(av1MiSizeWide[BLOCK_8X8]!, q.widthMi)
  const blkRowEnd = Math.min(q.heightMi, av1MiSizeHigh[BLOCK_64X64]!)
  const blkColEnd = Math.min(q.widthMi, av1MiSizeWide[BLOCK_64X64]!)
  const samplePos = [
    [voffset, -2],
    [voffset, hoffset],
    [voffset - 2, hoffset],
  ]
  const allowExtension =
    q.heightMi >= av1MiSizeHigh[BLOCK_8X8]! &&
    q.heightMi < av1MiSizeHigh[BLOCK_64X64]! &&
    q.widthMi >= av1MiSizeWide[BLOCK_8X8]! &&
    q.widthMi < av1MiSizeWide[BLOCK_64X64]!
  const stepH = q.heightMi >= av1MiSizeHigh[BLOCK_64X64]! ? av1MiSizeHigh[BLOCK_16X16]! : av1MiSizeHigh[BLOCK_8X8]!
  const stepW = q.widthMi >= av1MiSizeWide[BLOCK_64X64]! ? av1MiSizeWide[BLOCK_16X16]! : av1MiSizeWide[BLOCK_8X8]!
  let available = 0
  let globalCtx = 0
  for (let blkRow = 0; blkRow < blkRowEnd; blkRow += stepH) {
    for (let blkCol = 0; blkCol < blkColEnd; blkCol += stepW) {
      const res = addTplRefMv(ctx, q, ref0, ref1, blkRow, blkCol, stack0, stack1, weights)
      if (blkRow === 0 && blkCol === 0) {
        available = res.available ? 1 : 0
        if (res.available) {
          const gm0 = q.gm0 ?? zeroMv()
          const gm1 = q.gm1 ?? zeroMv()
          if (
            Math.abs(res.thisMv.row - gm0.row) >= 16 ||
            Math.abs(res.thisMv.col - gm0.col) >= 16 ||
            (stack1 !== null && (
              Math.abs(res.compMv.row - gm1.row) >= 16 ||
              Math.abs(res.compMv.col - gm1.col) >= 16
            ))
          ) globalCtx = 1 << 3
        }
      }
    }
  }
  if (!available) globalCtx = 1 << 3
  if (allowExtension) {
    for (const [blkRow, blkCol] of samplePos) {
      if (!checkSbBorder(q.miRow, q.miCol, blkRow!, blkCol!)) continue
      addTplRefMv(ctx, q, ref0, ref1, blkRow!, blkCol!, stack0, stack1, weights)
    }
  }
  return globalCtx
}

/** Build the single-reference MV candidate stack for one block. */
export function findSingleRefMvRefs(
  ctx: MvGridContext,
  q: MvRefQuery,
  refFrame: number,
): MvRefResult {
  const stack: Mv[] = []
  const weights: number[] = []
  const rowAdj = q.heightMi < 2 && (q.miRow & 1) ? 1 : 0
  const colAdj = q.widthMi < 2 && (q.miCol & 1) ? 1 : 0
  let maxRowOffset = 0
  let maxColOffset = 0
  if (q.miRow > ctx.tileMiRowStart) {
    maxRowOffset = -(3 << 1) + rowAdj
    if (q.heightMi < 2) maxRowOffset = -(2 << 1) + rowAdj
    maxRowOffset = Math.max(
      ctx.tileMiRowStart - q.miRow,
      Math.min(ctx.tileMiRowEnd - q.miRow - 1, maxRowOffset),
    )
  }
  if (q.miCol > ctx.tileMiColStart) {
    maxColOffset = -(3 << 1) + colAdj
    if (q.widthMi < 2) maxColOffset = -(2 << 1) + colAdj
    maxColOffset = Math.max(
      ctx.tileMiColStart - q.miCol,
      Math.min(ctx.tileMiColEnd - q.miCol - 1, maxColOffset),
    )
  }

  const rowCounts = { refMatch: 0, newMv: 0 }
  const colCounts = { refMatch: 0, newMv: 0 }
  let processedRows = 0
  let processedCols = 0
  if (Math.abs(maxRowOffset) >= 1) {
    processedRows = scanRow(ctx, q, refFrame, -1, maxRowOffset, stack, weights, rowCounts)
  }
  if (Math.abs(maxColOffset) >= 1) {
    processedCols = scanCol(ctx, q, refFrame, -1, maxColOffset, stack, weights, colCounts)
  }
  if (hasTopRight(ctx, q)) {
    scanBlk(ctx, q, refFrame, -1, q.widthMi, stack, weights, rowCounts)
  }

  const nearestMatch = (rowCounts.refMatch > 0 ? 1 : 0) + (colCounts.refMatch > 0 ? 1 : 0)
  const nearestRefmvCount = stack.length
  for (let idx = 0; idx < nearestRefmvCount; idx++) weights[idx]! += REF_CAT_LEVEL

  let modeContext = addTemporalCandidates(ctx, q, refFrame, -1, stack, null, weights)

  // The outer scans feed the ROW/COL match counts (libaom passes
  // &row_match_count / &col_match_count with a dummy newmv counter).
  const outerRowCounts = { refMatch: rowCounts.refMatch, newMv: 0 }
  scanBlk(ctx, q, refFrame, -1, -1, stack, weights, outerRowCounts)
  rowCounts.refMatch = outerRowCounts.refMatch
  for (let idx = 2; idx <= 3; idx++) {
    const rowOffset = -(idx << 1) + 1 + rowAdj
    const colOffset = -(idx << 1) + 1 + colAdj
    if (Math.abs(rowOffset) <= Math.abs(maxRowOffset) && Math.abs(rowOffset) > processedRows) {
      const counts = { refMatch: rowCounts.refMatch, newMv: 0 }
      processedRows = scanRow(ctx, q, refFrame, rowOffset, maxRowOffset, stack, weights, counts)
      rowCounts.refMatch = counts.refMatch
    }
    if (Math.abs(colOffset) <= Math.abs(maxColOffset) && Math.abs(colOffset) > processedCols) {
      const counts = { refMatch: colCounts.refMatch, newMv: 0 }
      processedCols = scanCol(ctx, q, refFrame, colOffset, maxColOffset, stack, weights, counts)
      colCounts.refMatch = counts.refMatch
    }
  }

  const refMatchCount =
    (rowCounts.refMatch > 0 ? 1 : 0) + (colCounts.refMatch > 0 ? 1 : 0)
  if (nearestMatch === 0) {
    if (refMatchCount >= 1) modeContext |= 1
    if (refMatchCount === 1) modeContext |= 1 << 4
    else if (refMatchCount >= 2) modeContext |= 2 << 4
  } else if (nearestMatch === 1) {
    modeContext |= rowCounts.newMv + colCounts.newMv > 0 ? 2 : 3
    if (refMatchCount === 1) modeContext |= 3 << 4
    else if (refMatchCount >= 2) modeContext |= 4 << 4
  } else {
    modeContext |= rowCounts.newMv + colCounts.newMv >= 1 ? 4 : 5
    modeContext |= 5 << 4
  }

  sortStack(stack, weights, nearestRefmvCount)

  const miWidth = Math.min(av1MiSizeWide[BLOCK_64X64]!, q.widthMi, ctx.miCols - q.miCol)
  const miHeight = Math.min(av1MiSizeHigh[BLOCK_64X64]!, q.heightMi, ctx.miRows - q.miRow)
  const miSize = Math.min(miWidth, miHeight)
  for (
    let idx = 0;
    Math.abs(maxRowOffset) >= 1 && idx < miSize && stack.length < MAX_MV_REF_CANDIDATES;
  ) {
    const candidate = blockAt(ctx, q.miRow, q.miCol, -1, idx)
    processSingleRefCandidate(candidate, refFrame, ctx.refFrameSignBias, stack, weights)
    idx += candidate ? av1MiSizeWide[candidate.bsize]! : 1
  }
  for (
    let idx = 0;
    Math.abs(maxColOffset) >= 1 && idx < miSize && stack.length < MAX_MV_REF_CANDIDATES;
  ) {
    const candidate = blockAt(ctx, q.miRow, q.miCol, idx, -1)
    processSingleRefCandidate(candidate, refFrame, ctx.refFrameSignBias, stack, weights)
    idx += candidate ? av1MiSizeHigh[candidate.bsize]! : 1
  }

  for (const mv of stack) clampMvRef(mv, ctx, q)

  const gm = q.gm0 ?? zeroMv()
  const mvRefList: [Mv, Mv] = [{ row: gm.row, col: gm.col }, { row: gm.row, col: gm.col }]
  for (let idx = 0; idx < Math.min(MAX_MV_REF_CANDIDATES, stack.length); idx++) {
    mvRefList[idx] = { row: stack[idx]!.row, col: stack[idx]!.col }
  }
  return { modeContext, refMvCount: stack.length, stack, weights, mvRefList }
}

export function lowerMvPrecision(mv: Mv, allowHighPrecision: boolean, forceInteger: boolean): Mv {
  if (forceInteger) {
    return { row: Math.round(mv.row / 8) * 8, col: Math.round(mv.col / 8) * 8 }
  }
  const round = (v: number) => {
    if (allowHighPrecision || (v & 1) === 0) return v
    return v + (v > 0 ? -1 : 1)
  }
  return { row: round(mv.row), col: round(mv.col) }
}

export function readInterMode(
  modeContext: number,
  readSymbol: (cdf: Uint16Array, nsyms: number, field: string, context: number) => number,
  cdf: { newmv: Uint16Array[]; zeromv: Uint16Array[]; refmv: Uint16Array[] },
): number {
  const newCtx = modeContext & 7
  if (readSymbol(cdf.newmv[newCtx]!, 2, 'newmv', newCtx) === 0) return 16
  const zeroCtx = (modeContext >> 3) & 1
  if (readSymbol(cdf.zeromv[zeroCtx]!, 2, 'zeromv', zeroCtx) === 0) return 15
  const refCtx = (modeContext >> 4) & 31
  return readSymbol(cdf.refmv[refCtx]!, 2, 'refmv', refCtx) === 0 ? 13 : 14
}

export function readDrlIndex(
  mode: number,
  refMvCount: number,
  weights: number[],
  readSymbol: (cdf: Uint16Array, nsyms: number, field: string, context: number) => number,
  drlCdf: Uint16Array[],
): number {
  const drlCtx = (idx: number): number => {
    const a = weights[idx] ?? 0
    const b = weights[idx + 1] ?? 0
    if (a >= REF_CAT_LEVEL && b >= REF_CAT_LEVEL) return 0
    if (a >= REF_CAT_LEVEL && b < REF_CAT_LEVEL) return 1
    if (a < REF_CAT_LEVEL && b < REF_CAT_LEVEL) return 2
    return 0
  }
  if (mode === 16 || mode === 24) {
    // libaom leaves ref_mv_idx at the last decoded non-zero value
    // when the stack is too short to read another DRL bit.
    let refMvIdx = 0
    for (let idx = 0; idx < 2; idx++) {
      if (refMvCount > idx + 1) {
        const ctx = drlCtx(idx)
        const bit = readSymbol(drlCdf[ctx]!, 2, 'drl_index', ctx)
        refMvIdx = idx + bit
        if (bit === 0) return refMvIdx
      }
    }
    return refMvIdx
  }
  if (mode === 14 || mode === 18 || mode === 21 || mode === 22) {
    let refMvIdx = 0
    for (let idx = 1; idx < 3; idx++) {
      if (refMvCount > idx + 1) {
        const ctx = drlCtx(idx)
        const bit = readSymbol(drlCdf[ctx]!, 2, 'drl_index', ctx)
        refMvIdx = idx + bit - 1
        if (bit === 0) return refMvIdx
      }
    }
    return refMvIdx
  }
  return 0
}
