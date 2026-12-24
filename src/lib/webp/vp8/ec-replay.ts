/**
 * The on-demand EC re-derivation for token steps: the bool decoder
 * is deterministic, so any macroblock's token bools can be
 * re-RECORDED by restoring its row's snapshot (the token decoder
 * state + the row's nz context, taken during the decode) and
 * replaying the row — quietly through the earlier macroblocks (just
 * feeding the nz state), recording through the target. O(row), about
 * a millisecond — no per-token bool records are ever stored.
 */
import type { Vp8BoolRecord } from '../../steps'
import type { Vp8FrameHeader } from './frame-header'
import type { Vp8RowSnapshot } from './mb-modes'
import { Vp8BoolDecoder } from './bool-decoder'
import { buildBands, parseResiduals, type Vp8TokenEvent } from './tokens'

/** The per-MB data the replay needs (the model's MB satisfies this
 *  structurally — kept minimal to avoid coupling). */
export interface Vp8EcReplayMb {
  mbRow: number
  mbCol: number
  ymode: number
  /** Inter frames: SPLITMV is the other 4×4 token shape (no Y2). */
  interMode?: number
  skip: boolean
  ydc: number
  yac: number
  y2dc: number
  y2ac: number
  uvdc: number
  uvac: number
}

/** The byte range of DCT partition p (0-based). */
function partitionRange(header: Vp8FrameHeader, p: number): { start: number; end: number } {
  const numParts = header.partitionCount
  let at = header.partition0End + (numParts - 1) * 3
  for (let i = 0; i < p; i++) {
    at += header.partitionSizes[i + 1]!
  }
  return { start: at, end: at + header.partitionSizes[p + 1]! }
}

/**
 * Re-record one macroblock's token bools: returns the bool records
 * per EVENT of that macroblock (the panel picks the current token's
 * ordinal). Null when it has no tokens (skipped).
 */
export function deriveVp8TokenBools(
  bytes: Uint8Array,
  header: Vp8FrameHeader,
  mbs: readonly Vp8EcReplayMb[],
  mbW: number,
  snapshot: Vp8RowSnapshot,
  targetCol: number,
): { perEvent: Vp8BoolRecord[][]; eventCount: number; events: Vp8TokenEvent[] } | null {
  void mbW
  const targetRow = snapshot.mbRow
  const rowMbs = mbs.filter((mb) => mb.mbRow === targetRow)
  if (rowMbs.length === 0) return null
  const target = rowMbs.find((mb) => mb.mbCol === targetCol)
  if (!target || target.skip) return null

  // The row's partition decoder, restored to the row's start.
  const numParts = header.partitionCount
  const part = partitionRange(header, targetRow & (numParts - 1))
  const dec = new Vp8BoolDecoder(bytes, part.start, part.end)
  dec.restore(snapshot.decoder)
  dec.quiet = false // recording (the snapshot stored quiet = true)

  // The row's nz context at its start.
  const nz = {
    above: snapshot.above.slice(),
    aboveDc: snapshot.aboveDc.slice(),
    left: snapshot.left,
    leftDc: snapshot.leftDc,
  }
  const bands = buildBands(header.tokenProbs)

  // Quietly replay the macroblocks before the target (feeding the nz
  // state — skipped macroblocks reset their nz entries), then record
  // the target's tokens.
  const perEvent: Vp8BoolRecord[][] = []
  let events: Vp8TokenEvent[] = []
  for (const mb of rowMbs) {
    const isI4x4 = mb.ymode === 4 || mb.interMode === 9
    if (mb.mbCol < targetCol) {
      if (mb.skip) {
        nz.above[mb.mbCol] = 0
        nz.left = 0
        if (!isI4x4) {
          nz.aboveDc[mb.mbCol] = 0
          nz.leftDc = 0
        }
        continue
      }
      dec.quiet = true
      parseResiduals(
        dec,
        bands,
        {
          y1: [mb.ydc, mb.yac],
          y2: [mb.y2dc, mb.y2ac],
          uv: [mb.uvdc, mb.uvac],
        },
        isI4x4,
        nz,
        mb.mbCol,
      )
      continue
    }
    // The target macroblock: record its tokens.
    dec.quiet = false
    const res = parseResiduals(
      dec,
      bands,
      {
        y1: [mb.ydc, mb.yac],
        y2: [mb.y2dc, mb.y2ac],
        uv: [mb.uvdc, mb.uvac],
      },
      isI4x4,
      nz,
      mb.mbCol,
      () => {
        perEvent.push(dec.takeBools())
      },
    )
    void mbW
    events = res.events
    break
  }
  if (perEvent.length === 0) return null
  return { perEvent, eventCount: perEvent.length, events }
}
