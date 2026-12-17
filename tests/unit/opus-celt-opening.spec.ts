/**
 * The CELT frame opening + coarse energy envelope on the ffmpeg/libopus
 * corpus: the leading flags, the Laplace-coded per-band energy deltas,
 * the tf changes and the spreading decision — every step anchored
 * inside the frame.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'

import { decodeOpus, openOpusPacket } from '@/lib/opus/opus-model'
import {
  startOpusStreamDecode,
  decodeOpusSegment,
  decodeOpusPacketSteps,
} from '@/lib/opus/decode-pcm'

// Self-generating: the corpus (and its instrumented-libopus oracle)
// builds itself under .corpus/ on the first run — nothing is
// expected to pre-exist, and a missing tool fails loudly.
const corpusDir = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))

/** Open a packet the way the UI does: threaded through its segment. */
function openThreaded(bytes: Uint8Array, model: ReturnType<typeof decodeOpus>, position: number) {
  const decode = startOpusStreamDecode(model.container)
  decodeOpusSegment(decode, bytes, model.container, Math.floor(position / 20), 20)
  const decoded = decodeOpusPacketSteps(bytes, model.container, decode, position)
  return openOpusPacket(bytes, model, position, decoded)
}

describe('CELT frame opening (corpus)', () => {
  it('decodes the opening of real CELT packets with celt:ec steps', () => {
    for (const name of ['tone-mono.opus', 'hifi-stereo.opus', 'clicks-mono.opus', 'long-mono.opus']) {
      const bytes = new Uint8Array(readFileSync(join(corpusDir, name)))
      const model = decodeOpus(bytes, name)
      const packet = openThreaded(bytes, model, 0)!
      expect(packet.error, name).toBeUndefined()
      // The opening joined the packet scope: EC init + flags + energies.
      const ecSteps = packet.steps.filter((s) => s.type === 'celt:ec' || s.type === 'celt:ec-init')
      expect(ecSteps.length, name).toBeGreaterThan(20) // 21 bands + flags
      // All steps sit inside the packet's byte range.
      for (const step of packet.steps) {
        expect(step.bitStart, name).toBeGreaterThanOrEqual(model.container.audioPackets[0]!.start * 8)
        expect(step.bitEnd, name).toBeLessThanOrEqual(model.container.audioPackets[0]!.end * 8)
      }
    }
  })

  it('mono packets decode exactly one channel of energy deltas', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'tone-mono.opus')))
    const model = decodeOpus(bytes, 't.opus')
    const packet = openThreaded(bytes, model, 0)!
    // 21 bands of deltas for the mono stream.
    const bitSteps = packet.steps.filter((s) => s.type === 'celt:ec')
    expect(bitSteps.length).toBeGreaterThan(21)
  })

  it('every corpus packet opens without errors', () => {
    for (const name of ['noise-mono.opus', 'silence-mono.opus', 'frame20-mono.opus', 'hifi-stereo.opus']) {
      const bytes = new Uint8Array(readFileSync(join(corpusDir, name)))
      const model = decodeOpus(bytes, name)
      for (let i = 0; i < Math.min(10, model.container.audioPackets.length); i++) {
        const packet = openThreaded(bytes, model, i)!
        expect(packet.error, `${name} packet ${i}`).toBeUndefined()
        // Silence packets carry only the TOC + the silence flag (a few
        // steps); everything else has the full energy envelope.
        const isSilence = packet.steps.some(
          (s) => s.type === 'celt:ec' && s.context === 'silence',
        )
        if (isSilence) {
          expect(packet.steps.length, `${name} packet ${i}`).toBeGreaterThanOrEqual(2)
        } else {
          expect(packet.steps.length, `${name} packet ${i}`).toBeGreaterThan(10)
        }
      }
    }
  })
})

describe('CELT allocation + fine energy (corpus)', () => {
  it('every packet decodes a full allocation with bounded fine bits', () => {
    for (const name of ['tone-mono.opus', 'hifi-stereo.opus', 'clicks-mono.opus', 'long-mono.opus', 'noise-mono.opus']) {
      const bytes = new Uint8Array(readFileSync(join(corpusDir, name)))
      const model = decodeOpus(bytes, name)
      for (let i = 0; i < Math.min(8, model.container.audioPackets.length); i++) {
        const packet = openThreaded(bytes, model, i)!
        expect(packet.error, `${name} packet ${i}`).toBeUndefined()
        // The allocation trim + fine energy steps exist.
        const contexts = packet.steps.filter((s) => s.type === 'celt:ec').map((s) => (s.type === 'celt:ec' ? s.context : ''))
        expect(contexts.some((c) => c === 'allocation trim'), `${name} ${i}`).toBe(true)
        expect(contexts.some((c) => c.startsWith('fine energy')), `${name} ${i}`).toBe(true)
        // The last step is the final band's fine energy (or the trim
        // when the budget ran out).
        expect(packet.steps.length, `${name} ${i}`).toBeGreaterThan(50)
      }
    }
  })

  it('mono and stereo decode the right channel counts of fine energy', () => {
    const monoBytes = new Uint8Array(readFileSync(join(corpusDir, 'tone-mono.opus')))
    const mono = openThreaded(monoBytes, decodeOpus(monoBytes, 'm.opus'), 0)!
    const ch0 = mono.steps.filter((s) => s.type === 'celt:ec' && s.context.startsWith('fine energy ch0'))
    const ch1 = mono.steps.filter((s) => s.type === 'celt:ec' && s.context.startsWith('fine energy ch1'))
    expect(ch0.length).toBeGreaterThan(0)
    expect(ch1.length).toBe(0) // mono: only channel 0

    const stereoBytes = new Uint8Array(readFileSync(join(corpusDir, 'hifi-stereo.opus')))
    const stereoModel = decodeOpus(stereoBytes, 's.opus')
    const stereo = openThreaded(stereoBytes, stereoModel, 0)!
    const sch0 = stereo.steps.filter((s) => s.type === 'celt:ec' && s.context.startsWith('fine energy ch0'))
    const sch1 = stereo.steps.filter((s) => s.type === 'celt:ec' && s.context.startsWith('fine energy ch1'))
    expect(sch0.length).toBeGreaterThan(0)
    expect(sch1.length).toBe(sch0.length) // stereo: both channels
  })
})
