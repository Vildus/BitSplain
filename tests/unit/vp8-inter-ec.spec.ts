/**
 * The EC tab's on-demand token replay must also work on INTER frames:
 * a SPLITMV macroblock has the 4×4 token shape (no Y2), and treating
 * it as a 16×16 MB would re-parse a phantom Y2 block and walk bools
 * that never happened.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp8VideoFrame } from '@/lib/webp/vp8/video-frame'
import { deriveVp8TokenBools } from '@/lib/webp/vp8/ec-replay'
import type { Vp8TokenStep } from '@/lib/steps'

const dir = ensureCorpus('mkv-corpus', () => {
  runScript('make-mkv-corpus.py')
})

describe('VP8 inter EC replay', () => {
  it('replays a SPLITMV macroblock with the 4×4 token shape (no phantom Y2)', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'webm-vp8-opus.webm')))
    const model = decodeMkv(bytes, 'webm-vp8-opus.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
    let state
    let target: ReturnType<typeof decodeVp8VideoFrame> | null = null
    for (let i = 0; i <= 1; i++) {
      const s = track.samples[i]!
      const decoded = decodeVp8VideoFrame(bytes, s.byteStart, s.byteStart + s.size, state, i)
      state = decoded.state
      if (i === 1) target = decoded
    }
    const { steps, sample } = target!
    const mb = sample.mbs.find((m) => m.interMode === 9 && !m.skip)
    expect(mb, 'a non-skipped SPLITMV macroblock').toBeDefined()

    const real = steps.filter(
      (s): s is Vp8TokenStep =>
        s.type === 'vp8:token' && s.mbRow === mb!.mbRow && s.mbCol === mb!.mbCol,
    )
    expect(real.length).toBeGreaterThan(0)
    const snapshot = sample.rowSnapshots[mb!.mbRow]!
    const derived = deriveVp8TokenBools(
      bytes,
      sample.header,
      sample.mbs,
      sample.mbW,
      snapshot,
      mb!.mbCol,
    )
    expect(derived).not.toBeNull()
    expect(derived!.events.length).toBe(real.length)
    for (let k = 0; k < real.length; k++) {
      const step = real[k]!
      const ev = derived!.events[k]!
      expect({
        kind: ev.kind,
        position: ev.position,
        value: ev.value,
        plane: ev.plane,
        block: ev.block,
      }).toEqual({
        kind: step.kind,
        position: step.position,
        value: step.value,
        plane: step.plane,
        block: step.block,
      })
      expect(derived!.perEvent[k]!.length).toBeGreaterThan(0)
    }
  })
})