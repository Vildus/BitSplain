/**
 * AAC's overlap-add decomposition: the saved tail's exact share of the
 * frame output, the current frame's own share, and the mixed result.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  decodeAac,
  decodeAacFrameOverlaps,
  openAacSegment,
} from '@/lib/aac/aac-model'
import { floatToPcm16 } from '@/lib/aac/frame'
import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))
const sample = () => new Uint8Array(readFileSync(join(dir, 'tone-mono.aac')))

describe('AAC overlap decomposition', () => {
  it('a fresh first frame has no previous-tail contribution', () => {
    const bytes = sample()
    const model = decodeAac(bytes, 'tone-mono.aac')
    expect(model.error).toBeUndefined()
    const traces = decodeAacFrameOverlaps(bytes, model, 0, 8)
    expect(traces.length).toBeGreaterThan(0)
    const trace = traces[0]!
    expect(trace.frameIndex).toBe(0)
    expect(trace.previous.length).toBe(model.config.frameLength)
    expect(trace.current.length).toBe(model.config.frameLength)
    expect(trace.mixed.length).toBe(model.config.frameLength)
    expect([...trace.previous].every((v) => v === 0)).toBe(true)
    for (let i = 0; i < trace.mixed.length; i++) {
      expect(trace.previous[i]! + trace.current[i]!).toBeCloseTo(trace.mixed[i]!, 12)
    }
  })

  it('a later frame mixes the saved tail with the current frame exactly', () => {
    const bytes = sample()
    const model = decodeAac(bytes, 'tone-mono.aac')
    const segment = openAacSegment(bytes, model, 0, 8)!
    expect(segment).not.toBeNull()
    const traces = decodeAacFrameOverlaps(bytes, model, 1, 8)
    const trace = traces[0]!
    expect(trace.frameIndex).toBe(1)
    expect([...trace.previous].some((v) => v !== 0)).toBe(true)
    expect([...trace.current].some((v) => v !== 0)).toBe(true)
    for (let i = 0; i < trace.mixed.length; i++) {
      expect(trace.previous[i]! + trace.current[i]!).toBeCloseTo(trace.mixed[i]!, 12)
    }
    // The mixed lane is exactly what the frame's synthesis produced.
    const frame = segment.frames[1]!
    const pcmBytes = segment.pcm.slice(frame.outputStart, frame.outputEnd)
    const framePcm = new Int16Array(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength / 2)
    const fromTrace = floatToPcm16([trace.mixed], 1)
    expect([...fromTrace]).toEqual([...framePcm])
    // The region metadata is structurally sane.
    expect(trace.leftContextEnd).toBeGreaterThan(0)
    expect(trace.overlapEnd).toBeGreaterThan(trace.overlapStart)
  })
})