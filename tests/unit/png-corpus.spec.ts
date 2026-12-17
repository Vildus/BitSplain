import { readFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodePngSteps } from '@/lib/png/decode-png'
import { replayOutput } from '@/lib/model'

import { ensureCorpus, runScript } from '../helpers/corpus'

// Self-generating: built under .corpus/ on the first run; a missing
// PIL fails loudly.
const corpusDir = ensureCorpus('png-corpus', () => runScript('make-png-corpus.py'))

function corpusFiles(): string[] {
  try {
    return readdirSync(corpusDir).filter((name) => name.endsWith('.png'))
  } catch {
    return []
  }
}

/**
 * PIL's pixel-level decode as ground truth (independent implementation).
 * 16-bit greyscale loads as mode I;16 with raw values — PIL's own RGBA
 * conversion clips rather than scales, so we apply the display scaling
 * (high byte, the same convention PIL uses for 16-bit truecolour) there.
 */
function pilPixels(path: string): { width: number; height: number; rgba: number[] } {
  const out = execFileSync(
    'python3',
    [
      '-c',
      `
from PIL import Image
import json, sys
img = Image.open("${path}")
if img.mode == "I;16" or img.mode == "I":
    # Scale the raw 16-bit values by taking the high byte (the same display
    # convention PIL itself uses for 16-bit truecolour).
    vals = [v >> 8 for v in img.getdata()]
    img = Image.new("RGBA", img.size)
    img.putdata([(v, v, v, 255) for v in vals])
else:
    img = img.convert("RGBA")
data = list(img.getdata())
rgba = [c for px in data[:99999] for c in px]
print(json.dumps({"width": img.width, "height": img.height, "rgba": rgba}))
`,
    ],
    { encoding: 'utf8', maxBuffer: 1 << 28 },
  )
  return JSON.parse(out)
}

describe('PNG corpus round-trips (PIL as the pixel oracle)', () => {
  const files = corpusFiles()

  it('has a corpus to test against', () => {
    expect(files.length).toBeGreaterThan(30)
  })

  for (const name of files) {
    it(`decodes ${name}`, () => {
      const path = join(corpusDir, name)
      const bytes = new Uint8Array(readFileSync(path))
      const steps = [...decodePngSteps(bytes)]
      const error = steps.find((s) => s.type === 'decode:error')
      expect(error, `${name} error step`).toBeUndefined()

      // Drive the generator to its result.
      const result = runToResult(bytes)
      expect(result.info.width).toBeGreaterThan(0)

      const truth = pilPixels(path)
      expect(result.info.width, `${name} width`).toBe(truth.width)
      expect(result.info.height, `${name} height`).toBe(truth.height)

      // Byte-exact RGBA comparison (16-bit downsampled like PIL's convert).
      expect(result.pixels.length, `${name} pixel buffer`).toBe(truth.width * truth.height * 4)
      for (let i = 0; i < truth.rgba.length; i++) {
        expect(result.pixels[i], `${name} pixel ${i}`).toBe(truth.rgba[i])
      }

      // Chunk CRCs all verified.
      for (const chunk of result.chunks) {
        expect(chunk.crcOk, `${name} chunk ${chunk.type}`).toBe(true)
      }
      // Scanline steps tile the filtered stream exactly.
      const filtered = replayOutput(bytes, steps)
      let cursor = 0
      for (const scanline of result.scanlines) {
        expect(scanline.filteredStart, `${name} scanline tiling`).toBe(cursor)
        cursor = scanline.filteredEnd
      }
      expect(cursor, `${name} scanlines cover the stream`).toBe(filtered.length)
    })
  }
})

function runToResult(bytes: Uint8Array) {
  const gen = decodePngSteps(bytes)
  let next = gen.next()
  while (!next.done) next = gen.next()
  return next.value
}
