/**
 * Opus mode-transition redundancy (the celt_to_silk bit). The
 * corpus's libopus encoder is forced CELT → hybrid → CELT → SILK →
 * CELT, so the packets carry BOTH redundancy directions. The packet
 * decoder must reproduce libopus's transition fades, not just the
 * steady-state modes.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import type { OpusContainer } from '@/lib/opus/decode-opus'
import {
  decodeOpusPcm,
  decodeOpusSegment,
  decodeOpusSegmentSteps,
  startOpusStreamDecode,
} from '@/lib/opus/decode-pcm'

const dir = ensureCorpus('opus-transition-corpus', () => {
  runScript('make-opus-transition-corpus.py')
})

function loadPackets(): { bytes: Uint8Array; container: OpusContainer } {
  const bytes = new Uint8Array(readFileSync(join(dir, 'packets.bin')))
  const audioPackets = []
  let at = 0
  while (at < bytes.length) {
    const size = (bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!
    at += 4
    audioPackets.push({
      index: audioPackets.length,
      start: at,
      end: at + size,
      size,
      pageSpan: [0, 0] as [number, number],
      complete: true,
    })
    at += size
  }
  return {
    bytes,
    container: {
      pages: [],
      head: {
        version: 1,
        channels: 2,
        preSkip: 0,
        inputSampleRate: 48000,
        outputGain: 0,
        mappingFamily: 0,
      },
      vendor: 'transition fixture',
      comments: [],
      packets: [],
      audioPackets,
      totalSamples: 48000,
      headPacketSize: 0,
      tagsPacketSize: 0,
    },
  }
}

describe('Opus mode-transition redundancy', () => {
  it('decodes both redundancy directions and matches libopus', () => {
    const { bytes, container } = loadPackets()
    const directions = new Set<number>()
    const decode = startOpusStreamDecode(container)
    for (let i = 0; i < Math.ceil(container.audioPackets.length / 20); i++) {
      const segment = decodeOpusSegment(decode, bytes, container, i, 20)
      if (!segment) continue
      const scope = decodeOpusSegmentSteps(decode, bytes, container, i)
      for (const step of scope?.steps ?? []) {
        if (
          step.type === 'silk:ec' &&
          step.context === 'hybrid: redundancy direction (celt→silk)'
        ) {
          directions.add(step.value)
        }
      }
    }
    // The forced CELT↔hybrid/SILK transitions carry the bit in both
    // polarities — this fixture really exercises the branches.
    expect([...directions].sort()).toEqual([0, 1])

    const result = decodeOpusPcm(bytes, container)
    const raw = readFileSync(join(dir, 'reference.s16le'))
    const ref = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 2))
    expect(result.pcm.length).toBe(ref.length)
    let exact = 0
    let maxDiff = 0
    for (let i = 0; i < ref.length; i++) {
      const d = Math.abs(result.pcm[i]! - ref[i]!)
      if (d === 0) exact++
      if (d > maxDiff) maxDiff = d
    }
    expect(maxDiff).toBeLessThanOrEqual(1)
    // The transition fades add a few more float-rounding ±1s than the
    // steady-state fixtures (which hold ≥99.8%); the waveform itself
    // stays within one LSB everywhere.
    expect((100 * exact) / ref.length).toBeGreaterThanOrEqual(99.0)
  })
})