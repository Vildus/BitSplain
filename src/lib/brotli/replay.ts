/**
 * Checkpointed cursor replay for brotli panel state: recovers the
 * distance ring buffer at any timeline position in O(steps-per-tick)
 * forward or O(checkpoint-gap) backward — the same pattern the JPEG
 * DCT replay uses.
 */
import type { DecodeStep } from '../steps'
import { CMD_LUT } from './tables'

export interface BrotliRingState {
  /** The four most recent distances, ring order. */
  rb: [number, number, number, number]
  /** The ring's write index (mod 4 into the raw slot array). */
  idx: number
}

const INITIAL: BrotliRingState = { rb: [16, 15, 11, 4], idx: 0 }

/** Apply one step to a ring state (mutating a copy the caller owns). */
function applyStep(state: BrotliRingState, step: DecodeStep): void {
  switch (step.type) {
    case 'br:command': {
      // An implicit distance (LUT distance_code >= 0) rolls the index
      // back so the last distance is reused.
      if (CMD_LUT[step.cmdCode]!.distanceCode >= 0) state.idx--
      break
    }
    case 'br:distance': {
      // Short codes 0-3 reference the ring; only code 0 rolls back.
      if (step.code <= 3) state.idx -= 1 >> step.code
      break
    }
    case 'br:copy': {
      state.rb[state.idx & 3] = step.distance
      state.idx++
      break
    }
    case 'br:dictionary': {
      // Dictionary references compensate the double roll instead of
      // pushing.
      state.idx += step.distanceContext
      break
    }
    default:
      break
  }
}

function clone(state: BrotliRingState): BrotliRingState {
  return { rb: [state.rb[0]!, state.rb[1]!, state.rb[2]!, state.rb[3]!], idx: state.idx }
}

const CHECKPOINT_GAP = 4096

/**
 * Replay the ring state at `cursor` (a step index). Checkpoints every
 * CHECKPOINT_GAP steps make backward jumps cheap; forward moves
 * continue from the cached position.
 */
export class BrotliRingReplay {
  private checkpoints: BrotliRingState[] = [clone(INITIAL)]
  private lastCursor = -1
  private lastState = clone(INITIAL)

  constructor(private steps: DecodeStep[]) {}

  at(cursor: number): BrotliRingState {
    const clamped = Math.max(0, Math.min(cursor, this.steps.length))
    if (clamped === this.lastCursor) return this.lastState
    if (clamped < this.lastCursor) {
      // Backward jump: resume from the nearest checkpoint.
      const cpIndex = Math.min(Math.floor(clamped / CHECKPOINT_GAP), this.checkpoints.length - 1)
      this.lastState = clone(this.checkpoints[cpIndex]!)
      this.lastCursor = cpIndex * CHECKPOINT_GAP
    }
    while (this.lastCursor < clamped) {
      const step = this.steps[this.lastCursor]
      if (step) applyStep(this.lastState, step)
      this.lastCursor++
      if (this.lastCursor % CHECKPOINT_GAP === 0) {
        this.checkpoints[this.lastCursor / CHECKPOINT_GAP] = clone(this.lastState)
      }
    }
    return this.lastState
  }

  /** The ring in age order: [last, 2nd-last, 3rd-last, 4th-last]. */
  static ageOrder(state: BrotliRingState): number[] {
    return [0, 1, 2, 3].map((age) => state.rb[(state.idx - 1 - age) & 3]!)
  }
}
