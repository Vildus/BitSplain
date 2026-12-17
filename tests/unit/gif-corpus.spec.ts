import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corpusPath } from '../helpers/corpus'

import { decodeGif, openGifFrame } from '@/lib/gif/gif-model'
import { writeGif } from '@/lib/gif/gif-writer'
import { interlaceDest, interlaceSource } from '@/lib/gif/interlace'

/**
 * Oracle-verified corpus: fixtures generated here — some with the
 * reference PIL encoder, some hand-crafted with our writer (which PIL
 * then reads back, a mutual oracle) — decoded frame by frame with
 * pixel-exact RGBA comparison of the composited canvas.
 */

const corpusDir = corpusPath('gif-corpus')

function palette(n: number): Uint8Array {
  const p = new Uint8Array(n * 3)
  for (let i = 0; i < n; i++) {
    p[i * 3] = (i * 37) % 256
    p[i * 3 + 1] = (i * 89) % 256
    p[i * 3 + 2] = (i * 151) % 256
  }
  return p
}

function lcgPixels(length: number, seed: number, colors: number): Uint8Array {
  let state = seed
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    out[i] = (state >>> 16) % colors
  }
  return out
}

interface Fixture {
  name: string
  bytes: () => Uint8Array
}

const fixtures: Fixture[] = []

{
  mkdirSync(corpusDir, { recursive: true })

  // ---- PIL-generated fixtures (the reference encoder) ----
  const pilScript = join(corpusDir, 'make.py')
  writeFileSync(
    pilScript,
    `
from PIL import Image, ImageDraw

def palette_list(n):
    p = []
    for i in range(n):
        p += [(i * 37) % 256, (i * 89) % 256, (i * 151) % 256]
    return p

# 1. Static gradient.
img = Image.new('P', (24, 18))
img.putdata([(i * 7 + j * 3) % 32 for j in range(18) for i in range(24)])
img.putpalette(palette_list(32) + [0] * (768 - 96))
img.save('${corpusDir}/pil-static.gif')

# 2. Animated: three full-canvas frames, do-not-dispose accumulation.
frames = []
for f in range(3):
    im = Image.new('P', (20, 15))
    im.putdata([(f * 11 + i * 5) % 16 for i in range(300)])
    im.putpalette(palette_list(16) + [0] * (768 - 48))
    frames.append(im)
frames[0].save('${corpusDir}/pil-animated.gif', save_all=True, append_images=frames[1:], duration=100, loop=0)

# 3. Animated with transparency + partial frames (default disposal).
frames = []
for f in range(3):
    im = Image.new('P', (16, 16))
    im.putdata([(f + i) % 4 if i % 3 else 3 for i in range(256)])
    im.putpalette(palette_list(4) + [0] * (768 - 12))
    frames.append(im)
frames[0].save('${corpusDir}/pil-transparent.gif', save_all=True, append_images=frames[1:], duration=50, loop=0, transparency=3, disposal=2)
`,
  )
  execFileSync('python3', [pilScript])

  // ---- hand-crafted fixtures (our writer; PIL reads them back) ----
  const pal16 = palette(16)
  const pal4 = palette(4)

  const files: Record<string, Uint8Array> = {
    static: writeGif([{ pixels: lcgPixels(24 * 18, 42, 16), width: 24, height: 18 }], pal16),
    interlaced: writeGif(
      [{ pixels: lcgPixels(32 * 24, 7, 16), width: 32, height: 24, interlaced: true }],
      pal16,
    ),
    'local-table': writeGif(
      [
        {
          pixels: lcgPixels(16 * 16, 5, 4),
          width: 16,
          height: 16,
          palette: pal4,
        },
      ],
      pal16,
    ),
    'two-symbol': writeGif(
      [{ pixels: Uint8Array.from([1, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 1, 1, 0]), width: 6, height: 4 }],
      palette(2),
    ),
    animated: writeGif(
      [
        { pixels: new Uint8Array(20 * 10).fill(1), width: 20, height: 10, disposal: 1, delayCs: 20 },
        { pixels: lcgPixels(10 * 6, 9, 4), width: 10, height: 6, left: 5, top: 2, disposal: 1, delayCs: 20 },
        { pixels: lcgPixels(10 * 6, 11, 4), width: 10, height: 6, left: 5, top: 2, disposal: 1, delayCs: 20 },
      ],
      pal4,
      { loopCount: 0 },
    ),
    'restore-background': writeGif(
      [
        { pixels: new Uint8Array(12 * 12).fill(1), width: 12, height: 12, disposal: 1, delayCs: 10 },
        { pixels: lcgPixels(6 * 6, 3, 4), width: 6, height: 6, left: 3, top: 3, disposal: 2, delayCs: 10 },
        { pixels: new Uint8Array(6 * 6).fill(2), width: 6, height: 6, left: 0, top: 0, delayCs: 10 },
      ],
      pal4,
    ),
    'restore-previous': writeGif(
      [
        { pixels: new Uint8Array(12 * 12).fill(1), width: 12, height: 12, disposal: 1, delayCs: 10 },
        { pixels: lcgPixels(6 * 6, 4, 4), width: 6, height: 6, left: 3, top: 3, disposal: 3, delayCs: 10 },
        { pixels: new Uint8Array(6 * 6).fill(3), width: 6, height: 6, left: 6, top: 6, delayCs: 10 },
      ],
      pal4,
    ),
    transparency: writeGif(
      [
        { pixels: new Uint8Array(10 * 10).fill(1), width: 10, height: 10, disposal: 1, delayCs: 10 },
        {
          pixels: Uint8Array.from(lcgPixels(5 * 5, 8, 4)),
          width: 5,
          height: 5,
          left: 2,
          top: 2,
          transparentIndex: 0,
          delayCs: 10,
        },
      ],
      pal4,
    ),
    'clears-mid-stream': writeGif(
      [{ pixels: lcgPixels(40 * 30, 13, 16), width: 40, height: 30, clearEvery: 200 }],
      pal16,
    ),
    'clears-aggressive': writeGif(
      [{ pixels: lcgPixels(30 * 20, 21, 16), width: 30, height: 20, clearEvery: 3 }],
      pal16,
    ),
    'partial-frame': writeGif(
      [
        { pixels: new Uint8Array(8 * 8).fill(1), width: 8, height: 8, left: 2, top: 2 },
        // A second partial frame elsewhere — the background shows around both.
        { pixels: lcgPixels(6 * 6, 15, 4), width: 6, height: 6, left: 4, top: 4 },
      ],
      pal4,
      { screenWidth: 12, screenHeight: 12, backgroundIndex: 2 },
    ),
  }

  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(corpusDir, `w-${name}.gif`), bytes)
  }

  const pil: Record<string, () => Uint8Array> = {
    'pil-static': () => new Uint8Array(readFileSync(join(corpusDir, 'pil-static.gif'))),
    'pil-animated': () => new Uint8Array(readFileSync(join(corpusDir, 'pil-animated.gif'))),
    'pil-transparent': () => new Uint8Array(readFileSync(join(corpusDir, 'pil-transparent.gif'))),
  }
  for (const [name, make] of Object.entries(pil)) {
    fixtures.push({ name, bytes: make })
  }
  for (const name of Object.keys(files)) {
    fixtures.push({ name, bytes: () => new Uint8Array(readFileSync(join(corpusDir, `w-${name}.gif`))) })
  }
}

describe('GIF PIL oracle', () => {
  it('has fixtures', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(14)
  })

  for (const fixture of fixtures) {
    it(`decodes ${fixture.name} frame-by-frame, pixel-exact vs PIL`, () => {
      const path = join(corpusDir, `${fixture.name.startsWith('pil-') ? '' : 'w-'}${fixture.name}.gif`)
      // PIL reads every frame as RGBA.
      const script = `
from PIL import Image
import json
im = Image.open('${path}')
out = []
for i in range(im.n_frames):
    im.seek(i)
    im.load()
    rgba = im.convert('RGBA').tobytes()
    out.append(rgba.hex())
print(json.dumps(out))
`
      const pilFrames = JSON.parse(execFileSync('python3', ['-c', script]).toString()) as string[]

      const model = decodeGif(fixture.bytes(), `${fixture.name}.gif`)
      expect(model.error, `${fixture.name} container`).toBeUndefined()
      expect(model.container.frames.length, `${fixture.name} frame count`).toBe(pilFrames.length)

      for (let i = 0; i < pilFrames.length; i++) {
        const frame = openGifFrame(model, i)
        expect(frame, `${fixture.name} frame ${i}`).not.toBeNull()
        if (!frame) continue
        // Frames must open in ANY order (compositing walks the chain).
        const expected = Uint8Array.from(Buffer.from(pilFrames[i]!, 'hex'))
        // PIL's seek(n) + convert('RGBA') composites like we do;
        // transparent canvas regions are (0,0,0,0) in both.
        const shown = frame.canvasShown
        expect(shown.length, `${fixture.name} frame ${i} canvas size`).toBe(expected.length)
        let diff = -1
        for (let at = 0; at < expected.length; at += 4) {
          if (shown[at] !== expected[at] || shown[at + 1] !== expected[at + 1] || shown[at + 2] !== expected[at + 2] || shown[at + 3] !== expected[at + 3]) {
            diff = at
            break
          }
        }
        if (diff >= 0) {
          const p = diff / 4
          throw new Error(
            `${fixture.name} frame ${i}: pixel ${p} (row ${Math.floor(p / model.container.width)}, col ${p % model.container.width}): ` +
              `ours rgba(${shown.slice(diff, diff + 4)}) != PIL rgba(${expected.slice(diff, diff + 4)})`,
          )
        }
      }
    })
  }

  it('frames open out of order (cache + compositing chain)', () => {
    const path = join(corpusDir, 'w-animated.gif')
    const model = decodeGif(new Uint8Array(readFileSync(path)), 'animated.gif')
    const frame2 = openGifFrame(model, 2)!
    expect(frame2.index).toBe(2)
    // Opening 0 afterwards still works (cached ancestors get evicted fine).
    const frame0 = openGifFrame(model, 0)!
    expect(frame0.index).toBe(0)
    expect(model.frames.size).toBeLessThanOrEqual(8)
  })

  it('rejects a truncated sub-block chain', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'w-static.gif')))
    const truncated = bytes.subarray(0, bytes.length - 3)
    const model = decodeGif(truncated, 'truncated.gif')
    expect(model.error).toBeTruthy()
  })

  it('rejects a corrupted LZW payload', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'w-static.gif')))
    // Flip a byte in the middle of the LZW payload.
    const corrupt = new Uint8Array(bytes)
    corrupt[Math.floor(corrupt.length / 2)]! ^= 0xff
    const model = decodeGif(corrupt, 'corrupt.gif')
    // The container may still parse; the frame decode must fail.
    let failed = false
    try {
      openGifFrame(model, 0)
    } catch {
      failed = true
    }
    expect(model.error !== undefined || failed).toBe(true)
  })
})

describe('interlace maps', () => {
  it('round-trips decode → raster positions for several sizes', () => {
    for (const [w, h] of [
      [1, 1],
      [5, 3],
      [16, 8],
      [64, 64],
      [33, 17],
    ]) {
      const dest = interlaceDest(w, h)
      const source = interlaceSource(w, h)
      expect(dest.length).toBe(w * h)
      expect(source.length).toBe(w * h)
      for (let p = 0; p < w * h; p++) {
        expect(source[dest[p]!]).toBe(p)
      }
      // Round-trip + the first decoded row is row 0.
      for (let p = 0; p < w * h; p++) {
        expect(source[dest[p]!]).toBe(p)
      }
      expect(Math.floor(dest[0]! / w)).toBe(0)
    }
  })

  it('matches the GIF spec pass structure for 64 rows', () => {
    const dest = interlaceDest(1, 64)
    const rows = Array.from(dest, (r) => r)
    const expectRows: number[] = []
    for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]] as const) {
      for (let row = start; row < 64; row += step) expectRows.push(row)
    }
    expect(rows).toEqual(expectRows)
  })
})
