/**
 * Cursor replay for JPEG: from the step log up to the timeline cursor,
 * compute the per-component decode progress and the CURRENT BLOCK's
 * partial coefficient state — the DCT tab's live pipeline and the
 * Image tab's block overlay both derive from this, so they can never
 * disagree.
 *
 * PERFORMANCE: a naive replay walks every step up to the cursor —
 * O(cursor) per timeline tick, which on a large JPEG (hundreds of
 * thousands of steps) made scrubbing grind to a halt deep into the
 * image. This engine checkpoints the (small) state every STRIDE steps
 * and replays only from the newest checkpoint at-or-below the cursor —
 * O(STRIDE) per tick in EITHER direction. Engines are cached per step
 * array (WeakMap), so both panels share one.
 */
import type { DecodeStep } from '../steps'

export interface JpegCurrentBlock {
  componentIndex: number
  block: number
  /** Partial coefficients, natural order (untouched stay 0). */
  coeffs: Int16Array
  /** Whether this block's EOB has been seen at/behind the cursor. */
  eobSeen: boolean
  /** Coefficients written so far (1 + ACs). */
  written: number
  /** Natural indices decoded so far in this block. */
  decodedNaturals: Set<number>
}

export interface JpegCursorState {
  /** Blocks decoded (DC step seen) per component index → count. */
  decodedBlocks: Map<number, number>
  /** The block the cursor is inside (or the last one touched). */
  currentBlock: JpegCurrentBlock | null
  /** Quantization values revealed per table (DQT read order count). */
  quantRevealed: Map<number, number>
  /** Huffman symbols revealed per table, keyed "tc/th". */
  huffmanRevealed: Map<string, number>
}

/** Steps between checkpoints — the per-tick replay bound. */
const STRIDE = 2048

function emptyState(): JpegCursorState {
  return {
    decodedBlocks: new Map(),
    currentBlock: null,
    quantRevealed: new Map(),
    huffmanRevealed: new Map(),
  }
}

function cloneState(state: JpegCursorState): JpegCursorState {
  return {
    decodedBlocks: new Map(state.decodedBlocks),
    currentBlock: state.currentBlock
      ? {
          componentIndex: state.currentBlock.componentIndex,
          block: state.currentBlock.block,
          coeffs: new Int16Array(state.currentBlock.coeffs),
          eobSeen: state.currentBlock.eobSeen,
          written: state.currentBlock.written,
          decodedNaturals: new Set(state.currentBlock.decodedNaturals),
        }
      : null,
    quantRevealed: new Map(state.quantRevealed),
    huffmanRevealed: new Map(state.huffmanRevealed),
  }
}

/**
 * Enter a block context, seeding its coefficients from the scan's
 * initial planes (progressive scans refine prior scans' values; the
 * steps only carry the coefficients they touch).
 */
function enterBlock(
  state: JpegCursorState,
  componentIndex: number,
  block: number,
  initialPlanes: Map<number, Int16Array> | null,
): JpegCurrentBlock {
  const coeffs = new Int16Array(64)
  const initial = initialPlanes?.get(componentIndex)
  if (initial && block * 64 + 64 <= initial.length) {
    for (let i = 0; i < 64; i++) coeffs[i] = initial[block * 64 + i]!
  }
  const current: JpegCurrentBlock = {
    componentIndex,
    block,
    coeffs,
    eobSeen: false,
    written: 0,
    decodedNaturals: new Set<number>(),
  }
  state.currentBlock = current
  return current
}

/** Apply steps (from, upto] to a state, mutating it. */
function applyRange(
  steps: DecodeStep[],
  from: number,
  upto: number,
  state: JpegCursorState,
  initialPlanes: Map<number, Int16Array> | null,
): void {
  for (let i = from + 1; i <= upto && i < steps.length; i++) {
    const step = steps[i]!
    switch (step.type) {
      case 'jpeg:quant-value':
        state.quantRevealed.set(step.tableId, (state.quantRevealed.get(step.tableId) ?? 0) + 1)
        break
      case 'jpeg:huffman-symbol':
        state.huffmanRevealed.set(
          `${step.tc}/${step.th}`,
          (state.huffmanRevealed.get(`${step.tc}/${step.th}`) ?? 0) + 1,
        )
        break
      case 'jpeg:dc': {
        if (
          !state.currentBlock ||
          state.currentBlock.componentIndex !== step.componentIndex ||
          state.currentBlock.block !== step.block
        ) {
          enterBlock(state, step.componentIndex, step.block, initialPlanes)
        }
        const current = state.currentBlock!
        current.coeffs[0] = step.value
        current.decodedNaturals.add(0)
        current.written = Math.max(current.written, 1)
        // A COUNT of decoded blocks — NOT max-index+1: interleaved scans
        // decode blocks in MCU order (0, 1, W, W+1, …), so a raster
        // prefix assumption would report the whole first row decoded
        // after the second MCU block.
        state.decodedBlocks.set(
          step.componentIndex,
          (state.decodedBlocks.get(step.componentIndex) ?? 0) + 1,
        )
        break
      }
      case 'jpeg:ac':
        if (step.natural >= 0) {
          if (
            !state.currentBlock ||
            state.currentBlock.componentIndex !== step.componentIndex ||
            state.currentBlock.block !== step.block
          ) {
            enterBlock(state, step.componentIndex, step.block, initialPlanes)
            // AC-only scans (progressive) still make block progress.
            state.decodedBlocks.set(
              step.componentIndex,
              (state.decodedBlocks.get(step.componentIndex) ?? 0) + 1,
            )
          }
          const current = state.currentBlock!
          current.coeffs[step.natural] = step.value
          current.decodedNaturals.add(step.natural)
          current.written++
        }
        break
      case 'jpeg:refine-dc': {
        if (
          !state.currentBlock ||
          state.currentBlock.componentIndex !== step.componentIndex ||
          state.currentBlock.block !== step.block
        ) {
          enterBlock(state, step.componentIndex, step.block, initialPlanes)
          state.decodedBlocks.set(
            step.componentIndex,
            (state.decodedBlocks.get(step.componentIndex) ?? 0) + 1,
          )
        }
        const current = state.currentBlock!
        current.coeffs[0] = step.value
        current.decodedNaturals.add(0)
        current.written = Math.max(current.written, 1)
        break
      }
      case 'jpeg:refine-bit': {
        if (
          !state.currentBlock ||
          state.currentBlock.componentIndex !== step.componentIndex ||
          state.currentBlock.block !== step.block
        ) {
          enterBlock(state, step.componentIndex, step.block, initialPlanes)
          state.decodedBlocks.set(
            step.componentIndex,
            (state.decodedBlocks.get(step.componentIndex) ?? 0) + 1,
          )
        }
        const current = state.currentBlock!
        current.coeffs[step.natural] = step.value
        current.decodedNaturals.add(step.natural)
        current.written++
        break
      }
      case 'jpeg:eob-run': {
        if (
          !state.currentBlock ||
          state.currentBlock.componentIndex !== step.componentIndex ||
          state.currentBlock.block !== step.block
        ) {
          enterBlock(state, step.componentIndex, step.block, initialPlanes)
          state.decodedBlocks.set(
            step.componentIndex,
            (state.decodedBlocks.get(step.componentIndex) ?? 0) + 1,
          )
        }
        state.currentBlock!.eobSeen = true
        // The run's OTHER blocks are consumed silently (no steps): the
        // mask must NOT jump ahead of the cursor — the image panel
        // clamps the reveal to the current block instead (for AC
        // scans the block index is the raster position).
        break
      }
      case 'jpeg:eob':
        if (state.currentBlock) state.currentBlock.eobSeen = true
        break
    }
  }
}

/** Checkpointed replay engine: O(STRIDE) per at() call, either direction. */
class JpegCursorReplay {
  /** Sorted by upto ascending; [0] is always the empty state at -1. */
  private checkpoints: { upto: number; state: JpegCursorState }[] = [
    { upto: -1, state: emptyState() },
  ]

  constructor(
    private readonly steps: DecodeStep[],
    /** Progressive: the planes this scan's steps refine (for seeding). */
    private readonly initialPlanes: Map<number, Int16Array> | null,
  ) {}

  at(upto: number): JpegCursorState {
    if (upto < 0) return emptyState()
    // The newest checkpoint at or below the cursor.
    let idx = this.checkpoints.length - 1
    while (idx > 0 && this.checkpoints[idx]!.upto > upto) idx--
    const cp = this.checkpoints[idx]!
    const state = cloneState(cp.state)
    let covered = cp.upto

    // Long jumps walk in STRIDE chunks, checkpointing each boundary so
    // later calls (forward or backward) stay within one stride.
    while (covered + STRIDE <= upto) {
      const next = covered + STRIDE
      applyRange(this.steps, covered, next, state, this.initialPlanes)
      covered = next
      this.insertCheckpoint(covered, state)
    }
    applyRange(this.steps, covered, upto, state, this.initialPlanes)
    return state
  }

  private insertCheckpoint(upto: number, state: JpegCursorState): void {
    // Sorted insert (skip duplicates).
    let at = this.checkpoints.length
    while (at > 0 && this.checkpoints[at - 1]!.upto > upto) at--
    if (at > 0 && this.checkpoints[at - 1]!.upto === upto) return
    if (at < this.checkpoints.length && this.checkpoints[at]!.upto === upto) return
    this.checkpoints.splice(at, 0, { upto, state: cloneState(state) })
  }
}

/** Engines per step array — both tabs share one. */
const engines = new WeakMap<DecodeStep[], JpegCursorReplay>()

export function replayJpegCursor(
  steps: DecodeStep[],
  upto: number,
  /** Progressive scans: the planes the steps refine (block seeding). */
  initialPlanes?: Map<number, Int16Array>,
): JpegCursorState {
  let engine = engines.get(steps)
  if (!engine) {
    engine = new JpegCursorReplay(steps, initialPlanes ?? null)
    engines.set(steps, engine)
  }
  return engine.at(upto)
}

/**
 * The per-component block DECODE order — MCU order for interleaved
 * scans (for each MCU, row-major: every component's h×v blocks in
 * row-major within the MCU), raster order otherwise. The image mask
 * unhides blocks following this sequence: with chroma subsampling, Y
 * blocks decode as 0, 1, W, W+1 within each MCU, so un-hiding by a
 * raster prefix would light the whole first row after the second
 * block.
 */
export function jpegDecodeOrder(
  components: { index: number; h: number; v: number; blocksWide: number; blocksHigh: number }[],
  interleaved: boolean,
  mcusPerRow: number,
  mcuCount: number,
): Map<number, number[]> {
  const orders = new Map<number, number[]>()
  if (interleaved) {
    const mcuRows = Math.ceil(mcuCount / mcusPerRow)
    for (const comp of components) {
      const order: number[] = []
      for (let mr = 0; mr < mcuRows; mr++) {
        for (let mc = 0; mc < mcusPerRow; mc++) {
          for (let by = 0; by < comp.v; by++) {
            for (let bx = 0; bx < comp.h; bx++) {
              order.push((mr * comp.v + by) * comp.blocksWide + mc * comp.h + bx)
            }
          }
        }
      }
      orders.set(comp.index, order)
    }
  } else {
    for (const comp of components) {
      orders.set(comp.index, Array.from({ length: comp.blocksWide * comp.blocksHigh }, (_, b) => b))
    }
  }
  return orders
}

/**
 * The image mask's decoded count for a scan's component.
 *
 * The step count alone is wrong twice over for progressive AC scans:
 * EOBn runs consume blocks WITHOUT producing steps (the count lags
 * behind the scan position), and an EOBn read must not reveal the
 * whole run at once (the mask would run ahead of the amber cursor).
 * The fix: in non-interleaved scans the block index IS the raster
 * position, so clamping up to the CURRENT block reveals exactly what
 * is decided — never more. The scan's last step flushes any trailing
 * EOBn-consumed blocks.
 */
export function maskDecodedCount(
  scan: {
    interleaved: boolean
    componentIndex: number
    mcuCount: number
    stepEnd: number
  },
  state: JpegCursorState | null,
  cursor: number,
): number {
  if (!state) return 0
  let decoded = state.decodedBlocks.get(scan.componentIndex) ?? 0
  const cb = state.currentBlock
  if (!scan.interleaved && cb && cb.componentIndex === scan.componentIndex) {
    decoded = Math.max(decoded, cb.block + 1)
  }
  if (cursor >= scan.stepEnd - 1) {
    decoded = Math.max(decoded, scan.mcuCount)
  }
  return decoded
}

/** The naive replay — the correctness oracle for the checkpointed engine. */
export function replayJpegCursorNaive(
  steps: DecodeStep[],
  upto: number,
  initialPlanes?: Map<number, Int16Array>,
): JpegCursorState {
  const state = emptyState()
  applyRange(steps, -1, upto, state, initialPlanes ?? null)
  return state
}
