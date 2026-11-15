import { describe, expect, it } from 'vitest'

import {
  GRID_THRESHOLD,
  byteCursor,
  clampPan,
  fitScale,
  fitViewport,
  gridVisible,
  highlightRects,
  imageToScreen,
  oneToOneViewport,
  pixelCursor,
  screenToImage,
  zoomAt,
  zoomStep,
} from '@/lib/png/canvas-math'

describe('canvas-math: zoom', () => {
  it('steps zoom by ×1.25 per notch, clamped', () => {
    expect(zoomStep(1, 1)).toBe(1.25)
    expect(zoomStep(1, -1)).toBeCloseTo(0.8)
    expect(zoomStep(64, 1)).toBe(64)
    expect(zoomStep(0.05, -1)).toBeCloseTo(0.05)
  })

  it('zoom-to-cursor keeps the image pixel under the pointer fixed', () => {
    const viewport = { offsetX: 100, offsetY: 50, zoom: 2 }
    const screenX = 180
    const screenY = 130
    const before = screenToImage(viewport, screenX, screenY)
    const after = zoomAt(viewport, screenX, screenY, 4)
    const image = screenToImage(after, screenX, screenY)
    expect(image.x).toBeCloseTo(before.x)
    expect(image.y).toBeCloseTo(before.y)
    expect(after.zoom).toBe(4)
    // Different cursor point moves the image accordingly.
    const corner = zoomAt(viewport, 0, 0, 8)
    expect(screenToImage(corner, 0, 0).x).toBeCloseTo(screenToImage(viewport, 0, 0).x)
  })

  it('zoom is clamped in zoomAt', () => {
    const viewport = { offsetX: 0, offsetY: 0, zoom: 1 }
    expect(zoomAt(viewport, 10, 10, 1000).zoom).toBe(64)
    expect(zoomAt(viewport, 10, 10, 0.0001).zoom).toBeCloseTo(0.05)
  })
})

describe('canvas-math: fit and transforms', () => {
  it('fitScale fits the larger dimension', () => {
    expect(fitScale(800, 600, 400, 300)).toBeCloseTo(2)
    expect(fitScale(800, 600, 1600, 300)).toBeCloseTo(0.5)
    expect(fitScale(100, 100, 0, 50)).toBe(1)
  })

  it('fitViewport centers the image', () => {
    const v = fitViewport(800, 600, 400, 300)
    expect(v.zoom).toBeCloseTo(2)
    expect(v.offsetX).toBe(0)
    expect(v.offsetY).toBe(0)
    const v2 = fitViewport(800, 600, 100, 50) // min(8, 12) — width-bound
    expect(v2.zoom).toBeCloseTo(8)
    expect(v2.offsetX).toBeCloseTo(0) // (800 - 100*8) / 2
    expect(v2.offsetY).toBeCloseTo(100) // (600 - 50*8) / 2
  })

  it('oneToOneViewport anchors top-left with an inset', () => {
    const v = oneToOneViewport()
    expect(v.zoom).toBe(1)
    expect(v.offsetX).toBe(16)
    expect(v.offsetY).toBe(16)
  })

  it('screen↔image round-trips', () => {
    const viewport = { offsetX: 33.5, offsetY: -12.25, zoom: 3.5 }
    const img = screenToImage(viewport, 200, 100)
    const back = imageToScreen(viewport, img.x, img.y)
    expect(back.x).toBeCloseTo(200)
    expect(back.y).toBeCloseTo(100)
  })

  it('gridVisible follows the threshold', () => {
    expect(gridVisible(GRID_THRESHOLD)).toBe(true)
    expect(gridVisible(GRID_THRESHOLD - 0.1)).toBe(false)
    expect(gridVisible(64)).toBe(true)
  })
})

describe('canvas-math: pan clamping', () => {
  it('centers images smaller than the container', () => {
    const clamped = clampPan({ offsetX: -500, offsetY: 999, zoom: 2 }, 800, 600, 100, 50)
    expect(clamped.offsetX).toBe((800 - 200) / 2)
    expect(clamped.offsetY).toBe((600 - 100) / 2)
  })

  it('keeps a margin of a large image in view', () => {
    // Image 1000px wide at zoom 4 = 4000px in an 800px container.
    const tooFarRight = clampPan({ offsetX: 3000, offsetY: 0, zoom: 4 }, 800, 600, 1000, 50)
    expect(tooFarRight.offsetX).toBeLessThanOrEqual(80) // margin
    const tooFarLeft = clampPan({ offsetX: -3000, offsetY: 0, zoom: 4 }, 800, 600, 1000, 50)
    expect(tooFarLeft.offsetX).toBeGreaterThanOrEqual(800 - 4000 - 80)
  })
})

describe('canvas-math: byte cursor', () => {
  const scanlines = [
    { pass: 0, rowIndex: 0, filteredStart: 0, filteredEnd: 5, stepIndex: 10 },
    { pass: 0, rowIndex: 1, filteredStart: 5, filteredEnd: 10, stepIndex: 20 },
  ]

  it('maps a filtered offset to its row and position', () => {
    // Row 0 is bytes 0..4 (filter byte + 4 data bytes).
    expect(byteCursor(0, scanlines, false, [])).toEqual({ scanline: scanlines[0], x: 0 })
    expect(byteCursor(2, scanlines, false, [])).toEqual({ scanline: scanlines[0], x: 2 })
    expect(byteCursor(7, scanlines, false, [])).toEqual({ scanline: scanlines[1], x: 2 })
  })

  it('returns null for offsets outside all scanlines', () => {
    expect(byteCursor(99, scanlines, false, [])).toBeNull()
    expect(byteCursor(-1, scanlines, false, [])).toBeNull()
  })

  it('uses per-pass row lengths for interlaced images', () => {
    expect(byteCursor(2, scanlines, true, [5, 5])).toEqual({ scanline: scanlines[0], x: 2 })
  })
})

describe('canvas-math: pixelCursor', () => {
  const image = { width: 4, height: 2, bitDepth: 8, channels: 4, interlaced: false }
  // Two rows of 4 RGBA pixels: 1 filter byte + 16 data bytes = 17 bytes each.
  const rows = [
    { pass: 0, rowIndex: 0, filteredStart: 0, filteredEnd: 17, stepIndex: 10 },
    { pass: 0, rowIndex: 1, filteredStart: 17, filteredEnd: 34, stepIndex: 20 },
  ]

  it('maps the filter byte and first data byte of row 0', () => {
    expect(pixelCursor(0, rows, image)).toMatchObject({ x: 0, y: 0, byteInRow: 0, rowBytes: 17 })
    // First data byte → pixel 0; with 4 bytes/pixel, pixel 1 spans bytes 5–8.
    expect(pixelCursor(1, rows, image)).toMatchObject({ x: 0, y: 0, byteInRow: 1 })
    expect(pixelCursor(4, rows, image)).toMatchObject({ x: 0, y: 0, byteInRow: 4 })
    expect(pixelCursor(5, rows, image)).toMatchObject({ x: 1, y: 0, byteInRow: 5 })
    expect(pixelCursor(17, rows, image)).toMatchObject({ x: 0, y: 1, byteInRow: 0 })
  })

  it('maps bytes to pixels at 1 byte per pixel (greyscale)', () => {
    const grey = { width: 4, height: 1, bitDepth: 8, channels: 1, interlaced: false }
    const greyRows = [{ pass: 0, rowIndex: 0, filteredStart: 0, filteredEnd: 5, stepIndex: 0 }]
    expect(pixelCursor(1, greyRows, grey)).toMatchObject({ x: 0 })
    expect(pixelCursor(3, greyRows, grey)).toMatchObject({ x: 2 })
  })

  it('maps sub-byte depths (4-bit greyscale: 2 pixels per byte)', () => {
    const sub = { width: 4, height: 1, bitDepth: 4, channels: 1, interlaced: false }
    const subRows = [{ pass: 0, rowIndex: 0, filteredStart: 0, filteredEnd: 3, stepIndex: 0 }]
    // Byte 1 holds pixels 0 and 1 — cursor points at the first.
    expect(pixelCursor(1, subRows, sub)).toMatchObject({ x: 0, rowPixels: 4 })
    expect(pixelCursor(2, subRows, sub)).toMatchObject({ x: 2 })
  })

  it('finds the in-progress row (not yet completed) — the reason this exists', () => {
    // A literal writing row 1's bytes fires BEFORE row 1's scanline step;
    // the cursor must still resolve. Searching all scanlines does.
    const hit = pixelCursor(20, rows, image)
    expect(hit).toMatchObject({ y: 1, byteInRow: 3 })
  })

  it('respects Adam7 pass geometry for interlaced images', () => {
    // Pass 6 of Adam7 (index 5): x = 1, 3, 5, … (xStart 1, xStep 2). An 8×8
    // image has 4 pixels per pass-6 row → 1 filter byte + 4 data bytes.
    const interlaced = { width: 8, height: 8, bitDepth: 8, channels: 1, interlaced: true }
    const passRows = [{ pass: 5, rowIndex: 0, filteredStart: 0, filteredEnd: 5, stepIndex: 0 }]
    // Byte 2 = second data byte → pixel index 1 → x = 1 + 1·2 = 3.
    expect(pixelCursor(2, passRows, interlaced)).toMatchObject({ x: 3, y: 0, rowPixels: 4 })
  })

  it('returns null outside all scanline ranges', () => {
    expect(pixelCursor(99, rows, image)).toBeNull()
    expect(pixelCursor(-1, rows, image)).toBeNull()
  })
})

describe('canvas-math: highlightRects (pixels being decoded)', () => {
  const image = { width: 4, height: 2, bitDepth: 8, channels: 4, interlaced: false }
  // Two rows of 4 RGBA pixels: 1 filter byte + 16 data bytes = 17 bytes each.
  const rows = [
    { pass: 0, rowIndex: 0, filteredStart: 0, filteredEnd: 17, stepIndex: 10 },
    { pass: 0, rowIndex: 1, filteredStart: 17, filteredEnd: 34, stepIndex: 20 },
  ]

  it('a literal data byte lights exactly its pixel', () => {
    // Byte 5 = first byte of pixel 1 (bytes 1–4 are pixel 0).
    expect(highlightRects(5, 6, rows, image)).toEqual([{ y: 0, x: 1, w: 1 }])
    // Last byte of row 1 (byte 33) = last byte of pixel 3.
    expect(highlightRects(33, 34, rows, image)).toEqual([{ y: 1, x: 3, w: 1 }])
  })

  it('the filter byte covers no pixels', () => {
    expect(highlightRects(0, 1, rows, image)).toEqual([])
    expect(highlightRects(17, 18, rows, image)).toEqual([])
  })

  it('a long match lights a strip, spanning rows with one rect per row', () => {
    // Bytes 5–28: row 0 from pixel 1 to the end; row 1's data bytes 1–11
    // cover pixels 0–2 (byte 28 is pixel 2's third byte).
    const rects = highlightRects(5, 28, rows, image)
    expect(rects).toEqual([
      { y: 0, x: 1, w: 3 }, // pixels 1–3
      { y: 1, x: 0, w: 3 }, // pixels 0–2
    ])
  })

  it('a match ending mid-pixel still lights that pixel', () => {
    // Byte 6 is the second byte of pixel 1 — the pixel is (partly) written.
    expect(highlightRects(5, 7, rows, image)).toEqual([{ y: 0, x: 1, w: 1 }])
  })

  it('greyscale 1 byte per pixel maps directly', () => {
    const grey = { width: 4, height: 1, bitDepth: 8, channels: 1, interlaced: false }
    const greyRows = [{ pass: 0, rowIndex: 0, filteredStart: 0, filteredEnd: 5, stepIndex: 0 }]
    expect(highlightRects(2, 5, greyRows, grey)).toEqual([{ y: 0, x: 1, w: 3 }])
  })

  it('interlaced rows light individual scattered pixels, not a strip', () => {
    // Pass 6 of Adam7 (index 5): x = 1, 3, 5, … — 4 pixels per 8-wide row.
    const interlaced = { width: 8, height: 8, bitDepth: 8, channels: 1, interlaced: true }
    const passRows = [{ pass: 5, rowIndex: 0, filteredStart: 0, filteredEnd: 5, stepIndex: 0 }]
    // Bytes 2–4 = data pixels 1–3 → image x = 3, 5, 7 (individual rects).
    expect(highlightRects(2, 5, passRows, interlaced)).toEqual([
      { y: 0, x: 3, w: 1 },
      { y: 0, x: 5, w: 1 },
      { y: 0, x: 7, w: 1 },
    ])
  })

  it('an empty or inverted range covers nothing', () => {
    expect(highlightRects(5, 5, rows, image)).toEqual([])
    expect(highlightRects(9, 3, rows, image)).toEqual([])
  })
})
