import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { openApngDefaultFrame, openApngFrame } from '@/lib/png/apng'
import { decodePng } from '@/lib/png/png-model'
import { replayOutput } from '@/lib/model'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'
import { ensureCorpus, runScript } from '../helpers/corpus'

// Self-generating: the APNGs are hand-crafted under .corpus/ on first run.
const corpusDir = ensureCorpus('apng-corpus', () => runScript('make-apng-corpus.py'))

function corpusFiles(): string[] {
  try {
    return readdirSync(corpusDir).filter((name) => name.endsWith('.png')).sort()
  } catch {
    return []
  }
}

/** ffmpeg is the independent APNG compositor oracle: one RGBA canvas per
 *  animation frame, in presentation order. Pillow's APNG alpha-over differs
 *  from the W3C non-premultiplied formula, so it is only the default-image
 *  oracle here. */
function ffmpegFrames(path: string): Buffer {
  return execFileSync(
    'ffmpeg',
    [
      '-hide_banner', '-loglevel', 'error', '-i', path,
      '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1',
    ],
    { maxBuffer: 1 << 28 },
  )
}

/** Pillow's IDAT/default-image pixels (seek 0 is the default image when
 *  the APNG's default_image flag is set). */
function pillowDefaultPixels(path: string): number[] {
  const out = execFileSync(
    'python3',
    [
      '-c',
      `
from PIL import Image
import json, sys
im = Image.open(sys.argv[1])
assert im.info.get("default_image"), "not a separate-default APNG"
im.seek(0)
print(json.dumps(list(im.convert("RGBA").getdata())))
`,
      path,
    ],
    { encoding: 'utf8', maxBuffer: 1 << 28 },
  )
  return JSON.parse(out).flat()
}

describe('APNG corpus (ffmpeg compositor + Pillow default-image oracle)', () => {
  const files = corpusFiles()

  it('has a corpus to test against', () => {
    expect(files.length).toBeGreaterThan(10)
  })

  for (const name of files) {
    it(`decodes ${name}`, () => {
      const path = join(corpusDir, name)
      const bytes = new Uint8Array(readFileSync(path))
      const model = decodePng(bytes, name)
      expect(model.error, `${name} error`).toBeUndefined()
      expect(model.apng).toBe(true)
      expect(model.animation, `${name} animation`).toBeDefined()
      const animation = model.animation!
      expect(animation.frames.length).toBe(animation.numFrames)

      // Every container step is described and has inspector rows.
      for (const step of model.steps) {
        expect(stepDescription(step), `${name}: ${step.type}`).not.toBe(step.type)
        expect(stepFields(step).length, `${name}: ${step.type} rows`).toBeGreaterThan(2)
      }

      const raw = ffmpegFrames(path)
      const frameBytes = model.info.width * model.info.height * 4
      expect(raw.length % frameBytes, `${name} frame byte length`).toBe(0)
      expect(raw.length / frameBytes, `${name} frame count`).toBe(animation.frames.length)

      for (let i = 0; i < animation.frames.length; i++) {
        const frame = openApngFrame(model, i)
        const truth = raw.subarray(i * frameBytes, (i + 1) * frameBytes)
        let mismatches = 0
        let first = -1
        for (let p = 0; p < truth.length; p++) {
          if (frame.canvasShown[p] !== truth[p]) {
            if (first < 0) first = p
            mismatches++
          }
        }
        if (mismatches > 0) {
          const px = Math.floor(first / 4) * 4
          console.log(
            `${name} frame ${i}: ${mismatches} mismatches at ${first}`,
            [...frame.canvasShown.subarray(px, px + 4)],
            [...truth.subarray(px, px + 4)],
          )
        }
        expect(mismatches, `${name} frame ${i} vs ffmpeg`).toBe(0)

        // The frame's step log rebuilds its filtered stream exactly.
        const replaySteps = frame.appended ? frame.steps : model.steps
        const replayed = replayOutput(bytes, replaySteps)
        expect(replayed.length, `${name} frame ${i} replay length`).toBe(frame.filtered.length)
        for (let p = 0; p < replayed.length; p++) {
          expect(replayed[p], `${name} frame ${i} filtered byte ${p}`).toBe(frame.filtered[p])
        }
        // Scanline steps tile the frame's filtered stream.
        let cursor = 0
        for (const scanline of frame.scanlines) {
          expect(scanline.filteredStart, `${name} frame ${i} scanline tiling`).toBe(cursor)
          cursor = scanline.filteredEnd
        }
        expect(cursor, `${name} frame ${i} scanlines cover the stream`).toBe(frame.filtered.length)

        const spans = animation.frames[i]!.dataParts.map((part) => [
          part.dataStart * 8,
          (part.dataStart + part.data.length) * 8,
        ])
        for (const step of frame.steps) {
          expect(stepDescription(step), `${name} frame ${i}: ${step.type}`).not.toBe(step.type)
          expect(stepFields(step).length, `${name} frame ${i}: ${step.type} rows`).toBeGreaterThan(2)
          if (step.type === 'png:scanline') {
            expect(
              spans.some(([start, end]) => step.bitStart >= start! && step.bitStart <= end!),
              `${name} frame ${i} scanline bit anchor`,
            ).toBe(true)
          }
        }
      }

      if (!animation.defaultImageIsFrame0) {
        const def = openApngDefaultFrame(model)
        const truth = pillowDefaultPixels(path)
        expect(def.rawPixels.length).toBe(truth.length)
        for (let p = 0; p < truth.length; p++) {
          expect(def.rawPixels[p], `${name} default pixel ${p}`).toBe(truth[p])
        }
      }
    })
  }
})