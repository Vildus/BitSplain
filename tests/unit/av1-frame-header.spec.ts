/** AV1 uncompressed frame header and reduced still-picture sequence
 *  header regression tests. The literal frame header is checked against
 *  the values aomenc/ffmpeg report for the corpus keyframe. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { AV1_OBU, walkAv1Obus } from '@/lib/av1/obu'
import { parseAv1FrameHeader } from '@/lib/av1/frame-header'
import { findAv1SequenceHeader, parseAv1SequenceHeader } from '@/lib/av1/sequence-header'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'

const dir = ensureCorpus('av1-corpus', () => {
  runScript('make-av1-corpus.py')
})

function corpus(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

describe('AV1 frame header', () => {
  it('parses the keyframe literal header and its steps', () => {
    const bytes = corpus('av1-keyframe.webm')
    const model = decodeMkv(bytes, 'av1-keyframe.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_AV1')!
    const seq = findAv1SequenceHeader(bytes, track.av1C!.configObusStart, track.av1C!.configObusEnd)!.header
    const sample = track.samples[0]!
    const obus = walkAv1Obus(bytes, sample.byteStart, sample.byteStart + sample.size)
    const frame = obus.find((o) => o.type === AV1_OBU.FRAME)!
    const parsed = parseAv1FrameHeader(bytes, frame.payloadStart, frame.payloadEnd, seq)
    expect(parsed.header).toMatchObject({
      showExistingFrame: false,
      frameType: 'key',
      showFrame: true,
      frameWidth: 160,
      frameHeight: 120,
      headerBytes: 7,
      reducedTxSet: false,
    })
    expect(parsed.header.quant.baseQIdx).toBe(128)
    expect(parsed.header.tileInfo.tileCols).toBe(1)
    expect(parsed.header.tileInfo.tileRows).toBe(1)
    expect(parsed.header.txMode).toBe(2)
    expect(parsed.steps.length).toBeGreaterThan(10)
    for (const step of parsed.steps) {
      expect(stepDescription(step).length).toBeGreaterThan(0)
      expect(stepFields(step).length).toBeGreaterThan(0)
    }
  })

  it('reads seq_level_idx in a reduced still-picture header', () => {
    // aomenc v3.15.3, one 160x120 still frame: sequence OBU payload.
    const payload = Uint8Array.from([0x18, 0x1d, 0xa7, 0xfb, 0x80, 0x01])
    const parsed = parseAv1SequenceHeader(payload, 0, payload.length)
    expect(parsed.header).toMatchObject({
      stillPicture: true,
      reducedStillPictureHeader: true,
      maxFrameWidth: 160,
      maxFrameHeight: 120,
      seqLevelIdx: [0],
      use128x128Superblock: false,
      enableFilterIntra: false,
      enableCdef: false,
      enableRestoration: false,
    })
    for (const step of parsed.steps) {
      expect(stepDescription(step).length).toBeGreaterThan(0)
      expect(stepFields(step).length).toBeGreaterThan(0)
    }
  })
})
