/**
 * The full threaded CELT decode surfaced as steps: opening a packet via
 * the segment machinery yields not just the opening (flags, energies,
 * allocation) but the per-band shape steps, every PVQ codeword, and the
 * synthesis stages — with the TRUE inter-frame state (replayed from the
 * packet's segment snapshot, not a fresh-state approximation).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeOpus, openOpusPacket } from '@/lib/opus/opus-model'
import {
  startOpusStreamDecode,
  decodeOpusSegment,
  decodeOpusPacketSteps,
} from '@/lib/opus/decode-pcm'

const corpusDir = '/tmp/opencode/opus-corpus'

function corpusAvailable(): boolean {
  try {
    return readFileSync(join(corpusDir, 'tone-mono.opus')).length > 0
  } catch {
    return false
  }
}

/** Open a packet the way the UI does: threaded through its segment. */
function openThreaded(bytes: Uint8Array, model: ReturnType<typeof decodeOpus>, position: number) {
  const decode = startOpusStreamDecode(model.container)
  decodeOpusSegment(decode, bytes, model.container, Math.floor(position / 20), 20)
  const decoded = decodeOpusPacketSteps(bytes, model.container, decode, position)
  return openOpusPacket(bytes, model, position, decoded)
}

describe.skipIf(!corpusAvailable())('CELT decode steps (corpus)', () => {
  it('a packet carries bands, PVQ codewords and synthesis stages', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'tone-mono.opus')))
    const model = decodeOpus(bytes, 't.opus')
    const packet = openThreaded(bytes, model, 0)!
    expect(packet.error).toBeUndefined()

    const bands = packet.steps.filter((s) => s.type === 'celt:band')
    const pvqs = packet.steps.filter((s) => s.type === 'celt:pvq')
    const syn = packet.steps.filter((s) => s.type === 'celt:synthesis')

    // One band step per band, in order, each carrying its norms.
    expect(bands.length).toBe(21)
    for (let i = 0; i < bands.length; i++) {
      const step = bands[i]!
      expect(step.band, `band ${i}`).toBe(i)
      expect(step.norms.length, `band ${i}`).toBe(1) // mono
      expect(step.norms[0]!.length, `band ${i}`).toBeGreaterThan(0)
    }
    // Every PVQ codeword: n, k, index within ft, the pulse vector — and
    // its placement (band, channel, offset within the band, split path).
    expect(pvqs.length).toBeGreaterThan(10)
    for (const step of pvqs) {
      expect(step.iy.length).toBe(step.n)
      expect(step.index).toBeLessThan(step.ft)
      expect(step.k).toBeGreaterThan(0)
      expect(step.band).toBeGreaterThanOrEqual(0)
      expect(step.band).toBeLessThan(21)
      expect(step.offset).toBeGreaterThanOrEqual(0)
      expect(step.path).toMatch(/^[LR·]*$/)
    }
    // At least one leaf is a split child (an offset > 0 deep in a band).
    expect(pvqs.some((s) => s.offset > 0)).toBe(true)
    // Denormalise → IMDCT → PCM, per channel.
    expect(syn.map((s) => s.stage)).toEqual(['denormalise', 'imdct', 'pcm'])
    expect(syn[0]!.values.length).toBe(960)
    // The PCM result is on the model too.
    expect(packet.frames.length).toBe(1)
    expect(packet.frames[0]!.pcm.length).toBe(960)
  })

  it('the threaded state makes later packets decode with real history', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'tone-mono.opus')))
    const model = decodeOpus(bytes, 't.opus')
    // Packet 10: its opening's energies continue packet 9's — not a
    // fresh-state approximation (the fresh state would decode different
    // Laplace deltas for the same bytes).
    const packet = openThreaded(bytes, model, 10)!
    expect(packet.error).toBeUndefined()
    const bands = packet.steps.filter((s) => s.type === 'celt:band')
    expect(bands.length).toBe(21)
    // The frame decoded with overlap history: non-trivial PCM.
    const pcm = packet.frames[0]!.pcm
    let nonzero = 0
    for (const v of pcm) if (v !== 0) nonzero++
    expect(nonzero).toBeGreaterThan(pcm.length / 2)
  })

  it('stereo packets carry both channels in the band and synthesis steps', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'tones-stereo.opus')))
    const model = decodeOpus(bytes, 's.opus')
    const packet = openThreaded(bytes, model, 0)!
    expect(packet.error).toBeUndefined()
    const bands = packet.steps.filter((s) => s.type === 'celt:band')
    expect(bands.length).toBe(21)
    for (const step of bands) expect(step.norms.length).toBe(2)
    const syn = packet.steps.filter((s) => s.type === 'celt:synthesis')
    expect(syn.length).toBe(6) // 3 stages × 2 channels
    expect(packet.frames[0]!.pcm.length).toBe(1920) // 960 × stereo
  })
})
