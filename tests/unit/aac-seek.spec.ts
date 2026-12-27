/**
 * AAC random access: a segment seek anchors its filterbank state from
 * only the preceding frame (AAC-LC has no backward bit reservoir), so
 * middle-of-file seeks are independent of how many frames came before.
 * PNS is the one cross-frame generator whose LCG state is seeded fresh
 * at a seek; the segment flags that approximation instead of hiding it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  aacModelFromUnits,
  decodeAac,
  openAacSegment,
  type AacAccessUnit,
  type AacFrameModel,
} from '@/lib/aac/aac-model'
import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

function framePcm(pcm: Uint8Array, frame: AacFrameModel): Int16Array {
  const slice = pcm.slice(frame.outputStart, frame.outputEnd)
  return new Int16Array(slice.buffer, slice.byteOffset, slice.byteLength / 2)
}

describe('AAC random-access seeks', () => {
  it('matches the sequential decode at the middle of every PNS-free fixture', () => {
    const names = [
      'tone-mono.aac',
      'tone-stereo.aac',
      'short-forced.aac',
      'ms-stereo.aac',
      'is-stereo.aac',
      'tns-stereo.aac',
      'chirp-tns.aac',
      'surround-5_1.aac',
    ]
    for (const name of names) {
      const bytes = load(name)
      const wholeModel = decodeAac(bytes, name)
      const whole = openAacSegment(bytes, wholeModel, 0, 100_000)!
      expect(whole, name).not.toBeNull()
      const target = Math.floor(wholeModel.accessUnits.length / 2)
      const fresh = decodeAac(bytes, name)
      const segment = openAacSegment(bytes, fresh, target, 4)!
      expect(segment, name).not.toBeNull()
      expect(segment.seekPnsApproximate, name).toBeUndefined()
      expect(segment.frameStart).toBe(Math.floor(target / 4) * 4)
      for (const frame of segment.frames) {
        const reference = whole.frames.find((f) => f.index === frame.index)
        expect(reference, `${name}: frame ${frame.index} in whole decode`).toBeDefined()
        expect([...framePcm(segment.pcm, frame)], `${name}: frame ${frame.index}`).toEqual([
          ...framePcm(whole.pcm, reference!),
        ])
      }
    }
  })

  it('never touches frames before the seek anchor, even in a long synthetic stream', () => {
    const bytes = load('tone-stereo.aac')
    const source = decodeAac(bytes, 'tone-stereo.aac')
    const unit = source.accessUnits[0]!
    const total = 20_000
    const unitAt = (index: number, start = unit.byteStart, end = unit.byteEnd): AacAccessUnit => ({
      index,
      byteStart: start,
      byteEnd: end,
      config: unit.config,
    })
    const validUnits = Array.from({ length: total }, (_, index) => unitAt(index))
    const valid = aacModelFromUnits('synthetic.aac', bytes.length, source.config, validUnits, {
      trimEnd: total * source.config.frameLength,
    })
    // Every frame before the target's anchor is deliberately unreadable:
    // the old full-prefix walk would fail here (or decode 18k frames).
    const poisonedUnits = validUnits.map((entry, index) =>
      index < total - 5 ? unitAt(index, bytes.length, bytes.length) : entry,
    )
    const poisoned = aacModelFromUnits('synthetic.aac', bytes.length, source.config, poisonedUnits, {
      trimEnd: total * source.config.frameLength,
    })

    const target = total - 2
    const fromValid = openAacSegment(bytes, valid, target, 4)
    expect(fromValid).not.toBeNull()
    const fromPoisoned = openAacSegment(bytes, poisoned, target, 4)
    expect(poisoned.error).toBeUndefined()
    expect(fromPoisoned).not.toBeNull()
    expect(fromPoisoned!.frameStart).toBe(Math.floor(target / 4) * 4)
    expect(fromPoisoned!.pcm).toEqual(fromValid!.pcm)
  })

  it('flags PNS noise as approximate after a middle seek', () => {
    const bytes = load('pns-stereo.aac')
    const wholeModel = decodeAac(bytes, 'pns-stereo.aac')
    const whole = openAacSegment(bytes, wholeModel, 0, 100_000)!
    const target = Math.min(12, wholeModel.accessUnits.length - 1)
    expect(target).toBeGreaterThan(0)
    const fresh = decodeAac(bytes, 'pns-stereo.aac')
    const segment = openAacSegment(bytes, fresh, target, 4)!
    expect(segment).not.toBeNull()
    expect(segment.seekPnsApproximate).toBe(true)
    let differences = 0
    for (const frame of segment.frames) {
      const reference = whole.frames.find((f) => f.index === frame.index)!
      const a = framePcm(segment.pcm, frame)
      const b = framePcm(whole.pcm, reference)
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differences++
    }
    expect(differences).toBeGreaterThan(0)
    // The first segment (no seek) is exact and must not carry the flag.
    const first = openAacSegment(bytes, decodeAac(bytes, 'pns-stereo.aac'), 0, 4)!
    expect(first.seekPnsApproximate).toBeUndefined()
  })
})
