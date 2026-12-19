import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decodeMp4, openAvcSample } from '@/lib/mp4/mp4-model'
import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

describe('the IDR slice header (dec_ref_pic_marking regression)', () => {
  it("every fixture's slice quantizer is in range (0-51) — the marking bits are parsed", () => {
    // The bug: dec_ref_pic_marking (always present in IDR slices —
    // nal_ref_idc != 0) was never parsed, so every field after
    // idr_pic_id read misaligned garbage (a real phone file parsed
    // slice_qp_delta = -89, an impossible QP).
    for (const name of ['baseline-cavlc', 'main-cavlc', 'high-cavlc', 'fragmented', 'multi-keyframe', 'with-audio']) {
      const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
      const m = decodeMp4(bytes, `${name}.mp4`)
      const track = m.videoTrack!
      const pps = track.avcC!.parsedPps[0]!
      const idx = track.samples.findIndex((s) => s.sync)
      const steps = openAvcSample(m, bytes, idx).steps
      const fields = steps.filter((s) => s.type === 'avc:field') as unknown as { field: string; value: number }[]
      // The two dec_ref_pic_marking fields are present.
      const names = fields.map((f) => f.field)
      expect(names, `${name}: the marking fields`).toContain('no_output_of_prior_pics_flag')
      expect(names).toContain('long_term_reference_flag')
      // The quantizer lands in the legal range.
      const qpDelta = fields.find((f) => f.field === 'slice_qp_delta')!.value
      const qp = pps.picInitQpMinus26 + 26 + qpDelta
      expect(qp, `${name}: QpY`).toBeGreaterThanOrEqual(0)
      expect(qp, `${name}: QpY`).toBeLessThanOrEqual(51)
      // And the deblock idc is a legal value (0-2).
      const deblock = fields.find((f) => f.field === 'disable_deblocking_filter_idc')
      if (deblock) expect(deblock.value).toBeLessThanOrEqual(2)
    }
  })
})

it('the phone file: the marking bits fix the quantizer (was −89, now in range)', () => {
  // The real-world regression file (bad-examples, gitignored — skip
  // silently when absent; the corpus test above is the committed pin).
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(readFileSync('bad-examples/VID_20231118_014020.mp4'))
  } catch {
    return
  }
  const m = decodeMp4(bytes, 'phone.mp4')
  const steps = openAvcSample(m, bytes, 0).steps
  const fields = steps.filter((s) => s.type === 'avc:field') as unknown as { field: string; value: number }[]
  const qpDelta = fields.find((f) => f.field === 'slice_qp_delta')!.value
  const pps = m.videoTrack!.avcC!.parsedPps[0]!
  const qp = pps.picInitQpMinus26 + 26 + qpDelta
  expect(qp).toBeGreaterThanOrEqual(0)
  expect(qp).toBeLessThanOrEqual(51)
  // The specific values the fixed parse produces (verified by manual
  // re-derivation of the bitstream).
  expect(qpDelta).toBe(22)
  expect(fields.find((f) => f.field === 'no_output_of_prior_pics_flag')!.value).toBe(0)
  expect(fields.find((f) => f.field === 'long_term_reference_flag')!.value).toBe(0)
})
