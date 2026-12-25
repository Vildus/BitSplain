/** AAC step honesty: every step of the ADTS and container scopes must
 *  have a real description and inspector rows, its bit-field
 *  annotations must be well-formed, and the Spectrum tab's data must
 *  fill from the timeline (never from future steps). */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { decodeAac, openAacSegment } from '@/lib/aac/aac-model'
import { replayOutput } from '@/lib/model'
import { aacSpectrumAt } from '@/lib/aac/aac-spectrum'
import { AAC_OUTPUT_ORDERS } from '@/lib/aac/tables'
import { fieldsOfStep } from '@/lib/bit-fields'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'
import type { DecodeStep } from '@/lib/steps'
import { useFileStore } from '@/stores/file-store'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'

const aacCorpus = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))

function assertStepHonest(step: DecodeStep, label: string): void {
  expect(stepDescription(step), `${label}: ${step.type} description`).not.toBe(step.type)
  expect(stepFields(step).length, `${label}: ${step.type} inspector rows`).toBeGreaterThan(2)
  const fields = [...fieldsOfStep(step)].sort((a, b) => a.bitStart - b.bitStart)
  let previousEnd = step.bitStart
  for (const field of fields) {
    expect(field.bitStart, `${label}: ${step.type} ${field.label}`).toBeGreaterThanOrEqual(previousEnd)
    expect(field.bitEnd, `${label}: ${step.type} ${field.label}`).toBeGreaterThan(field.bitStart)
    expect(field.bitEnd, `${label}: ${step.type} ${field.label}`).toBeLessThanOrEqual(step.bitEnd)
    previousEnd = field.bitEnd
  }
}

function assertScopeSteps(scope: string): void {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useFileStore()
  store.loadBytes(getSampleBytes(scope)!, `${scope}`)
  const model = store.model
  expect(model?.kind).toBe('aac')
  if (model?.kind !== 'aac') throw new Error('expected AAC')
  expect(model.error).toBeUndefined()
  for (const step of store.timelineSteps) assertStepHonest(step, scope)
}

describe('AAC step descriptions, inspector rows and bit fields', () => {
  it('the ADTS sample walks every step honestly', () => {
    assertScopeSteps('aac-tone')
  })

  it('the MP4 and MKV AAC scopes walk their config and decode steps honestly', () => {
    for (const [id, open] of [
      ['mp4-aac', (store: ReturnType<typeof useFileStore>) => {
        const m = store.model
        if (m?.kind !== 'mp4') throw new Error('expected mp4')
        store.openMp4AudioTrack(m.tracks.findIndex((t) => t.handler === 'soun'))
      }],
      ['mkv-aac', (store: ReturnType<typeof useFileStore>) => {
        const m = store.model
        if (m?.kind !== 'mkv') throw new Error('expected mkv')
        store.openMkvAudioTrack(m.tracks.findIndex((t) => t.trackType === 'audio'))
      }],
    ] as const) {
      const pinia = createPinia()
      setActivePinia(pinia)
      const store = useFileStore()
      store.loadBytes(getSampleBytes(id)!, id)
      open(store)
      expect(store.scopeKind).toBe('aac')
      expect(store.activeAacSegment).not.toBeNull()
      for (const step of store.timelineSteps) assertStepHonest(step, id)
    }
  })
})


  it('maps the output channel through the coded order (5.1 has three elements)', () => {
    const bytes = new Uint8Array(readFileSync(join(aacCorpus, 'surround-5_1.aac')))
    const model = decodeAac(bytes, 'surround-5_1.aac')
    expect(model.error).toBeUndefined()
    const segment = openAacSegment(bytes, model, 0, 1000)!
    const frame = segment.frames[0]!
    expect(frame.windowSequences).toHaveLength(6)
    // Output channel 0 is coded channel 1 (the front-left of CPE 0);
    // output channel 3 is coded channel 5 (the LFE).
    expect(AAC_OUTPUT_ORDERS[6]).toEqual([1, 2, 0, 5, 3, 4])
    for (const [output, coded] of AAC_OUTPUT_ORDERS[6]!.entries()) {
      const view = aacSpectrumAt(segment, frame, coded, frame.stepEnd - 1)
      expect(view.final, `output ${output} / coded ${coded}`).toBe(true)
      expect(view.decodedLines).toBeGreaterThan(0)
      for (const step of view.lineSteps) {
        if (step) expect(step.channel, `output ${output} must not mix coded channels`).toBe(coded)
      }
    }
  })

describe('AAC output replay', () => {
  it('replays the segment PCM from the synthesis steps', () => {
    const bytes = getSampleBytes('aac-tone')!
    const model = decodeAac(bytes, 'sample-tone.aac')
    const segment = openAacSegment(bytes, model, 0, 8)!
    expect(segment.pcm.length).toBeGreaterThan(0)
    expect(replayOutput(bytes, segment.steps)).toEqual(segment.pcm)
  })
})

describe('the AAC spectrum view', () => {
  it('fills only from steps at or before the timeline cursor', () => {
    const bytes = getSampleBytes('aac-tone')!
    const model = decodeAac(bytes, 'sample-tone.aac')
    const segment = openAacSegment(bytes, model, 0, 8)!
    const frame = segment.frames.find((f) =>
      segment.steps.some(
        (s, i) =>
          s.type === 'aac:spectral' &&
          s.frameIndex === f.index &&
          s.channel === 0 &&
          segment.stepStart + i >= f.stepStart &&
          segment.stepStart + i < f.stepEnd,
      ),
    )!
    const firstSpectral = segment.steps.findIndex(
      (s, i) =>
        s.type === 'aac:spectral' &&
        s.frameIndex === frame.index &&
        s.channel === 0 &&
        segment.stepStart + i >= frame.stepStart &&
        segment.stepStart + i < frame.stepEnd,
    )
    expect(firstSpectral).toBeGreaterThanOrEqual(0)
    const firstStep = segment.stepStart + firstSpectral

    const before = aacSpectrumAt(segment, frame, 0, firstStep - 1)
    expect(before.decodedLines).toBe(0)
    expect(before.currentLine).toBe(-1)

    const at = aacSpectrumAt(segment, frame, 0, firstStep)
    const step = segment.steps[firstSpectral]!
    if (step.type !== 'aac:spectral') throw new Error('expected spectral')
    expect(at.decodedLines).toBe(step.lineCount)
    expect(at.currentLine).toBe(step.lineStart)
    expect(at.currentWidth).toBe(step.lineCount)
    expect(at.bands.length).toBeGreaterThan(0)
    expect(at.ics).not.toBeNull()
    for (let k = 0; k < step.lineCount; k++) {
      expect(at.values[step.lineStart + k]).toBe(step.values[k])
    }

    const finished = aacSpectrumAt(segment, frame, 0, frame.stepEnd - 1)
    expect(finished.decodedLines).toBeGreaterThan(at.decodedLines)
  })
})
