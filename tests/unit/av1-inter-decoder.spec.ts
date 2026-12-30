/** AV1 inter decode, verified byte-exact against aomdec.
 *
 *  The track-level entry decodes from the nearest keyframe through the
 *  requested sample, threading reference slots and frame contexts.
 *  Both containers carry the same OBUs, so both must produce the
 *  oracle's I420 bytes for every frame of the restricted inter corpus. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeAv1TrackSample } from '@/lib/av1/av1-codec-entry'
import { makeAv1FrameCdf, resetAv1FrameCdfCounters } from '@/lib/av1/decoder-cdf'
import { traceAv1InterSample } from '@/lib/av1/inter-predict'
import { readDrlIndex } from '@/lib/av1/mv-refs'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'

const dir = ensureCorpus('av1-corpus', () => {
  runScript('make-av1-corpus.py')
})

function corpus(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

function oracle(name: string): { frames: { sha256: string }[] } {
  return JSON.parse(readFileSync(join(dir, `${name}.oracle.json`), 'utf8'))
}

function trackFor(bytes: Uint8Array, name: string) {
  if (name.endsWith('.mp4')) {
    return decodeMp4(bytes, name).tracks.find((track) => track.sampleType === 'av01')!
  }
  return decodeMkv(bytes, name).tracks.find((track) => track.codecId === 'V_AV1')!
}

function sampleRefs(track: ReturnType<typeof trackFor>) {
  return track.samples.map((sample) => ({
    byteStart: sample.byteStart,
    size: sample.size,
    frameType: sample.av1FrameType,
    showExisting: sample.av1ShowExisting,
    showExistingIndex: sample.av1ShowExistingIndex,
  }))
}

function frameHash(model: { y: Uint8Array; u: Uint8Array; v: Uint8Array }): string {
  const all = new Uint8Array(model.y.length + model.u.length + model.v.length)
  all.set(model.y)
  all.set(model.u, model.y.length)
  all.set(model.v, model.y.length + model.u.length)
  return createHash('sha256').update(all).digest('hex')
}

describe('AV1 inter decoder', () => {
  for (const name of ['av1-inter', 'av1-inter-motion', 'av1-inter-bars']) {
    for (const ext of ['webm', 'mp4']) {
      it(`decodes every ${name}.${ext} frame byte-exactly through the reference chain`, () => {
        const bytes = corpus(`${name}.${ext}`)
        const track = trackFor(bytes, `${name}.${ext}`)
        const expected = oracle(name)
        const refs = sampleRefs(track)
        expect(refs.length).toBe(expected.frames.length)
        let sawInter = false
        let sawMotion = false
        for (let i = 0; i < refs.length; i++) {
          const model = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, i)
          expect(frameHash(model), `${name}.${ext} frame ${i}`).toBe(expected.frames[i]!.sha256)
          if (model.header.frameType === 'key') {
            expect(model.blocks.every((block) => !block.isInter)).toBe(true)
          } else {
            expect(model.blocks.some((block) => block.isInter)).toBe(true)
            sawInter = true
            if (model.blocks.some((block) => block.isInter && (block.mv.row !== 0 || block.mv.col !== 0))) {
              sawMotion = true
            }
          }
        }
        expect(sawInter).toBe(true)
        // The bars fixture is deliberately static (zero MVs); the
        // other two exercise fractional and non-zero motion.
        expect(sawMotion).toBe(name !== 'av1-inter-bars')
      })
    }
  }

  it('keeps inter symbol steps describable and inspectable', () => {
    const bytes = corpus('av1-inter.webm')
    const track = trackFor(bytes, 'av1-inter.webm')
    const model = decodeAv1TrackSample(bytes, sampleRefs(track), track.av1Sequence!, 1)
    expect(model.steps.length).toBeGreaterThan(1000)
    for (const step of model.steps) {
      expect(stepDescription(step).length).toBeGreaterThan(0)
      expect(stepFields(step).length).toBeGreaterThan(0)
    }
  })

  it('captures inter prediction at the block position, not the frame origin', () => {
    const bytes = corpus('av1-inter.webm')
    const track = trackFor(bytes, 'av1-inter.webm')
    const model = decodeAv1TrackSample(bytes, sampleRefs(track), track.av1Sequence!, 1)
    const ui = model.ui!
    expect(ui).toBeTruthy()
    let traced = 0
    let skipped = 0
    for (const block of model.blocks) {
      if (
        block.isInter &&
        block.x > 0 &&
        block.y > 0 &&
        block.refFrame >= 1 &&
        block.refFrame1 < 0 &&
        !block.interIntra &&
        block.motionMode === 0
      ) {
        const slot = model.header.refFrameIdx[block.refFrame - 1]!
        const ref = ui.references.find((candidate) => candidate.slot === slot)
        expect(ref).toBeTruthy()
        if (!ref) continue
        const right = Math.min(block.x + block.width, model.width)
        const bottom = Math.min(block.y + block.height, model.height)
        for (const [sx, sy] of [
          [0, 0],
          [right - block.x - 1, bottom - block.y - 1],
          [(right - block.x) >> 1, (bottom - block.y) >> 1],
        ]) {
          const trace = traceAv1InterSample({
            ref: ref.y,
            refWidth: ref.width,
            refHeight: ref.height,
            refFrame: block.refFrame,
            dstX: block.x,
            dstY: block.y,
            blockWidth: block.width,
            blockHeight: block.height,
            sampleX: sx,
            sampleY: sy,
            mv: block.mv,
            ssX: 0,
            ssY: 0,
            interpFilter: block.interpFilterX,
            interpFilterY: block.interpFilterY,
          })
          const at = (block.y + sy) * model.width + block.x + sx
          expect(ui.prediction.y[at], `block ${block.miRow},${block.miCol} sample ${sx},${sy}`).toBe(trace.result)
        }
        traced++
      }
      if (block.isInter && block.skip && block.x > 0 && block.y > 0) {
        skipped++
        const right = Math.min(block.x + block.width, model.width)
        const bottom = Math.min(block.y + block.height, model.height)
        for (let y = block.y; y < bottom; y++) {
          for (let x = block.x; x < right; x++) {
            const at = y * model.width + x
            expect(ui.preFilter.y[at]).toBe(ui.prediction.y[at])
          }
        }
      }
    }
    // Both groups must exist or the regression would pass vacuously.
    expect(traced).toBeGreaterThan(10)
    expect(skipped).toBeGreaterThan(10)
  })

  it('keeps the last non-zero DRL index when the stack is too short', () => {
    const readOne = () => 1
    // NEARMV reads idx=1 first; with three candidates no idx=2 bit
    // follows, so libaom leaves ref_mv_idx at 1 (not the initial 0).
    expect(readDrlIndex(14, 3, [100, 2, 2], readOne, [])).toBe(1)
    // NEWMV reads idx=0 first; the same short-stack rule applies.
    expect(readDrlIndex(16, 2, [100, 2], readOne, [])).toBe(1)
  })

  it('stores reference contexts with reset adaptation counters', () => {
    const cdf = makeAv1FrameCdf(128)
    const row = cdf.partition[4]!
    const first = row[0]!
    row[row.length - 1] = 9
    resetAv1FrameCdfCounters(cdf)
    expect(row[0]).toBe(first)
    expect(row[row.length - 1]).toBe(0)
  })

  it('displays the referenced picture for a show_existing_frame sample', () => {
    const bytes = corpus('av1-inter.webm')
    const track = trackFor(bytes, 'av1-inter.webm')
    const refs = sampleRefs(track)
    const key = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, 0)
    // A keyframe refreshes every reference slot; pick the lowest one.
    const slot = Math.max(0, key.header.refreshFrameFlags.toString(2).length -
      key.header.refreshFrameFlags.toString(2).lastIndexOf('1') - 1)
    const show = new Uint8Array(bytes.length + 3)
    show.set(bytes)
    // OBU_FRAME_HEADER, one payload byte: show_existing_frame=1 and
    // frame_to_show_map_idx=slot in the first four bits.
    show.set([0x1a, 0x01, 0x80 | (slot << 4)], bytes.length)
    const withShow = [
      refs[0]!,
      {
        byteStart: bytes.length,
        size: 3,
        frameType: undefined,
        showExisting: true,
        showExistingIndex: slot,
      },
    ]
    const displayed = decodeAv1TrackSample(show, withShow, track.av1Sequence!, 1)
    expect(frameHash(displayed)).toBe(frameHash(key))
    expect(displayed.sampleIndex).toBe(1)
    expect(displayed.displayStep).toBe(displayed.steps.length - 1)
    const showStep = displayed.steps[displayed.steps.length - 1]!
    expect(showStep.type).toBe('av1:show-existing')
    expect(stepDescription(showStep)).toContain('reference slot')
    expect(stepFields(showStep).length).toBeGreaterThan(0)
  })

  it('resolves a show-existing slot to the exact frame of a multi-frame temporal unit', () => {
    const bytes = corpus('av1-inter.webm')
    const track = trackFor(bytes, 'av1-inter.webm')
    const refs = sampleRefs(track)
    const key = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, 0)
    const second = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, 1)
    // Pick a slot the first frame refreshes but the second does not, so
    // a sample-level (rather than frame-level) source would be wrong.
    const firstOnly = key.header.refreshFrameFlags & ~second.header.refreshFrameFlags & 0xff
    expect(firstOnly).not.toBe(0)
    const slot = Math.log2(firstOnly & -firstOnly)
    const s0 = track.samples[0]!
    const s1 = track.samples[1]!
    const combined = new Uint8Array(bytes.length + s0.size + s1.size + 3)
    combined.set(bytes)
    combined.set(bytes.subarray(s0.byteStart, s0.byteStart + s0.size), bytes.length)
    combined.set(bytes.subarray(s1.byteStart, s1.byteStart + s1.size), bytes.length + s0.size)
    combined.set([0x1a, 0x01, 0x80 | (slot << 4)], bytes.length + s0.size + s1.size)
    const multi = [
      { byteStart: bytes.length, size: s0.size + s1.size, frameType: 'key' as const },
      {
        byteStart: bytes.length + s0.size + s1.size,
        size: 3,
        frameType: undefined,
        showExisting: true,
        showExistingIndex: slot,
      },
    ]
    const temporal = decodeAv1TrackSample(combined, multi, track.av1Sequence!, 0)
    expect(temporal.members?.length).toBe(2)
    expect(temporal.members![0]!.stepStart).toBe(0)
    expect(temporal.members![1]!.stepStart).toBeGreaterThan(0)
    expect(temporal.steps.length).toBe(temporal.members![1]!.stepEnd)
    const displayed = decodeAv1TrackSample(combined, multi, track.av1Sequence!, 1)
    expect(frameHash(displayed)).toBe(frameHash(key))
    expect(frameHash(displayed)).not.toBe(frameHash(second))
    expect(displayed.displayStep).toBe(displayed.steps.length - 1)
    const showStep = displayed.steps[displayed.steps.length - 1]!
    expect(showStep.type).toBe('av1:show-existing')
    expect(stepDescription(showStep)).toContain('reference slot')
    expect(stepFields(showStep).length).toBeGreaterThan(0)
  })
})
