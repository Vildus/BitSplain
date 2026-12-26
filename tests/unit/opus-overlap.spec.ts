/**
 * The CELT overlap decomposition: the previous frame's tail, the
 * current frame's folded head, and the TDAC's mixed output. The
 * inspector's three lanes must be the real thing, not a redrawing of
 * the final waveform.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeOpus, openOpusPacket } from '@/lib/opus/opus-model'
import {
  decodeOpusPacketSteps,
  decodeOpusSegment,
  startOpusStreamDecode,
} from '@/lib/opus/decode-pcm'
import { window120 } from '@/lib/opus/celt/tables'

const corpusDir = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))

function openThreaded(bytes: Uint8Array, model: ReturnType<typeof decodeOpus>, position: number) {
  const decode = startOpusStreamDecode(model.container)
  decodeOpusSegment(decode, bytes, model.container, Math.floor(position / 20), 20)
  const decoded = decodeOpusPacketSteps(bytes, model.container, decode, position)
  return openOpusPacket(bytes, model, position, decoded)
}

describe('CELT overlap decomposition', () => {
  it('a fresh first packet has no previous-tail contribution', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'tone-mono.opus')))
    const model = decodeOpus(bytes, 'tone.opus')
    const packet = openThreaded(bytes, model, 0)!
    expect(packet.error).toBeUndefined()
    expect(packet.overlaps).toBeDefined()
    expect(packet.overlaps!.length).toBeGreaterThan(0)
    const overlap = packet.overlaps![0]!
    expect(overlap.channel).toBe(0)
    expect(overlap.block).toBe(0)
    expect(overlap.previous.length).toBe(60)
    expect(overlap.current.length).toBe(60)
    expect(overlap.mixed.length).toBe(120)
    // Fresh decoder state: the previous tail is silence.
    expect([...overlap.previous].every((v) => v === 0)).toBe(true)
    expect([...overlap.current].some((v) => v !== 0)).toBe(true)
  })

  it('a later packet mixes the previous tail with the current head', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'tone-mono.opus')))
    const model = decodeOpus(bytes, 'tone.opus')
    const packet = openThreaded(bytes, model, 1)!
    expect(packet.error).toBeUndefined()
    const overlap = packet.overlaps![0]!
    // Packet 1 has real history: both inputs carry energy.
    expect([...overlap.previous].some((v) => v !== 0)).toBe(true)
    expect([...overlap.current].some((v) => v !== 0)).toBe(true)

    // The inspector's A/B lanes are the windowed contributions, and
    // they add back to the mixed region exactly.
    for (let i = 0; i < 120; i++) {
      expect(overlap.previousContribution[i]! + overlap.currentContribution[i]!)
        .toBeCloseTo(overlap.mixed[i]!, 12)
    }

    // The TDAC identity, exactly as cltMdctBackward computes it.
    for (let i = 0; i < 60; i++) {
      const a = overlap.previous[i]!
      const b = overlap.current[i]!
      expect(overlap.mixed[i]).toBeCloseTo(a * window120[119 - i]! - b * window120[i]!, 12)
      expect(overlap.mixed[60 + i]).toBeCloseTo(
        overlap.previous[59 - i]! * window120[59 - i]! +
          overlap.current[59 - i]! * window120[60 + i]!,
        12,
      )
    }

    // The mixed lane is exactly what the frame's IMDCT step shows.
    const imdct = packet.steps.find(
      (s) => s.type === 'celt:synthesis' && s.stage === 'imdct' && s.channel === 0,
    )
    expect(imdct).toBeDefined()
    if (imdct?.type !== 'celt:synthesis') throw new Error('expected an imdct step')
    expect([...overlap.mixed]).toEqual(imdct.values.slice(0, 120))
  })
})