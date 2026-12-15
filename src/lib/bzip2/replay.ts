/**
 * Replay the per-block MTF + selector state at an arbitrary timeline
 * cursor — the MTF tab and the selector schedule both derive their
 * "right now" view from this.
 *
 * The move-to-front list starts as the block's used-byte alphabet (in
 * symbol-map order); every bz:mtf step moves one byte to the front, runs
 * (RUNA/RUNB) repeat the front without changing the list. Symbol reads
 * (including every run digit and the EOB) drive the 50-symbol group
 * rotation of the Huffman tables.
 */
import { runDigits } from './mtf'
import type { BzBlockModel } from './bzip2-model'
import type { BzRunStep, DecodeStep } from '../steps'

export interface BzReplayState {
  /** The move-to-front list, front first. */
  list: number[]
  /** Huffman symbol reads consumed so far (run digits + values + EOB). */
  symbolReads: number
  /** MTF values decoded so far (mtf positions + runs). */
  values: number
  /** BWT-string bytes emitted so far. */
  bwtLength: number
  /** MTF position of each decoded value so far (runs = 0). */
  positions: number[]
  /** The most recent completed run step at/behind the cursor. */
  lastRun: BzRunStep | null
  /** Index of the active Huffman table (selectors[floor(reads/50)]). */
  tableIndex: number
  /** Position within the current 50-symbol group. */
  groupPosition: number
}

export function replayBzBlock(block: BzBlockModel, steps: DecodeStep[], cursor: number): BzReplayState {
  const list = [...block.usedBytes]
  const positions: number[] = []
  let symbolReads = 0
  let bwtLength = 0
  let lastRun: BzRunStep | null = null

  const end = Math.min(cursor, block.stepEnd - 1)
  for (let i = block.stepStart; i <= end; i++) {
    const step = steps[i]
    if (!step) break
    switch (step.type) {
      case 'bz:mtf': {
        symbolReads++
        positions.push(step.position)
        bwtLength++
        const value = list[step.position]!
        list.splice(step.position, 1)
        list.unshift(value)
        break
      }
      case 'bz:run': {
        symbolReads += runDigits(step.runCount).length
        positions.push(0)
        bwtLength += step.runCount
        lastRun = step
        break
      }
      case 'bz:eob':
        symbolReads++
        break
    }
  }

  const group = Math.floor(symbolReads / 50)
  return {
    list,
    symbolReads,
    values: positions.length,
    bwtLength,
    positions,
    lastRun,
    tableIndex: block.selectors[Math.min(group, block.selectors.length - 1)] ?? 0,
    groupPosition: symbolReads % 50,
  }
}
