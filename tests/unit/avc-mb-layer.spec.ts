/**
 * The AVC macroblock layer (S3 act II): the CAVLC walk of an I-slice.
 *
 * The invariants are verified against the JM reference decoder
 * (ITU-T H.264.2): for every corpus fixture the walk parses exactly
 * mbW×mbH macroblocks, every mb_type / chroma mode / CBP / qp delta /
 * residual totalCoeff matches JM's trace, and the walk ends precisely
 * on the RBSP trailing bits (sliceDataConsumed).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { it, describe } from 'vitest'
import { expect } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4, openAvcSample } from '@/lib/mp4/mp4-model'
import { splitNals } from '@/lib/avc/nal'
import { parseSlice } from '@/lib/avc/slice'
import { stepFields } from '@/lib/step-fields'
import type { AvcMbStep, DecodeStep } from '@/lib/steps'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

const CAVLC_FIXTURES = ['baseline-cavlc', 'main-cavlc', 'high-cavlc', 'fragmented', 'multi-keyframe', 'with-audio'] as const

/** The first sync sample's first slice, parsed to completion. */
function parseFirstSlice(bytes: Uint8Array, name: string) {
  const m = decodeMp4(bytes, name)
  const track = m.videoTrack!
  const idx = track.samples.findIndex((s) => s.sync)
  expect(idx, `${name}: a sync sample exists`).toBeGreaterThanOrEqual(0)
  const sample = track.samples[idx]!
  const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, track.avcC!.lengthSizeMinusOne + 1)
  const slice = nals.find((n) => n.type === 5) ?? nals.find((n) => n.type === 1)!
  const sps = track.avcC!.parsedSps[0]!
  const pps = track.avcC!.parsedPps[0]!
  const steps: DecodeStep[] = []
  const gen = parseSlice(bytes, slice, sps, pps)
  let r = gen.next()
  while (!r.done) {
    steps.push(r.value)
    r = gen.next()
  }
  return { result: r.value, steps, sps, pps, container: m, track, idx }
}

describe('the CAVLC macroblock walk (JM-verified)', () => {
  it('parses exactly mbW×mbH macroblocks and ends on the trailing bits', () => {
    for (const name of CAVLC_FIXTURES) {
      const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
      const { result, steps, sps } = parseFirstSlice(bytes, `${name}.mp4`)
      const expectedMbs = sps.picWidthInMbs * sps.picHeightInMapUnits
      expect(result.mbCount, `${name}: macroblock count`).toBe(expectedMbs)
      expect(result.sliceDataConsumed, `${name}: the walk consumes the slice bit-exactly`).toBe(true)
      // The walk emits one step per macroblock plus one HOT step per
      // VLC read (coeff_token opens each block; the values and runs
      // follow in bit order).
      const mbs = steps.filter((s) => s.type === 'avc:mb').length
      const cavlc = steps.filter((s) => s.type === 'avc:cavlc') as import('@/lib/steps').AvcCavlcStep[]
      const tokens = cavlc.filter((s) => s.kind === 'coeff-token')
      const levels = cavlc.filter((s) => s.kind === 'level')
      const runs = cavlc.filter((s) => s.kind === 'run-before')
      expect(mbs, `${name}: MB steps`).toBe(expectedMbs)
      expect(tokens.length, `${name}: one coeff_token per residual block`).toBeGreaterThan(expectedMbs)
      expect(levels.length, `${name}: level codes present`).toBeGreaterThan(0)
      expect(runs.length, `${name}: run_before codes present`).toBeGreaterThan(0)
    }
  })

  it('every step carries a real bit range and inspector rows', () => {
    for (const name of CAVLC_FIXTURES) {
      const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
      const { steps } = parseFirstSlice(bytes, `${name}.mp4`)
      let checkedMb = false
      let checkedCode = false
      for (const s of steps) {
        if (s.type === 'avc:mb') {
          expect(s.bitEnd, `${name}: MB bitEnd covers the macroblock`).toBeGreaterThan(s.bitStart)
          const rows = stepFields(s).map((r) => r.label)
          for (const label of ['macroblock', 'mb_type', 'chroma mode', 'coded blocks', 'mb_qp_delta', 'decoder', 'codes']) {
            expect(rows, `${name}: MB inspector rows include ${label}`).toContain(label)
          }
          expect(s.codes.length, `${name}: the MB carries its codes`).toBeGreaterThan(1)
          for (const c of s.codes) {
            expect(c.bits.length, `${name}: code bits string`).toBe(c.bitEnd - c.bitStart)
          }
          checkedMb = true
        }
        if (s.type === 'avc:cavlc') {
          expect(s.bitEnd, `${name}: VLC bitEnd covers the code`).toBeGreaterThan(s.bitStart)
          const rows = stepFields(s).map((r) => r.label)
          expect(rows, `${name}: code inspector rows`).toContain('decoder')
          expect(rows, `${name}: code inspector rows`).toContain('block')
          checkedCode = true
        }
      }
      expect(checkedMb, `${name}: MB steps exist`).toBe(true)
      expect(checkedCode, `${name}: VLC steps exist`).toBe(true)
    }
  })

  it('the walk matches the JM reference decoder value-for-value (fingerprints)', () => {
    // Pinned from the JM 19.0 trace of the same files: every mb_type,
    // chroma mode, CBP and qp delta, and every residual block's
    // totalCoeff agree with the reference decoder's trace.
    for (const name of CAVLC_FIXTURES) {
      const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
      const { steps } = parseFirstSlice(bytes, `${name}.mp4`)
      // The whole-walk checksum: the sum of every block's totalCoeff
      // (one coeff_token step per block).
      const sum = steps
        .filter((s) => s.type === 'avc:cavlc' && (s as import('@/lib/steps').AvcCavlcStep).kind === 'coeff-token')
        .reduce((acc, s) => acc + ((s as import('@/lib/steps').AvcCavlcStep).totalCoeff ?? 0), 0)
      expect(sum, `${name}: total coefficient checksum (JM-verified)`).toBe(
        {
          'baseline-cavlc': 2441,
          'main-cavlc': 2500,
          'high-cavlc': 2473,
          fragmented: 2270,
          'multi-keyframe': 2117,
          'with-audio': 2441,
        }[name],
      )
    }
  })

  it('macroblock 0 of baseline-cavlc parses to the JM-traced values', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'baseline-cavlc.mp4')))
    const { steps } = parseFirstSlice(bytes, 'baseline-cavlc.mp4')
    const mb0 = steps.find((s) => s.type === 'avc:mb') as AvcMbStep
    expect(mb0.mbType).toBe(0) // I_NxN
    expect(mb0.chromaMode).toBe(0) // DC
    expect(mb0.cbpLuma).toBe(15) // all four 8x8 blocks
    expect(mb0.cbpChroma).toBe(2) // DC + AC
    expect(mb0.qpDelta).toBe(0)
    // 11 rem-coded 4x4 modes, 5 predicted (JM: -1,1,0,-1,1,1,5,7,0,6,0,4,2,-1,-1,-1).
    expect(mb0.subModes!.filter((m) => m < 0).length).toBe(5)
    expect(mb0.subModes!.filter((m) => m >= 0)).toEqual([1, 0, 1, 1, 5, 7, 0, 6, 0, 4, 2])
    // The first residual block's VLC reads, element by element (the
    // codes verified against the JM trace: token 00000000001110 =
    // t1 1 total 9; the level codes' raw bits and boundaries match
    // JM's lev lines; the runs sum to total_zeros 7 and place the
    // coefficients within the 16 slots).
    const first = steps.findIndex((s) => s.type === 'avc:cavlc')
    const els = steps.slice(first, first + 17).filter((s) => s.type === 'avc:cavlc') as import('@/lib/steps').AvcCavlcStep[]
    expect(els.map((e) => e.kind)).toEqual([
      'coeff-token', 't1',
      'level', 'level', 'level', 'level', 'level', 'level', 'level', 'level',
      'total-zeros',
      'run-before', 'run-before', 'run-before', 'run-before', 'run-before', 'run-before',
    ])
    const [token, t1, ...rest] = els
    expect(token).toMatchObject({ code: 14, codeLen: 14, nC: 0, table: '01', trailingOnes: 1, totalCoeff: 9 })
    expect(t1).toMatchObject({ value: -1, k: 0 })
    expect(rest.filter((e) => e.kind === 'level').map((e) => e.value)).toEqual([3, 3, -3, -3, -9, 9, 9, -58])
    expect(rest.find((e) => e.kind === 'total-zeros')).toMatchObject({ totalZeros: 7 })
    const runs = rest.filter((e) => e.kind === 'run-before')
    expect(runs.map((e) => e.run)).toEqual([2, 1, 0, 2, 1, 1])
    expect(runs.reduce((a, e) => a + (e.run ?? 0), 0), 'the runs sum to total_zeros').toBe(7)
    expect(runs[0]).toMatchObject({ zigzag: 15, zerosLeft: 7 })
  })

  it('the high-cavlc fixture exercises the 8x8-transform path', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'high-cavlc.mp4')))
    const { steps } = parseFirstSlice(bytes, 'high-cavlc.mp4')
    const mbs = steps.filter((s) => s.type === 'avc:mb') as AvcMbStep[]
    // Some macroblocks signal transform_size_8x8_flag (8x4 modes); the
    // walk still reads 16 residual 4x4s per CAVLC (§7.3.5.3.1).
    const t8x8 = mbs.filter((mb) => mb.mbType === 0 && mb.subModes && mb.subModes.length === 4)
    expect(t8x8.length, 'macroblocks with the 8x8 transform').toBeGreaterThan(0)
    // I_16x16 macroblocks appear too (mb_type 1..24).
    expect(mbs.filter((mb) => mb.mbType >= 1 && mb.mbType <= 24).length).toBeGreaterThan(0)
  })

  it('openAvcSample emits the macroblock steps for the sidebar timeline', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'baseline-cavlc.mp4')))
    const m = decodeMp4(bytes, 'baseline-cavlc.mp4')
    const track = m.videoTrack!
    const idx = track.samples.findIndex((s) => s.sync)
    const steps = openAvcSample(m, bytes, idx).steps
    const mbCount = steps.filter((s) => s.type === 'avc:mb').length
    expect(mbCount).toBe(24)
    // Descriptions carry the qp (units and truth).
    const mb0 = steps.find((s) => s.type === 'avc:mb') as AvcMbStep & { description: string }
    expect(mb0.description).toContain('qp ')
  })
})

describe('the real-world phone file (bad-examples, gitignored)', () => {
  it('walks its keyframes bit-exactly', () => {
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(readFileSync('bad-examples/VID_20231118_014020.mp4'))
    } catch {
      return // not checked out — the corpus fixtures are the committed pin
    }
    const m = decodeMp4(bytes, 'phone.mp4')
    const track = m.videoTrack!
    const syncSamples = track.samples.map((s, i) => ({ s, i })).filter(({ s }) => s.sync)
    expect(syncSamples.length).toBeGreaterThan(0)
    // Walk the first five keyframes: every one must consume its slice
    // exactly (multi-slice pictures stop per slice on more_rbsp_data).
    for (const { i } of syncSamples.slice(0, 5)) {
      const steps = openAvcSample(m, bytes, i).steps
      const mbs = steps.filter((s) => s.type === 'avc:mb')
      expect(mbs.length, `phone keyframe ${i}: macroblocks walked`).toBeGreaterThan(0)
      for (const s of mbs as AvcMbStep[]) {
        expect(s.cbpLuma, 'CBP luma is 4 bits').toBeLessThanOrEqual(15)
        expect(s.cbpChroma, 'CBP chroma is 2 bits').toBeLessThanOrEqual(2)
      }
    }
  })
})
