/**
 * direct_8x8_inference_flag = 0 (temporal direct, per-4×4 motion):
 * x264 always writes the flag as 1, so the corpus generator flips
 * that one SPS bit in a temporal-direct Main-profile MP4 and ffmpeg
 * decodes the patched file as the oracle. Every frame must match
 * libavcodec's YUV byte-for-byte, and the fixture must really contain
 * 4×4 direct partitions (not just pass through the 8×8 path).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4, openAvcSample } from '@/lib/mp4/mp4-model'

const dir = ensureCorpus('avc-direct4x4-corpus', () => {
  runScript('make-avc-direct4x4-corpus.py')
})

describe('AVC temporal direct with direct_8x8_inference_flag = 0', () => {
  it('decodes every frame byte-exact against ffmpeg, with real 4×4 direct partitions', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'direct4x4.mp4')))
    const model = decodeMp4(bytes, 'direct4x4.mp4')
    const track = model.videoTrack!
    expect(track.avcC!.parsedSps[0]!.direct8x8Inference).toBe(false)

    const oracle = readFileSync(join(dir, 'direct4x4.yuv'))
    const w = 128
    const h = 96
    const frameSize = (w * h * 3) / 2
    let direct4x4 = 0
    let direct4x4In8x8 = 0
    for (let display = 0; display < track.presentationOrder.length; display++) {
      const sampleIndex = track.presentationOrder[display]!
      const opened = openAvcSample(model, bytes, sampleIndex)
      for (const mb of opened.frame.modes) {
        if (mb.inter?.partitions.some((p) => p.direct && p.w4 === 1 && p.h4 === 1)) {
          direct4x4++
          if (mb.inter.partition === '8x8') direct4x4In8x8++
        }
      }
      const f = opened.frame.frameFiltered
      const base = display * frameSize
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          expect(f.y[y * w + x], `sample ${sampleIndex} display ${display} Y ${x},${y}`)
            .toBe(oracle[base + y * w + x])
        }
      }
      const cbase = base + w * h
      for (let y = 0; y < h / 2; y++) {
        for (let x = 0; x < w / 2; x++) {
          expect(f.cb[y * (w / 2) + x], `sample ${sampleIndex} display ${display} Cb ${x},${y}`)
            .toBe(oracle[cbase + y * (w / 2) + x])
          expect(f.cr[y * (w / 2) + x], `sample ${sampleIndex} display ${display} Cr ${x},${y}`)
            .toBe(oracle[cbase + (w / 2) * (h / 2) + y * (w / 2) + x])
        }
      }
    }
    expect(direct4x4).toBeGreaterThan(0)
    expect(direct4x4In8x8).toBeGreaterThan(0)
  })
})