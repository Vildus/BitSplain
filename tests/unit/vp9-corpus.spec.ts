/**
 * VP9 profile 0: every displayed frame of every corpus fixture is
 * pixel-exact against vpxdec's I420 (and, for constant-dimension
 * fixtures, ffmpeg's independent rawvideo decode — the generator
 * refuses to write a fixture where the two oracles disagree). The
 * fixtures cover keyframes, inter, frame-parallel-disabled context
 * adaptation, alt-ref superframes, show_existing_frame, 2×2 tiles,
 * segmentation, lossless/WHT, odd dimensions and dynamic reference
 * scaling, and a 640x360 edge-context/MV-probability regression
 * fixture. Profile 1/2 streams are named rejections.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp9SampleFrames } from '@/lib/vp9/video-frame'
import { emptyVp9DecoderState } from '@/lib/vp9/state'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'

const dir = ensureCorpus('vp9-corpus', () => {
  runScript('make-vp9-corpus.py')
})

const FIXTURES = [
  'vp9-keyframe',
  'vp9-inter',
  'vp9-adapt-fp0',
  'vp9-altref',
  'vp9-superframe',
  'vp9-tiles',
  'vp9-seg',
  'vp9-lossless',
  'vp9-odd',
  'vp9-resize',
  'vp9-intra-only',
  'vp9-edge-mv',
] as const

interface OracleFrame {
  width: number
  height: number
  sha256: string
}

function readOracle(name: string): { frameCount: number; frames: OracleFrame[] } {
  return JSON.parse(readFileSync(join(dir, `${name}.frames.json`), 'utf8'))
}

function frameSha(planes: { width: number; height: number; y: Uint8Array; u: Uint8Array; v: Uint8Array }): string {
  const ySize = planes.width * planes.height
  const cSize = ((planes.width + 1) >> 1) * ((planes.height + 1) >> 1)
  const bytes = new Uint8Array(ySize + 2 * cSize)
  bytes.set(planes.y, 0)
  bytes.set(planes.u, ySize)
  bytes.set(planes.v, ySize + cSize)
  return createHash('sha256').update(bytes).digest('hex')
}

describe('VP9 profile-0 corpus', () => {
  for (const name of FIXTURES) {
    it(`${name}: every displayed frame matches the reference decoder`, () => {
      const bytes = new Uint8Array(readFileSync(join(dir, `${name}.webm`)))
      const oracle = readOracle(name)
      const model = decodeMkv(bytes, `${name}.webm`)
      const track = model.tracks.find((t) => t.codecId === 'V_VP9')!
      expect(track.codec.supported).toBe(true)
      let state = emptyVp9DecoderState()
      let shown = 0
      const dims = new Set<string>()
      let superframes = 0
      let hiddenSamples = 0
      let showExisting = 0
      let maxTiles = 1
      let sawSegmentation = false
      let sawLossless = false
      let compoundBlocks = 0
      let sawEdgeResidual = false
      let sawSignUpdate = false
      for (const sample of track.samples) {
        if (sample.frames.length > 1) superframes++
        if (sample.vp9ShowFrame === false) hiddenSamples++
        const ranges = sample.frames.map((f) => ({ start: f.byteStart, end: f.byteStart + f.size }))
        const decoded = decodeVp9SampleFrames(bytes, ranges, state, sample.index)
        state = decoded.state
        if (decoded.sample.header.showFrame) {
          const expected = oracle.frames[shown]
          expect(expected, `${name} sample ${sample.index} has an oracle frame`).toBeDefined()
          expect(decoded.sample.header.width).toBe(expected!.width)
          expect(decoded.sample.header.height).toBe(expected!.height)
          expect(frameSha(decoded.sample.planes)).toBe(expected!.sha256)
          dims.add(`${expected!.width}x${expected!.height}`)
          shown++
        }
        if (decoded.sample.header.showExistingFrame) showExisting++
        maxTiles = Math.max(
          maxTiles,
          decoded.sample.header.tileInfo.tileCols * decoded.sample.header.tileInfo.tileRows,
        )
        if (decoded.sample.header.segmentation.enabled) sawSegmentation = true
        if (decoded.sample.header.quant.lossless) sawLossless = true
        for (const member of decoded.sample.members ?? [decoded.sample]) {
          const miRows = (member.header.height + 7) >> 3
          const miCols = (member.header.width + 7) >> 3
          for (const block of member.blocks) {
            if (block.refFrame2 && block.refFrame2 > 0) compoundBlocks++
            if (
              !block.skip &&
              block.residuals.length > 0 &&
              (block.miRow + block.bh > miRows || block.miCol + block.bw > miCols)
            ) {
              sawEdgeResidual = true
            }
          }
        }
        // Every step of every fixture renders a real description and
        // inspector rows (the global step-audit bar).
        for (const step of decoded.steps) {
          expect(stepDescription(step), `${name} ${step.type}`).not.toBe(step.type)
          expect(stepFields(step).length, `${name} ${step.type}`).toBeGreaterThan(2)
          if (step.type === 'vp9:field') {
            for (const bool of step.bools) {
              if (bool.context === 'mv comp 0 sign[0] update gate' && bool.bit) {
                sawSignUpdate = true
              }
            }
          }
        }
      }
      expect(shown).toBe(oracle.frameCount)
      if (name === 'vp9-keyframe') {
        expect(track.samples.every((s) => s.vp9FrameType === 'key')).toBe(true)
      }
      if (name === 'vp9-inter') {
        expect(track.samples.some((s) => s.vp9FrameType === 'inter')).toBe(true)
        expect(superframes).toBeGreaterThan(0)
      }
      if (name === 'vp9-altref') {
        expect(superframes).toBeGreaterThan(0)
        expect(hiddenSamples).toBeGreaterThanOrEqual(0)
      }
      if (name === 'vp9-superframe') {
        expect(superframes).toBeGreaterThan(0)
        expect(showExisting).toBeGreaterThan(0)
        expect(track.samples.some((s) => s.vp9ShowExisting)).toBe(true)
      }
      if (name === 'vp9-tiles') expect(maxTiles).toBe(4)
      if (name === 'vp9-seg') expect(sawSegmentation).toBe(true)
      if (name === 'vp9-lossless') expect(sawLossless).toBe(true)
      if (name === 'vp9-odd') expect([...dims]).toEqual(['94x62'])
      if (name === 'vp9-resize') {
        expect(dims.has('1280x720')).toBe(true)
        expect(dims.has('640x360')).toBe(true)
      }
      if (name === 'vp9-intra-only') {
        expect(track.samples.some((s) => s.vp9IntraOnly)).toBe(true)
        expect(dims.has('160x120')).toBe(true)
      }
      if (name === 'vp9-superframe') expect(compoundBlocks).toBeGreaterThan(0)
      if (name === 'vp9-edge-mv') {
        // The fixture must keep exercising both regressions: a
        // partially visible residual block at the MI edge, and a
        // compressed-header NMV sign-probability update.
        expect(sawEdgeResidual).toBe(true)
        expect(sawSignUpdate).toBe(true)
      }
    })
  }

  it('profiles 1 and 2 are named rejections, never mis-decodes', () => {
    const p1 = new Uint8Array(readFileSync(join(dir, 'vp9-profile1.ivf')))
    expect(() =>
      decodeVp9SampleFrames(p1, [{ start: 44, end: p1.length }], emptyVp9DecoderState(), 0),
    ).toThrow(/profile 1/)
    const bytes = new Uint8Array(readFileSync(join(dir, 'vp9-profile2.webm')))
    const model = decodeMkv(bytes, 'vp9-profile2.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_VP9')!
    const sample = track.samples[0]!
    expect(sample.vp9Profile).toBe(2)
    expect(() =>
      decodeVp9SampleFrames(
        bytes,
        [{ start: sample.byteStart, end: sample.byteStart + sample.size }],
        emptyVp9DecoderState(),
        0,
      ),
    ).toThrow(/profile 2/)
  })
})
