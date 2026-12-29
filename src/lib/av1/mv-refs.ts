/** AV1 single-reference motion-vector candidate stack (decoder chunk).
 *
 *  This is the spatial part of libaom's setup_ref_mv_list for the
 *  single-reference case: scan the neighbouring mode-info grid, weight
 *  and rank candidate MVs, derive the mode context, and extend the
 *  stack to MAX_MV_REF_CANDIDATES. Temporal MV projection
 *  (use_ref_frame_mvs) and compound references are named rejections
 *  at the frame-header level.
 */
import { av1MiSizeHigh, av1MiSizeWide } from './tables'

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
  /** 0 = INTRA_FRAME, 1..7 = LAST..ALTREF, -1 = NONE. */
  refFrame: number
  /** AV1 prediction mode (NEARESTMV=13, NEARMV=14, GLOBALMV=15, NEWMV=16). */
  mode: number
  mv: Mv
  partition: number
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
}

export interface MvRefQuery {
  miRow: number
  miCol: number
  bsize: number
  widthMi: number
  heightMi: number
  partition: number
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
  return mode === 16 || mode === 20 // NEWMV or NEW_NEWMV
}

function addRefMvCandidate(
  candidate: MvRefBlock | null,
  refFrame: number,
  weight: number,
  stack: Mv[],
  weights: number[],
  counts: { refMatch: number; newMv: number },
): void {
  if (!candidate || !candidate.isInter) return
  if (candidate.refFrame !== refFrame) return
  const mv = candidate.mv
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

function hasTopRight(ctx: MvGridContext, q: MvRefQuery): boolean {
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
    addRefMvCandidate(candidate, refFrame, len * weight, stack, weights, counts)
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
    addRefMvCandidate(candidate, refFrame, len * weight, stack, weights, counts)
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
  addRefMvCandidate(candidate, refFrame, 2 * av1MiSizeWide[BLOCK_8X8]!, stack, weights, counts)
}

function processSingleRefCandidate(
  candidate: MvRefBlock | null,
  refFrame: number,
  signBias: boolean[],
  stack: Mv[],
  weights: number[],
): void {
  if (!candidate || !candidate.isInter || candidate.refFrame <= 0) return
  let mv = candidate.mv
  if (signBias[candidate.refFrame] !== signBias[refFrame]) {
    mv = { row: -mv.row, col: -mv.col }
  }
  for (let i = 0; i < stack.length; i++) {
    if (sameMv(stack[i]!, mv)) return
  }
  if (stack.length < MAX_MV_REF_CANDIDATES) {
    stack.push({ row: mv.row, col: mv.col })
    weights.push(2)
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
  let modeContext = 0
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

  const mvRefList: [Mv, Mv] = [zeroMv(), zeroMv()]
  for (let idx = stack.length; idx < MAX_MV_REF_CANDIDATES; idx++) mvRefList[idx] = zeroMv()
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
  if (mode === 16 || mode === 20) {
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
  if (mode === 14) {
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
