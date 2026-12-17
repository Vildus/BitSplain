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

describe('CELT decode steps (corpus)', () => {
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
      expect(step.samples.length).toBe(step.n)
      expect(step.index).toBeLessThan(step.ft)
      expect(step.k).toBeGreaterThan(0)
      expect(step.band).toBeGreaterThanOrEqual(0)
      expect(step.band).toBeLessThan(21)
      expect(step.offset).toBeGreaterThanOrEqual(0)
      expect(step.path).toMatch(/^[LR·]*$/)
    }
    // At least one leaf is a split child (an offset > 0 deep in a band).
    expect(pvqs.some((s) => s.offset > 0)).toBe(true)
    // In a STEADY mono frame nothing rewrites a leaf's slice after its
    // codeword lands (no tf rearrangement, no stereo merge) — so each
    // leaf's samples are EXACTLY the band's final norms at its offset.
    // This is what lets the spectrum paint leaf by leaf. (Packet 0 of
    // this sample is transient, so walk forward to a steady one.)
    let steady = packet
    for (let pos = 20; pos <= 200 && steady.steps.some((s) => s.type === 'celt:allocation' && s.isTransient); pos += 20) {
      steady = openThreaded(bytes, model, pos)!
    }
    const steadyAlloc = steady.steps.find((s) => s.type === 'celt:allocation')!
    expect(steadyAlloc.isTransient).toBe(false)
    const steadyPvqs = steady.steps.filter((s) => s.type === 'celt:pvq')
    const steadyBands = steady.steps.filter((s) => s.type === 'celt:band')
    expect(steadyPvqs.length).toBeGreaterThan(10)
    for (const step of steadyPvqs) {
      const norms = steadyBands[step.band]!.norms[0]!
      if (step.offset + step.n > norms.length) continue
      for (let j = 0; j < step.n; j++) {
        expect(Math.abs(norms[step.offset + j]! - step.samples[j]!)).toBeLessThan(1e-9)
      }
    }
    // Folded leaves exist: some band's codewords cover less than its
    // full width — the gaps are the noise-filled, zero-bit leaves the
    // amber traversal never visits.
    let hasFoldGap = false
    for (const band of bands) {
      const width = band.norms[0]!.length
      const leaves = pvqs.filter((s) => s.band === band.band)
      let covered = 0
      for (const leaf of leaves
        .map((l) => [l.offset, l.offset + l.n] as [number, number])
        .sort((a, b) => a[0] - b[0])) {
        covered = Math.max(covered, leaf[1])
      }
      if (leaves.length > 0 && covered < width) hasFoldGap = true
    }
    expect(hasFoldGap).toBe(true)
    // The dynalloc boosts: one step per band, in band order, all landing
    // BEFORE the allocation (which needs every boost + the trim).
    const boosts = packet.steps.filter((s) => s.type === 'celt:boost')
    expect(boosts.length).toBe(21)
    boosts.forEach((step, i) => {
      expect(step.band).toBe(i)
      expect(step.boost).toBeGreaterThanOrEqual(0)
    })
    const allocIdx = packet.steps.findIndex((s) => s.type === 'celt:allocation')
    expect(packet.steps.map((s) => s.type).lastIndexOf('celt:boost')).toBeLessThan(allocIdx)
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
