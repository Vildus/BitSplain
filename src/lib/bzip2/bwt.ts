/**
 * The Burrows-Wheeler Transform and its inverse — pure functions, unit
 * tested against hand-computed vectors and round trips.
 *
 * The decoder uses bzip2's O(n) counting inverse: build the "tt" vector by
 * walking the L string through the F-prefix table, then follow the chain
 * from origPtr. `fromRow` records which BWT row each output byte came from
 * (the walk the BWT tab animates).
 */

/** Forward BWT by sorting all rotations — the conceptual definition. O(n²log n), tests only. */
export function bwtForward(input: number[]): { last: number[]; origPtr: number } {
  const n = input.length
  const rotations: { text: number[]; start: number }[] = []
  for (let start = 0; start < n; start++) {
    rotations.push({
      text: [...input.slice(start), ...input.slice(0, start)],
      start,
    })
  }
  rotations.sort((a, b) => {
    for (let i = 0; i < n; i++) {
      if (a.text[i]! !== b.text[i]!) return a.text[i]! - b.text[i]!
    }
    return 0
  })
  const last = rotations.map((r) => r.text[n - 1]!)
  const origPtr = rotations.findIndex((r) => r.start === 0)
  return { last, origPtr }
}

/**
 * bzip2's inverse: `last` is the BWT string (indexed by sorted row),
 * `origPtr` the row of the original rotation. Returns the recovered block
 * plus, per output position, the BWT row the byte was read from.
 */
export function bwtInverse(
  last: number[] | Uint8Array,
  origPtr: number,
): { output: Uint8Array; fromRow: Uint32Array } {
  const n = last.length
  if (n === 0) return { output: new Uint8Array(0), fromRow: new Uint32Array(0) }
  if (origPtr < 0 || origPtr >= n) throw new Error(`origPtr ${origPtr} out of range`)

  // Byte counts and their prefix sums (the F-column starting positions).
  const counts = new Uint32Array(256)
  for (let i = 0; i < n; i++) counts[last[i] as number]!++
  const cftab = new Uint32Array(256)
  let sum = 0
  for (let b = 0; b < 256; b++) {
    cftab[b] = sum
    sum += counts[b]!
  }

  // tt[j] low byte = last[j]; the second pass ORs the source row index
  // into the high bits at the F position it maps to.
  const tt = new Uint32Array(n)
  for (let i = 0; i < n; i++) tt[i] = last[i] as number
  const cursor = Uint32Array.from(cftab)
  for (let i = 0; i < n; i++) {
    const b = last[i] as number
    tt[cursor[b]!]! |= i << 8
    cursor[b]!++
  }

  // Walk the chain from origPtr.
  const output = new Uint8Array(n)
  const fromRow = new Uint32Array(n)
  let tPos = tt[origPtr]! >> 8
  for (let k = 0; k < n; k++) {
    fromRow[k] = tPos
    const v = tt[tPos]!
    output[k] = v & 0xff
    tPos = v >> 8
  }
  return { output, fromRow }
}

/** The sorted rotation matrix (the classic BWT diagram) — small blocks only. */
export function sortedRotations(input: number[]): number[][] {
  const n = input.length
  const rotations: number[][] = []
  for (let start = 0; start < n; start++) {
    rotations.push([...input.slice(start), ...input.slice(0, start)])
  }
  rotations.sort((a, b) => {
    for (let i = 0; i < n; i++) {
      if (a[i]! !== b[i]!) return a[i]! - b[i]!
    }
    return 0
  })
  return rotations
}
