import { describe, expect, it } from 'vitest'

import { decodeGifLzw, encodeGifLzw } from '@/lib/gif/lzw'
import { compositeGifFrame } from '@/lib/gif/composite'

function roundTrip(pixels: number[], minCodeSize: number, clearEvery?: number): boolean {
  const encoded = encodeGifLzw(Uint8Array.from(pixels), minCodeSize, clearEvery)
  const out: number[] = []
  for (const code of decodeGifLzw(encoded, minCodeSize, pixels.length)) {
    if (code.kind === 'code') out.push(...code.pixels)
  }
  return out.length === pixels.length && out.every((v, i) => v === pixels[i])
}

/** Decode with the code trajectory recorded, for width-growth assertions. */
function trajectory(pixels: number[], minCodeSize: number) {
  const encoded = encodeGifLzw(Uint8Array.from(pixels), minCodeSize)
  const widths: { code: number; width: number; entry: number | null }[] = []
  const out: number[] = []
  for (const code of decodeGifLzw(encoded, minCodeSize, pixels.length)) {
    if (code.kind === 'code') {
      out.push(...code.pixels)
      widths.push({ code: code.code, width: code.width, entry: code.entry?.code ?? null })
    }
  }
  return { ok: out.every((v, i) => v === pixels[i]), widths }
}

describe('GIF LZW', () => {
  it('round-trips text-like data at code size 8', () => {
    expect(roundTrip([...Buffer.from('hello world, hello world, hello')], 8)).toBe(true)
  })

  it('round-trips a two-symbol alphabet at the minimum code size 2', () => {
    expect(
      roundTrip([1, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0], 2),
    ).toBe(true)
  })

  it('round-trips with forced mid-stream clears (the deferred-clear quirk)', () => {
    expect(roundTrip([1, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0], 2, 3)).toBe(
      true,
    )
    expect(roundTrip([...Buffer.from('abcabcabcabcabcabcabc')], 8, 5)).toBe(true)
  })

  it('round-trips the KwKwK self-reference case', () => {
    // 'ababab...' makes the decoder receive the entry being defined.
    expect(roundTrip([3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1], 2)).toBe(true)
  })

  it('round-trips long chains (runs), exercising expansion-buffer growth', () => {
    expect(roundTrip(Array.from({ length: 20000 }, (_, i) => i % 4), 2)).toBe(true)
  })

  it('round-trips dictionary-ceiling pressure (clears only at 4096)', () => {
    const pixels = Array.from({ length: 200000 }, (_, i) => (i * 7919) % 256)
    const encoded = encodeGifLzw(Uint8Array.from(pixels), 8)
    let clears = 0
    let maxCode = 0
    const out: number[] = []
    for (const code of decodeGifLzw(encoded, 8, pixels.length)) {
      if (code.kind === 'clear') clears++
      if (code.kind === 'code') {
        out.push(...code.pixels)
        maxCode = Math.max(maxCode, code.code)
      }
    }
    expect(out.every((v, i) => v === pixels[i])).toBe(true)
    expect(clears).toBeGreaterThan(0)
    expect(maxCode).toBeLessThan(4096)
  })

  it('grows the code width at the encoder-verified boundary (the classic asymmetry)', () => {
    // A stream long enough to grow 3→4 bits. The switch point is where
    // PIL's encoder switches — verified byte-identical during
    // development; here we assert the growth happens and decoding
    // follows it exactly.
    const pixels = Array.from({ length: 40 }, (_, i) => (i * 7) % 4)
    const { ok, widths } = trajectory(pixels, 2)
    expect(ok).toBe(true)
    const widthSet = new Set(widths.map((w) => w.width))
    expect(widthSet.has(3)).toBe(true)
    expect(widthSet.has(4)).toBe(true)
    // Widths are non-decreasing.
    for (let i = 1; i < widths.length; i++) {
      expect(widths[i]!.width).toBeGreaterThanOrEqual(widths[i - 1]!.width)
    }
  })

  it('tracks dictionary entries as prefix + suffix pairs', () => {
    const pixels = [5, 6, 5, 6, 7, 5, 6, 5, 6]
    const encoded = encodeGifLzw(Uint8Array.from(pixels), 8)
    const entries: { code: number; prefix: number; suffix: number }[] = []
    for (const code of decodeGifLzw(encoded, 8, pixels.length)) {
      if (code.entry) entries.push(code.entry)
    }
    // Entry 258 = "56" (prefix 5, suffix 6), entry 259 = "65"…
    expect(entries.length).toBeGreaterThan(2)
    expect(entries[0]!.code).toBe(258)
    expect(entries[0]!.prefix).toBe(5)
    expect(entries[0]!.suffix).toBe(6)
    expect(entries[1]!.code).toBe(259)
    expect(entries[1]!.prefix).toBe(6)
    expect(entries[1]!.suffix).toBe(5)
  })

  it('rejects codes beyond the dictionary', () => {
    // minCodeSize 8: clear=256, eod=257, first entry=258. A code 300 in
    // the second position (width 9) is invalid: only 258 could be legal
    // (KwKwK), 300 cannot.
    const bits: number[] = []
    const push = (code: number, width: number) => {
      let buf = 0
      let n = 0
      for (let i = 0; i < width; i++) {
        buf |= ((code >>> i) & 1) << n
        n++
      }
      for (let i = 0; i < width; i++) bits.push((buf >>> i) & 1)
    }
    push(256, 9) // clear
    push(5, 9) // literal
    push(300, 9) // invalid: beyond nextCode (259)
    const payload = new Uint8Array(Math.ceil(bits.length / 8))
    for (let i = 0; i < bits.length; i++) {
      payload[i >>> 3] |= bits[i]! << (i & 7)
    }
    expect(() => [...decodeGifLzw(payload, 8, 100)]).toThrow(/exceeds the dictionary/)
  })

  it('rejects invalid minimum code sizes', () => {
    expect(() => [...decodeGifLzw(new Uint8Array(4), 1, 10)]).toThrow(/minimum code size/)
    expect(() => [...decodeGifLzw(new Uint8Array(4), 9, 10)]).toThrow(/minimum code size/)
  })
})

describe('GIF frame compositing', () => {
  const palette = new Uint8Array([10, 20, 30, 100, 110, 120, 200, 210, 220])

  function canvas(fill: [number, number, number, number], w = 4, h = 4): Uint8Array {
    const out = new Uint8Array(w * h * 4)
    for (let at = 0; at < out.length; at += 4) out.set(fill, at)
    return out
  }

  it('draws opaque pixels and keeps the canvas elsewhere', () => {
    const result = compositeGifFrame({
      canvasBefore: canvas([0, 0, 0, 255]),
      screenWidth: 4,
      screenHeight: 4,
      left: 1,
      top: 1,
      width: 2,
      height: 2,
      indices: Uint8Array.from([1, 2, 0, 1]),
      palette,
      transparentIndex: null,
      disposal: 0,
      backgroundIndex: 0,
      firstTransparentIndex: null,
      isFirstFrame: false,
    })
    const at = (x: number, y: number) => Array.from(result.shown.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4))
    expect(at(0, 0)).toEqual([0, 0, 0, 255])
    expect(at(1, 1)).toEqual([100, 110, 120, 255])
    // The last frame index (1) lands at (2,2).
    expect(at(2, 2)).toEqual([100, 110, 120, 255])
    expect(at(2, 1)).toEqual([200, 210, 220, 255]) // index 2
    expect(at(1, 2)).toEqual([10, 20, 30, 255]) // index 0
    // Disposal 0 keeps everything.
    expect(result.after).toBe(result.shown)
  })

  it('later frames skip transparent pixels (the alpha-mask paste)', () => {
    const result = compositeGifFrame({
      canvasBefore: canvas([100, 110, 120, 255]),
      screenWidth: 2,
      screenHeight: 2,
      left: 0,
      top: 0,
      width: 2,
      height: 2,
      indices: Uint8Array.from([0, 2, 2, 0]),
      palette,
      transparentIndex: 0,
      disposal: 0,
      backgroundIndex: 0,
      firstTransparentIndex: null,
      isFirstFrame: false,
    })
    // Transparent pixels keep the canvas below (cornles), opaque
    // middle pixels (index 2) overwrite.
    expect(Array.from(result.shown.subarray(0, 4))).toEqual([100, 110, 120, 255])
    expect(Array.from(result.shown.subarray(4, 8))).toEqual([200, 210, 220, 255])
    expect(Array.from(result.shown.subarray(8, 12))).toEqual([200, 210, 220, 255])
    expect(Array.from(result.shown.subarray(12, 16))).toEqual([100, 110, 120, 255])
  })

  it('the first frame writes transparent pixels at alpha 0', () => {
    const result = compositeGifFrame({
      canvasBefore: canvas([100, 110, 120, 255]),
      screenWidth: 2,
      screenHeight: 2,
      left: 0,
      top: 0,
      width: 2,
      height: 2,
      indices: Uint8Array.from([0, 1, 1, 0]),
      palette,
      transparentIndex: 0,
      disposal: 0,
      backgroundIndex: 0,
      firstTransparentIndex: 0,
      isFirstFrame: true,
    })
    expect(Array.from(result.shown.subarray(0, 4))).toEqual([10, 20, 30, 0])
  })

  it('disposal 2 prefers transparency, then the background color', () => {
    const base = {
      canvasBefore: canvas([100, 110, 120, 255]),
      screenWidth: 2,
      screenHeight: 2,
      left: 0,
      top: 0,
      width: 2,
      height: 2,
      indices: Uint8Array.from([1, 1, 1, 1]),
      palette,
      transparentIndex: null,
      disposal: 2,
      isFirstFrame: false,
    }
    // No transparency anywhere → background color, opaque.
    const bg = compositeGifFrame({ ...base, backgroundIndex: 2, firstTransparentIndex: null })
    expect(Array.from(bg.after.subarray(0, 4))).toEqual([200, 210, 220, 255])
    // A first-frame transparency → alpha 0.
    const transparent = compositeGifFrame({
      ...base,
      backgroundIndex: 2,
      firstTransparentIndex: 1,
    })
    expect(Array.from(transparent.after.subarray(0, 4))).toEqual([100, 110, 120, 0])
  })

  it('disposal 3 restores the canvas before the frame', () => {
    const result = compositeGifFrame({
      canvasBefore: canvas([100, 110, 120, 255]),
      screenWidth: 2,
      screenHeight: 2,
      left: 0,
      top: 0,
      width: 2,
      height: 2,
      indices: Uint8Array.from([2, 2, 2, 2]),
      palette,
      transparentIndex: null,
      disposal: 3,
      backgroundIndex: 0,
      firstTransparentIndex: null,
      isFirstFrame: false,
    })
    // Shown has the frame; after reverts.
    expect(Array.from(result.shown.subarray(0, 4))).toEqual([200, 210, 220, 255])
    expect(Array.from(result.after.subarray(0, 4))).toEqual([100, 110, 120, 255])
  })

  it('clips frames that extend past the screen edge', () => {
    const result = compositeGifFrame({
      canvasBefore: canvas([0, 0, 0, 255], 4, 4),
      screenWidth: 4,
      screenHeight: 4,
      left: 2,
      top: 2,
      width: 4,
      height: 4, // extends to (6,6) — off screen
      indices: new Uint8Array(16).fill(1),
      palette,
      transparentIndex: null,
      disposal: 0,
      backgroundIndex: 0,
      firstTransparentIndex: null,
      isFirstFrame: false,
    })
    expect(Array.from(result.shown.subarray((2 * 4 + 2) * 4, (2 * 4 + 2) * 4 + 4))).toEqual([
      100, 110, 120, 255,
    ])
    expect(Array.from(result.shown.subarray(0, 4))).toEqual([0, 0, 0, 255])
  })
})
