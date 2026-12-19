/**
 * The animated WebP oracle (S6): every corpus animation's frames
 * composite BIT-EXACTLY with libwebp's anim_dump (the per-frame
 * composited canvas as PNGs) — the blending (the integer source-over),
 * the disposal (to transparent), the key-frame rule (the dirty-rect
 * clearing), and the placement. Plus the container's structure: the
 * ANIM/ANMF headers as REAL bit layouts, the frame records, and the
 * per-frame step logs spliced after the container's.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodePngSteps } from '@/lib/png/decode-png'
import { decodeWebp, openWebpFrame } from '@/lib/webp/webp-model'
import type { WebpFileModel } from '@/lib/webp/webp-model'

const dir = ensureCorpus('webp-anim-corpus', () => {
  runScript('make-webp-anim-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** The anim_dump PNG's RGBA pixels (the oracle for a frame's canvas). */
function readDumpPng(anim: string, frame: number): Uint8Array {
  const bytes = readFileSync(join(dir, `${anim}-dump`, `dump_${String(frame).padStart(4, '0')}.png`))
  const gen = decodePngSteps(new Uint8Array(bytes))
  let next = gen.next()
  while (!next.done) next = gen.next()
  return next.value.pixels
}

function openAnim(name: string): { bytes: Uint8Array; container: WebpFileModel } {
  const bytes = readFixture(`${name}.webp`)
  const container = decodeWebp(bytes, `${name}.webp`)
  expect(container.error, `${name}: container decode`).toBeUndefined()
  expect(container.animated).toBe(true)
  return { bytes, container }
}

describe('the animated WebP (S6)', () => {
  it('the container: frame records, ANIM/ANMF header steps, no eager decode', () => {
    const { container } = openAnim('anim-basic')
    expect(container.width).toBe(32)
    expect(container.height).toBe(24)
    expect(container.anim!.loopCount).toBe(3)
    expect(container.anim!.background).toEqual([30, 20, 10, 255])
    const frames = container.animFrames!
    expect(frames).toHaveLength(3)
    // The three rules: keep/blend, dispose/blend, keep/no-blend+offset.
    expect(frames[0]).toMatchObject({
      x: 0, y: 0, width: 32, height: 24, durationMs: 100,
      disposeBackground: false, noBlend: false, format: 'lossy', hasAlpha: false,
    })
    expect(frames[1]).toMatchObject({
      durationMs: 120, disposeBackground: true, noBlend: false, hasAlpha: true,
    })
    expect(frames[2]).toMatchObject({
      x: 8, y: 6, width: 8, height: 6, durationMs: 80,
      disposeBackground: false, noBlend: true, format: 'lossless',
    })
    // The container steps: ANIM + per-frame ANMF headers + subchunk
    // listings — and NO pixel decode steps.
    const types = new Set(container.steps.map((s) => s.type))
    expect(types.has('webp:anim')).toBe(true)
    expect(types.has('webp:anmf')).toBe(true)
    expect(container.steps.some((s) => s.type === 'webp:pixel:literal')).toBe(false)
    expect(container.steps.filter((s) => s.type === 'webp:anmf')).toHaveLength(3)
    // The ANMF header steps carry REAL bit layouts that tile the header.
    for (const s of container.steps) {
      if (s.type !== 'webp:anmf') continue
      const covered = s.bitFields!.reduce((n, f) => n + (f.bitEnd - f.bitStart), 0)
      expect(covered, `frame ${s.frameIndex}'s ANMF bit fields`).toBe(s.bitEnd - s.bitStart)
    }
  })

  it('every frame composites bit-exactly with anim_dump (the canvas oracle)', () => {
    for (const name of ['anim-basic', 'anim-dispose-chain']) {
      const { bytes, container } = openAnim(name)
      const frames = container.animFrames!
      for (let i = 0; i < frames.length; i++) {
        const model = openWebpFrame(container, bytes, i)
        expect(model.error, `${name} frame ${i}`).toBeUndefined()
        const ctx = model.frameContext!
        const ref = readDumpPng(name, i)
        let bad = -1
        for (let k = 0; k < ref.length; k++) {
          if (ctx.canvasShown[k] !== ref[k]) {
            bad = k
            break
          }
        }
        expect(bad, `${name} frame ${i}: canvasShown vs anim_dump`).toBe(-1)
        // The states chain: this frame's after IS the canvas the next
        // frame composited over.
        if (i + 1 < frames.length) {
          const next = openWebpFrame(container, bytes, i + 1)
          expect(next.frameContext!.canvasBefore, `${name}: frame ${i + 1}'s input canvas`).toEqual(
            ctx.canvasAfter,
          )
        }
      }
    }
  })

  it('the key-frame rule: dispose-to-background partials make the next frame a key frame', () => {
    const { container } = openAnim('anim-dispose-chain')
    // Frame 0: the first frame — always key. Frame 1: its predecessor
    // disposed-to-background — a KEY frame. Frame 2: its predecessor
    // (frame 1) disposed AND was key — key again. Frame 3: its
    // predecessor (frame 2) was KEPT — not key (it blends/overwrites
    // over frame 2's leftover).
    const key = (i: number): boolean => openWebpFrame(container, readFixture('anim-dispose-chain.webp'), i).frameContext!.isKey
    expect(key(0)).toBe(true)
    expect(key(1)).toBe(true)
    expect(key(2)).toBe(true)
    expect(key(3)).toBe(false)
  })

  it('the frame model: the open frame IS a still webp (groups, rows, the frame step)', () => {
    const { bytes, container } = openAnim('anim-basic')
    const frame2 = openWebpFrame(container, bytes, 2)
    // Frame 2 is the lossless partial: a full VP8L still model.
    expect(frame2.lossy).toBe(false)
    expect(frame2.groups.length).toBeGreaterThan(0)
    expect(frame2.rows.length).toBe(6) // 6 pixel rows
    expect(frame2.pixels.length).toBe(8 * 6 * 4)
    // The steps: the container's, then the frame's own, ending with
    // the compositing record.
    expect(frame2.steps.length).toBeGreaterThan(container.steps.length)
    const last = frame2.steps[frame2.steps.length - 1]!
    expect(last.type).toBe('webp:frame')
    expect((last as { frameIndex: number }).frameIndex).toBe(2)
    // The frame's own steps begin right after the container's.
    expect(frame2.frameContext!.stepStart).toBe(container.steps.length)
    // The lossy frame 0: a full VP8 model with macroblocks.
    const frame0 = openWebpFrame(container, bytes, 0)
    expect(frame0.lossy).toBe(true)
    expect(frame0.vp8!.mbs).toHaveLength(2 * 2) // 32×24 → 2×2 macroblocks
  })

  it('still files are untouched by the animation machinery', () => {
    // A still webp decodes eagerly as before — no anim fields.
    const bytes = readFixture('basic-f0.webp')
    const m = decodeWebp(bytes, 'basic-f0.webp')
    expect(m.error).toBeUndefined()
    expect(m.animated).toBe(false)
    expect(m.animFrames).toBeUndefined()
    expect(m.pixels.length).toBe(32 * 24 * 4)
  })
})
