/**
 * MP3's IMDCT overlap decomposition in the subband domain. The QMF
 * polyphase filterbank is a separate stage with its own history, so the
 * lanes deliberately do not claim to be a PCM-domain A+B split.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeMp3, decodeMp3FrameOverlaps, openMp3Segment } from '@/lib/mp3/mp3-model'

const sample = () =>
  new Uint8Array(readFileSync(join(process.cwd(), 'public', 'samples', 'sample-tone.mp3')))

describe('MP3 IMDCT overlap decomposition', () => {
  it('a fresh first frame has no previous-tail contribution', () => {
    const bytes = sample()
    const model = decodeMp3(bytes, 'sample-tone.mp3')
    const traces = decodeMp3FrameOverlaps(bytes, model, 0, 8)
    expect(traces.length).toBeGreaterThan(0)
    const trace = traces[0]!
    expect(trace.frameIndex).toBe(0)
    expect(trace.subbandCount).toBe(32)
    expect(trace.subbandSize).toBe(18)
    expect(trace.previous.length).toBe(576)
    expect([...trace.previous].every((v) => v === 0)).toBe(true)
    for (let i = 0; i < trace.mixed.length; i++) {
      expect(trace.previous[i]! + trace.current[i]!).toBeCloseTo(trace.mixed[i]!, 10)
    }
  })

  it('a later frame mixes the saved IMDCT tail with the current granule exactly', () => {
    const bytes = sample()
    const model = decodeMp3(bytes, 'sample-tone.mp3')
    const segment = openMp3Segment(bytes, model, 0, 8)
    expect(segment).not.toBeNull()
    const frame = segment!.frames[2]!
    const traces = decodeMp3FrameOverlaps(bytes, model, frame.index, 8)
    expect(traces.length).toBe(frame.granuleCount * segment!.channels)
    for (const trace of traces) {
      expect(trace.frameIndex).toBe(frame.index)
      expect([...trace.previous].some((v) => v !== 0)).toBe(true)
      expect([...trace.current].some((v) => v !== 0)).toBe(true)
      for (let i = 0; i < trace.mixed.length; i++) {
        expect(trace.previous[i]! + trace.current[i]!).toBeCloseTo(trace.mixed[i]!, 10)
      }
    }

    // The PCM view is exact: A + B is the integer PCM, and the mixed
    // lane is the same samples the Audio tab paints (granule 0 here).
    const first = traces.find((t) => t.granule === 0 && t.channel === 0)!
    expect(first.pcm.previous.length).toBe(576)
    for (let i = 0; i < 576; i++) {
      expect(first.pcm.previous[i]! + first.pcm.current[i]!).toBe(first.pcm.mixed[i]!)
    }
    const frameStart = frame.outputStart
    const pcmBytes = segment!.pcm.slice(frameStart, frameStart + 576 * 2)
    const granulePcm = new Int16Array(pcmBytes.buffer, pcmBytes.byteOffset, 576)
    expect([...first.pcm.mixed]).toEqual([...granulePcm])
  })
})
