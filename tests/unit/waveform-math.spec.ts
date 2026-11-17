import { describe, expect, it } from 'vitest'

import {
  clampView,
  decodedPerChannel,
  fitView,
  pan,
  pixelOfSample,
  sampleAtPixel,
  samplesPerPixel,
  zoomAt,
} from '@/lib/flac/waveform-math'

describe('waveform view math', () => {
  const count = 16000

  it('fitView shows the whole segment', () => {
    expect(fitView(count)).toEqual({ start: 0, visible: count })
    expect(fitView(0)).toEqual({ start: 0, visible: 16 })
  })

  it('clampView keeps the view inside the segment and a sane zoom', () => {
    expect(clampView({ start: -100, visible: 4000 }, count)).toEqual({ start: 0, visible: 4000 })
    expect(clampView({ start: 15000, visible: 4000 }, count)).toEqual({ start: 12000, visible: 4000 })
    expect(clampView({ start: 0, visible: 1e9 }, count).visible).toBe(count)
  })

  it('zoomAt keeps the sample under the cursor fixed (zoom in and out)', () => {
    const view = { start: 1000, visible: 8000 }
    const fraction = 0.25
    const anchor = view.start + fraction * view.visible // 3000
    const inView = zoomAt(view, fraction, 1, count)
    const outView = zoomAt(inView, fraction, -1, count)
    expect(sampleAtPixel(inView, fraction * 1000, 1000)).toBeCloseTo(anchor, -1)
    expect(sampleAtPixel(outView, fraction * 1000, 1000)).toBeCloseTo(anchor, -1)
    expect(inView.visible).toBeLessThan(view.visible)
    expect(outView.visible).toBeGreaterThan(inView.visible)
  })

  it('zoom is bounded by the segment and the minimum window', () => {
    let view = fitView(count)
    for (let i = 0; i < 40; i++) view = zoomAt(view, 0.5, 1, count)
    expect(view.visible).toBe(16)
    for (let i = 0; i < 40; i++) view = zoomAt(view, 0.5, -1, count)
    expect(view.visible).toBe(count)
    expect(view.start).toBe(0)
  })

  it('pan moves the start and clamps at the edges', () => {
    const view = { start: 100, visible: 1000 }
    expect(pan(view, 500, count).start).toBe(600)
    expect(pan(view, -5000, count).start).toBe(0)
    expect(pan(view, 50000, count).start).toBe(count - 1000)
  })

  it('pixel ↔ sample round-trips within a view', () => {
    const view = { start: 3000, visible: 512 }
    const x = pixelOfSample(view, 3256, 800)
    expect(sampleAtPixel(view, x, 800)).toBeCloseTo(3256, 5)
  })

  it('samplesPerPixel drives the render mode scale', () => {
    expect(samplesPerPixel(fitView(16000), 400)).toBeCloseTo(40)
    expect(samplesPerPixel({ start: 0, visible: 200 }, 400)).toBeCloseTo(0.5)
  })

  it('decodedPerChannel counts globally across frames (the first-frame-only bug)', () => {
    const mk = (type: 'flac:sample' | 'flac:constant', channel: number, index: number, count?: number) =>
      count === undefined ? { type, channel, index } : { type, channel, index, count }
    // Two frames of 3 samples, 2 channels: frame 0 (2+2 samples), frame 1.
    const steps = [
      mk('flac:sample', 0, 0),
      mk('flac:sample', 0, 1),
      mk('flac:sample', 0, 2),
      mk('flac:sample', 1, 0),
      mk('flac:sample', 1, 1),
      mk('flac:sample', 1, 2),
      mk('flac:sample', 0, 0), // f1 ch0 — index restarts at 0!
      mk('flac:sample', 0, 1),
      mk('flac:sample', 0, 2),
      mk('flac:constant', 1, 0, 3), // f1 ch1 as one constant step
    ]
    // After frame 0 only: 3 per channel.
    expect([...decodedPerChannel(steps, 0, 6, 2)]).toEqual([3, 3])
    // After everything: 6 and 6 — NOT capped at frame 0's 3.
    expect([...decodedPerChannel(steps, 0, steps.length, 2)]).toEqual([6, 6])
  })
})
