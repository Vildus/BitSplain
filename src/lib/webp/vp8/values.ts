/**
 * The semantic-value recorder for VP8 symbol steps (the EC tab's
 * two-level walk). The bool decoder already records every decision;
 * this marks the boundaries between the VALUES those decisions
 * construct, so the value table can show "skip = false" or
 * "MV (12,−4)" and the bit decoder below it can walk exactly the
 * bits of the selected value.
 *
 * Inferred values (an inherited segment id, a disabled skip bit, a
 * neighbor-derived MV) are recorded with an EMPTY bool range — the
 * UI shows them, and says no bits were read.
 */
import type { Vp8BoolDecoder } from './bool-decoder'
import type { Vp8ValueRow } from '../../steps'

export class Vp8ValueRecorder {
  readonly rows: Vp8ValueRow[] = []

  constructor(private readonly dec: Vp8BoolDecoder) {}

  /** The current bool-record index (call before the value's reads). */
  start(): number {
    return this.dec.peekBools().length
  }

  /** The current bool-record index (call after the value's reads). */
  current(): number {
    return this.dec.peekBools().length
  }

  /** Close a value started at `start`: its bools are [start, end).
   *  The explicit end is for the SPLITMV rows — sixteen 4×4 MV rows
   *  share the partition's one bool range (one coded value, sixteen
   *  sub-block meanings). */
  push(field: string, value: string, meaning: string, start: number, end?: number): void {
    this.rows.push({
      field,
      value,
      meaning,
      boolStart: start,
      boolEnd: end ?? this.dec.peekBools().length,
    })
  }
}
