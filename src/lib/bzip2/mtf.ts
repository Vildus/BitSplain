/**
 * Move-to-front + the RUNA/RUNB run coder (bzip2's RLE2).
 *
 * The MTF list holds the block's used byte values; coded symbol s ∈
 * [2, nInUse] addresses list position s−1 (position 0 — the front — is
 * never coded directly: repeats of the front byte are coded as runs).
 * A run of N copies of the front byte is coded as the bijective base-2
 * digits of N (RUNA = 1, RUNB = 2, least significant digit first),
 * followed by the next real symbol (or EOB).
 */

/** The bijective base-2 digits of a run count (for tests / round trips). */
export function runDigits(count: number): number[] {
  if (count < 1) throw new Error('run count must be ≥ 1')
  const digits: number[] = []
  let n = count
  while (n > 0) {
    // Extract the least significant bijective base-2 digit (1 or 2).
    const r = (((n - 1) % 2) + 2) % 2 // 0 → digit 1 (RUNA), 1 → digit 2 (RUNB)
    digits.push(r === 0 ? 1 : 2)
    n = (n - (r === 0 ? 1 : 2)) / 2
  }
  return digits
}

/** The run count encoded by a sequence of RUNA(1)/RUNB(2) digits, LSB first. */
export function digitsValue(digits: number[]): number {
  let value = 0
  let scale = 1
  for (const digit of digits) {
    value += digit * scale
    scale *= 2
  }
  return value
}

/** A move-to-front list over the block's used alphabet. */
export class MoveToFront {
  private readonly list: number[]

  constructor(alphabet: number[]) {
    this.list = [...alphabet]
  }

  get length(): number {
    return this.list.length
  }

  /** The front value (emitted by runs). */
  get front(): number {
    return this.list[0]!
  }

  /** Read the value at a position and move it to the front. */
  move(position: number): number {
    const value = this.list[position]!
    this.list.splice(position, 1)
    this.list.unshift(value)
    return value
  }

  /** A snapshot of the current order (for the UI replay). */
  snapshot(): number[] {
    return [...this.list]
  }
}
