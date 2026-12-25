/**
 * The EC tab's value table is driven by the decoder's own value
 * boundaries: every semantic value carries the exact bool-record
 * range that produced it. These tests pin the invariant over the
 * keyframe and every inter fixture — the rows must cover the whole
 * bool walk, in decode order, with shared ranges only where one coded
 * SPLITMV partition fills several 4×4 rows.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp8VideoFrame } from '@/lib/webp/vp8/video-frame'
import { decodeVp8Keyframe } from '@/lib/webp/vp8/mb-modes'
import type { Vp8MbStep } from '@/lib/steps'

const mkvDir = ensureCorpus('mkv-corpus', () => runScript('make-mkv-corpus.py'))
const webpDir = ensureCorpus('webp-lossy-corpus', () => runScript('make-webp-lossy-corpus.py'))

/** The rows are ordered, stay inside the step's bools, and their
 *  union covers every decision. A SPLITMV partition is one coded
 *  value shared by several sub-block rows, so ranges may repeat but
 *  never go backwards. */
function audit(step: Vp8MbStep): void {
  const rows = step.values!
  expect(rows.length).toBeGreaterThan(0)
  const covered = new Set<number>()
  let prevStart = 0
  let prevEnd = 0
  for (const r of rows) {
    expect(r.field.length).toBeGreaterThan(0)
    expect(r.value.length).toBeGreaterThan(0)
    expect(r.meaning.length).toBeGreaterThan(0)
    expect(r.boolStart).toBeGreaterThanOrEqual(0)
    expect(r.boolEnd).toBeLessThanOrEqual(step.bools.length)
    expect(r.boolEnd).toBeGreaterThanOrEqual(r.boolStart)
    expect(r.boolStart).toBeGreaterThanOrEqual(prevStart)
    expect(r.boolEnd).toBeGreaterThanOrEqual(prevEnd)
    for (let i = r.boolStart; i < r.boolEnd; i++) covered.add(i)
    prevStart = r.boolStart
    prevEnd = r.boolEnd
  }
  expect(covered.size).toBe(step.bools.length)
  for (let i = 0; i < step.bools.length; i++) expect(covered.has(i)).toBe(true)
}

/** Find the VP8 chunk payload in a RIFF file. */
function vp8Payload(bytes: Uint8Array): { start: number; end: number } {
  let at = 12
  while (at + 8 <= bytes.length) {
    const cc = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
    const size =
      bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)
    if (cc === 'VP8 ') return { start: at + 8, end: at + 8 + size }
    at += 8 + size + (size % 2)
  }
  throw new Error('no VP8 chunk')
}

describe('VP8 semantic value rows', () => {
  it('covers every keyframe macroblock value, including sixteen B_PRED sub-blocks', () => {
    const bytes = new Uint8Array(readFileSync(join(webpDir, 'photo-q50.webp')))
    const { start, end } = vp8Payload(bytes)
    const steps = [...decodeVp8Keyframe(bytes, start, end)]
    const mbs = steps.filter((s): s is Vp8MbStep => s.type === 'vp8:mb')
    expect(mbs.length).toBeGreaterThan(0)
    for (const s of mbs) audit(s)

    const bpred = mbs.find((s) => s.ymode === 4)
    expect(bpred, 'the fixture has a B_PRED macroblock').toBeDefined()
    const subRows = bpred!.values!.filter((r) => r.field.startsWith('4×4 #'))
    expect(subRows).toHaveLength(16)
    expect(subRows.every((r) => r.boolEnd > r.boolStart)).toBe(true)
  })

  it('covers every inter-mode shape across all VP8 video fixtures', () => {
    const seenModes = new Set<number>()
    for (const name of [
      'webm-vp8-opus.webm',
      'webm-vp8-parts.webm',
      'webm-vp8-altref.webm',
      'webm-vp8-bilinear.webm',
      'webm-vp8-fullpel.webm',
    ]) {
      const bytes = new Uint8Array(readFileSync(join(mkvDir, name)))
      const model = decodeMkv(bytes, name)
      const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
      let state
      for (let i = 0; i < track.samples.length; i++) {
        const s = track.samples[i]!
        const decoded = decodeVp8VideoFrame(bytes, s.byteStart, s.byteStart + s.size, state, i)
        state = decoded.state
        const mbs = decoded.steps.filter((s): s is Vp8MbStep => s.type === 'vp8:mb')
        for (const mb of mbs) {
          audit(mb)
          if (mb.interMode !== undefined) seenModes.add(mb.interMode)
        }
        // SPLITMV: one row per 4×4 sub-block, sharing its partition's
        // bool range with the other blocks of that partition.
        const split = mbs.find((m) => m.interMode === 9)
        if (split) {
          const mvRows = split.values!.filter((r) => r.field.endsWith(' MV'))
          expect(mvRows).toHaveLength(16)
          expect(mvRows.some((r) => r.boolEnd > r.boolStart)).toBe(true)
          expect(split.values!.some((r) => r.field === 'split shape')).toBe(true)
        }
      }
    }
    expect([...seenModes].sort()).toEqual([5, 6, 7, 8, 9])
  })
})