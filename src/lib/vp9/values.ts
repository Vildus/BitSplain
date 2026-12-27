/** Semantic-value boundaries inside a VP9 symbol step (the EC tab's
 *  two-level walk): each row names the value the bools constructed,
 *  from `vp9:partition` / `vp9:block` steps' recorded decisions. */
import type { Vp9BoolDecoder } from './bool-decoder'

export interface Vp9ValueRow {
  field: string
  value: string
  meaning: string
  boolStart: number
  boolEnd: number
}

export class Vp9ValueRecorder {
  readonly rows: Vp9ValueRow[] = []

  constructor(private readonly dec: Vp9BoolDecoder) {}

  start(): number {
    return this.dec.peekBools().length
  }

  current(): number {
    return this.dec.peekBools().length
  }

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
