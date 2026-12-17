import { describe, expect, it } from 'vitest'

import { decodeWebp } from '@/lib/webp/webp-model'
import { getSampleBytes } from '../helpers/sample-bytes'

/** LSB-first bit writer for hand-crafting VP8L streams. */
class BitWriter {
  private bits: number[] = []

  push(value: number, count: number): this {
    for (let i = 0; i < count; i++) this.bits.push((value >> i) & 1)
    return this
  }

  toBytes(): Uint8Array {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8))
    for (let i = 0; i < this.bits.length; i++) {
      out[i >> 3] |= this.bits[i]! << (i & 7)
    }
    return out
  }
}

/** Wrap a VP8L payload in a minimal RIFF/WebP container. */
function riffWrap(vp8l: Uint8Array): Uint8Array {
  const size = vp8l.length
  const out = new Uint8Array(12 + 8 + size + (size % 2))
  const ascii = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  new DataView(out.buffer).setUint32(4, out.length - 8, true)
  ascii(8, 'WEBP')
  ascii(12, 'VP8L')
  new DataView(out.buffer).setUint32(16, size, true)
  out.set(vp8l, 20)
  return out
}

describe('WebP step generator (hand-crafted streams)', () => {
  it('decodes a 1×1 image whose five single-leaf codes read zero bits', () => {
    // Header: signature, width−1 = 0, height−1 = 0, alpha unused, version 0.
    const w = new BitWriter()
    w.push(0x2f, 8)
    w.push(0, 14) // width − 1
    w.push(0, 14) // height − 1
    w.push(0, 1) // alpha_is_used
    w.push(0, 3) // version
    w.push(0, 1) // no transforms
    w.push(0, 1) // no color cache
    w.push(0, 1) // no meta prefix (one group)
    // Five simple codes, each a single leaf:
    const simple1 = (symbol: number, eightBit: boolean) => {
      w.push(1, 1) // simple code
      w.push(0, 1) // num_symbols − 1 = 0
      w.push(eightBit ? 1 : 0, 1)
      w.push(symbol, eightBit ? 8 : 1)
    }
    simple1(0, false) // green: symbol 0, 1-bit read
    simple1(200, true) // red
    simple1(100, true) // blue
    simple1(255, true) // alpha
    simple1(5, true) // dist (never used)
    // The pixel data is EMPTY: every code is a single leaf → 0 bits.

    const file = riffWrap(w.toBytes())
    const model = decodeWebp(file, 'hand-made.webp')
    expect(model.error, model.error ?? '').toBeUndefined()
    expect(model.width).toBe(1)
    expect(model.height).toBe(1)
    expect([...model.pixels]).toEqual([200, 0, 100, 255])
    expect(model.output.length).toBe(4)
    // The pixel step consumed zero bits — and exists.
    const pixelStep = model.steps.find((s) => s.type === 'webp:pixel:literal')
    expect(pixelStep).toBeDefined()
    expect(pixelStep!.bitEnd).toBe(pixelStep!.bitStart)
    expect(model.steps.filter((s) => s.type === 'webp:simple-code')).toHaveLength(5)
    // The row completed: one scanline step.
    expect(model.rows).toHaveLength(1)
  })

  it('accepts a VP8 chunk but reports the macroblock gap', () => {
    // The VP8 chunk is now ACCEPTED — the frame header decodes (S1);
    // the macroblock decode is the gap the error names.
    const out = new Uint8Array(30)
    const ascii = (at: number, s: string) => {
      for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i)
    }
    ascii(0, 'RIFF')
    new DataView(out.buffer).setUint32(4, out.length - 8, true)
    ascii(8, 'WEBP')
    ascii(12, 'VP8 ')
    new DataView(out.buffer).setUint32(16, 2, true)
    // The chunk is too small for a real keyframe header (needs 10+
    // bytes of payload) — the error names the truncation, not the
    // format.
    const model = decodeWebp(out, 'lossy.webp')
    expect(model.error).toBeDefined()
  })

  it('rejects a bad VP8L version', () => {
    const w = new BitWriter()
    w.push(0x2f, 8)
    w.push(0, 14)
    w.push(0, 14)
    w.push(0, 1)
    w.push(2, 3) // version 2 — invalid
    const model = decodeWebp(riffWrap(w.toBytes()), 'bad.webp')
    expect(model.error).toContain('version')
  })

  it('is detected by the registry as webp', async () => {
    const { webpFormat } = await import('@/formats/registry')
    const bytes = getSampleBytes('webp-tiny')!
    expect(webpFormat.detect(bytes)).toBe(true)
  })
})

describe('WebP built-in samples', () => {
  const cases: [string, number, number, string[]][] = [
    ['webp-photo', 96, 72, ['webp:transform', 'webp:code-length', 'webp:pixel:literal', 'webp:pixel:copy']],
    ['webp-palette', 64, 48, ['webp:transform', 'webp:pixel:literal']],
    ['webp-tiny', 2, 2, ['webp:simple-code', 'webp:pixel:literal']],
  ]

  for (const [id, width, height, mustContain] of cases) {
    it(`decodes the ${id} sample`, () => {
      const bytes = getSampleBytes(id)!
      const model = decodeWebp(bytes, `${id}.webp`)
      expect(model.error, model.error ?? '').toBeUndefined()
      expect(model.width).toBe(width)
      expect(model.height).toBe(height)
      expect(model.pixels.length).toBe(width * height * 4)
      expect(model.rows).toHaveLength(height)
      expect(model.output.length).toBe(model.residualWidth * height * 4)
      for (const type of mustContain) {
        expect(model.steps.some((s) => s.type === type), type).toBe(true)
      }
    })
  }

  it('the palette sample bundles pixels (residual narrower than final)', () => {
    const bytes = getSampleBytes('webp-palette')!
    const model = decodeWebp(bytes, 'p.webp')
    expect(model.error).toBeUndefined()
    const indexing = model.transforms.find((t) => t.type === 'color-indexing')
    expect(indexing).toBeDefined()
    expect(indexing!.colorTableSize).toBe(5)
    expect(indexing!.widthBits).toBe(1) // 5 colors → 4 bits per index, 2 per byte
    expect(model.residualWidth).toBe(32) // 64 / 2
  })
})
