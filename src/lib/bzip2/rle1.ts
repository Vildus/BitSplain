/**
 * bzip2's initial run-length encoding (RLE1) — applied to the raw input
 * *before* the BWT, and inverted after the inverse BWT.
 *
 * The encoder replaces every run of 4..259 identical bytes with exactly 4
 * copies followed by one count byte saying how many *extra* copies follow
 * (0-251 from the encoder; the decoder accepts 0-255). This caps the worst
 * case expansion of the BWT stage and, crucially, guarantees no run in the
 * BWT input is ever longer than 4 — which keeps the MTF output biased
 * toward small positions.
 */

export interface Rle1Run {
  /** Where the run header (4 bytes + count) starts in the RLE1 stream. */
  rleStart: number
  byte: number
  extra: number
}

/** Locate every run header in an RLE1-encoded stream. */
export function findRle1Runs(data: Uint8Array): Rle1Run[] {
  const runs: Rle1Run[] = []
  let i = 0
  while (i + 4 < data.length) {
    const b = data[i]!
    if (data[i + 1] === b && data[i + 2] === b && data[i + 3] === b) {
      runs.push({ rleStart: i, byte: b, extra: data[i + 4]! })
      i += 5
    } else {
      i++
    }
  }
  return runs
}

/**
 * Invert RLE1: runs expand to 4 + extra copies, everything else passes
 * through. Two passes so the output is a single right-sized allocation.
 */
export function rle1Decode(data: Uint8Array): { output: Uint8Array; runs: Rle1Run[] } {
  const runs = findRle1Runs(data)
  let total = 0
  let prev = 0
  for (const run of runs) {
    total += run.rleStart - prev
    total += 4 + run.extra
    prev = run.rleStart + 5
  }
  total += data.length - prev

  const output = new Uint8Array(total)
  let w = 0
  prev = 0
  for (const run of runs) {
    const litLen = run.rleStart - prev
    output.set(data.subarray(prev, run.rleStart), w)
    w += litLen
    output.fill(run.byte, w, w + 4 + run.extra)
    w += 4 + run.extra
    prev = run.rleStart + 5
  }
  output.set(data.subarray(prev), w)
  return { output, runs }
}

/** The encoder's RLE1 (for round-trip tests): 4 copies + count byte. */
export function rle1Encode(input: Uint8Array): Uint8Array {
  const out: number[] = []
  let i = 0
  while (i < input.length) {
    const b = input[i]!
    let run = 1
    while (run < 259 && i + run < input.length && input[i + run] === b) run++
    if (run >= 4) {
      out.push(b, b, b, b, run - 4)
      i += run
    } else {
      out.push(b)
      i++
    }
  }
  return Uint8Array.from(out)
}
