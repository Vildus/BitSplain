import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeVorbis } from '@/lib/vorbis/vorbis-model'
import { decodeVorbisSegment, type VorbisPcmPacket } from '@/lib/vorbis/decode-pcm'
import { vorbisSpectrumAt } from '@/lib/vorbis/spectrum'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'

const model = decodeVorbis(getSampleBytes('vorbis-tone')!, 'sample-tone.ogg')
const segment = decodeVorbisSegment(model, 0, 20)!

function stepIndex(packet: VorbisPcmPacket, predicate: (step: VorbisPcmPacket['steps'][number]) => boolean): number {
  return packet.steps.findIndex(predicate)
}

function firstPacketWithResidue(): VorbisPcmPacket {
  const packet = segment.packets.find((p) =>
    p.steps.some((s) => s.type === 'vorbis:residue' && s.stage === 'vector'),
  )
  if (!packet) throw new Error('the fixture has no residue vectors')
  return packet
}

describe('Vorbis step-derived spectrum', () => {
  it('shows nothing before the packet header and only posts while floors are read', () => {
    const packet = firstPacketWithResidue()
    const packetStep = stepIndex(packet, (s) => s.type === 'vorbis:packet')
    expect(packetStep).toBeGreaterThanOrEqual(0)
    const atPacket = vorbisSpectrumAt(model, packet, 0, packetStep, 'final')
    expect(atPacket.stage).toBe('packet')
    expect(atPacket.decodedBins).toBe(0)

    const firstPost = stepIndex(
      packet,
      (s) => s.type === 'vorbis:floor-read' && s.channel === 0 && s.x >= 0,
    )
    expect(firstPost).toBeGreaterThanOrEqual(0)
    const atPost = vorbisSpectrumAt(model, packet, 0, firstPost, 'floor')
    expect(atPost.floorKnown).toBe(false)
    expect(atPost.floorPosts.length).toBeGreaterThan(0)
    expect(atPost.decodedBins).toBeGreaterThan(0)
    expect(atPost.floorCurve).toBeNull()
    const atPostFinal = vorbisSpectrumAt(model, packet, 0, firstPost, 'final')
    expect(atPostFinal.decodedBins).toBe(0)
  })

  it('reveals the exact floor curve only at the channel floor step', () => {
    const packet = firstPacketWithResidue()
    const floorStep = stepIndex(
      packet,
      (s) => s.type === 'vorbis:floor' && s.channel === 0,
    )
    expect(floorStep).toBeGreaterThanOrEqual(0)
    const before = vorbisSpectrumAt(model, packet, 0, floorStep - 1, 'floor')
    expect(before.floorKnown).toBe(false)
    const at = vorbisSpectrumAt(model, packet, 0, floorStep, 'floor')
    expect(at.floorKnown).toBe(true)
    expect([...at.values]).toEqual([...packet.floors[0]!.curve])
    expect(at.decodedBins).toBe(packet.blockSize / 2)
  })

  it('accumulates only the residue vectors whose steps have been reached', () => {
    const packet = firstPacketWithResidue()
    const vectorSteps = packet.steps
      .map((step, index) => ({ step, index }))
      .filter((entry) => entry.step.type === 'vorbis:residue' && entry.step.stage === 'vector')
    expect(vectorSteps.length).toBeGreaterThan(1)
    const first = vectorSteps[0]!
    const second = vectorSteps[1]!

    const before = vorbisSpectrumAt(model, packet, 0, first.index - 1, 'residue')
    expect(before.decodedBins).toBe(0)
    const atFirst = vorbisSpectrumAt(model, packet, 0, first.index, 'residue')
    expect(atFirst.decodedBins).toBeGreaterThan(0)
    expect(atFirst.current.some((v) => v === 1)).toBe(true)
    const atSecond = vorbisSpectrumAt(model, packet, 0, second.index, 'residue')
    expect(atSecond.decodedBins).toBeGreaterThanOrEqual(atFirst.decodedBins)
    // The final residue array is never used as a source before synthesis.
    expect([...atFirst.values]).not.toEqual([...packet.residues[0]!])
  })

  it('matches the decoder residue after the last vector and the exact spectrum at synthesis', () => {
    const packet = firstPacketWithResidue()
    const lastResidue = (() => {
      for (let i = packet.steps.length - 1; i >= 0; i--) {
        if (packet.steps[i]!.type === 'vorbis:residue') return i
      }
      return -1
    })()
    expect(lastResidue).toBeGreaterThanOrEqual(0)
    const atResidue = vorbisSpectrumAt(model, packet, 0, lastResidue, 'residue')
    expect(atResidue.decodedBins).toBe(packet.blockSize / 2)
    expect([...atResidue.values]).toEqual([...packet.residues[0]!])

    const synthesis = packet.steps.length - 1
    expect(packet.steps[synthesis]!.type).toBe('vorbis:synthesis')
    const atSynthesis = vorbisSpectrumAt(model, packet, 0, synthesis, 'final')
    expect(atSynthesis.stage).toBe('synthesis')
    expect(atSynthesis.decodedBins).toBe(packet.blockSize / 2)
    expect([...atSynthesis.values]).toEqual([...packet.spectra[0]!])
    const residueAtSynthesis = vorbisSpectrumAt(model, packet, 0, synthesis, 'residue')
    expect([...residueAtSynthesis.values]).toEqual([...packet.residues[0]!])
    const floorAtSynthesis = vorbisSpectrumAt(model, packet, 0, synthesis, 'floor')
    expect([...floorAtSynthesis.values]).toEqual([...packet.floors[0]!.curve])
  })
})

const corpus = ensureCorpus('vorbis-corpus', () => {
  runScript('make-vorbis-corpus.py')
})

describe('Vorbis step-derived spectrum with coupling', () => {
  it('replays 5.1 type-2 residue and every coupling pair exactly', () => {
    const surround = decodeVorbis(
      new Uint8Array(readFileSync(join(corpus, 'surround-51-48k.ogg'))),
      'surround.ogg',
    )
    expect(surround.error).toBeUndefined()
    const seg = decodeVorbisSegment(surround, 0, 5)!
    const packet = seg.packets.find((p) =>
      p.steps.some((s) => s.type === 'vorbis:coupling'),
    )
    expect(packet).toBeDefined()
    let lastCoupling = -1
    for (let i = packet!.steps.length - 1; i >= 0; i--) {
      if (packet!.steps[i]!.type === 'vorbis:coupling') {
        lastCoupling = i
        break
      }
    }
    expect(lastCoupling).toBeGreaterThanOrEqual(0)
    for (let channel = 0; channel < surround.identification.channels; channel++) {
      const residue = vorbisSpectrumAt(surround, packet!, channel, lastCoupling, 'residue')
      expect([...residue.values]).toEqual([...packet!.residues[channel]!])
      const final = vorbisSpectrumAt(surround, packet!, channel, lastCoupling, 'final')
      expect([...final.values]).toEqual([...packet!.spectra[channel]!])
    }
  })
})
