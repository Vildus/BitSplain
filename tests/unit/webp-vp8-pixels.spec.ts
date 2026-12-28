/**
 * The VP8 reconstruction oracle (S3+S4 of the lossy WebP epic):
 * every fixture decodes BIT-EXACTLY with dwebp — the Y/U/V planes
 * (prediction, transforms, the loop filter) AND the final RGBA (the
 * fancy chroma upsampling + the color matrix). The token decode is
 * verified structurally: every DCT partition consumed to within the
 * bool decoder's look-ahead.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeVp8Keyframe } from '@/lib/webp/vp8/mb-modes'
import { decodeWebpSteps } from '@/lib/webp/decode-vp8l'
import { K_ZIGZAG as ZIGZAG } from '@/lib/webp/vp8/tokens'

const dir = ensureCorpus('webp-lossy-corpus', () => {
  runScript('make-webp-lossy-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** Find the VP8 chunk payload bounds in a RIFF file. */
function vp8Payload(bytes: Uint8Array): { start: number; end: number } {
  let at = 12
  while (at + 8 <= bytes.length) {
    const cc = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
    const size = bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)
    if (cc === 'VP8 ') return { start: at + 8, end: at + 8 + size }
    at += 8 + size + (size % 2)
  }
  throw new Error('no VP8 chunk')
}

/** Whether a RIFF file carries a chunk (ALPH detection). */
function findChunk(bytes: Uint8Array, fourCC: string): { start: number; end: number } | null {
  let at = 12
  while (at + 8 <= bytes.length) {
    const cc = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
    const size = bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)
    if (cc === fourCC) return { start: at + 8, end: at + 8 + size }
    at += 8 + size + (size % 2)
  }
  return null
}

/** The whole-file decode (the composite with the ALPH alpha). */
function decodeWholeFile(name: string): Uint8Array {
  const bytes = readFixture(name)
  const gen = decodeWebpSteps(bytes)
  let result = gen.next()
  while (!result.done) result = gen.next()
  return result.value.pixelsOverride ?? result.value.vp8!.pixels
}

function decode(name: string) {
  const bytes = readFixture(name)
  const { start, end } = vp8Payload(bytes)
  const steps = [...decodeVp8Keyframe(bytes, start, end)]
  const gen = decodeVp8Keyframe(bytes, start, end)
  let result = gen.next()
  while (!result.done) result = gen.next()
  return { steps, keyframe: result.value, bytes }
}

/** dwebp -yuv layout: w×h Y, then (w+1)/2 × (h+1)/2 U and V. */
function readYuv(name: string, w: number, h: number) {
  const ref = readFileSync(join(dir, name.replace('.webp', '.yuv')))
  const uvW = (w + 1) >> 1
  const uvH = (h + 1) >> 1
  return {
    y: ref.subarray(0, w * h),
    u: ref.subarray(w * h, w * h + uvW * uvH),
    v: ref.subarray(w * h + uvW * uvH, w * h + 2 * uvW * uvH),
    uvW,
    uvH,
  }
}

/** dwebp -pam: RGBA (alpha 255 for lossless-alpha-free lossy). */
function readPam(name: string): Uint8Array {
  const all = readFileSync(join(dir, name.replace('.webp', '.pam')))
  const head = all.toString('latin1')
  const end = head.indexOf('ENDHDR\n') + 'ENDHDR\n'.length
  // The file's remaining bytes, not the rest of Node's (possibly
  // pooled/larger) underlying ArrayBuffer.
  return new Uint8Array(all.buffer, all.byteOffset + end, all.byteLength - end)
}

const FIXTURES = readdirSync(dir).filter((n) => n.endsWith('.webp')).sort()

describe('VP8 reconstruction (S3+S4)', () => {
  it('has fixtures to test against', () => {
    expect(FIXTURES.length).toBeGreaterThanOrEqual(16)
  })

  it('every fixture decodes bit-exactly with dwebp (the pixel oracle)', () => {
    expect(FIXTURES.length).toBeGreaterThan(0)
    for (const name of FIXTURES) {
      const { keyframe, bytes } = decode(name)
      const w = keyframe.header.width
      const h = keyframe.header.height
      const { y, u, v, yStride, uvStride } = keyframe.planes
      const ref = readYuv(name, w, h)

      let yBad = -1
      for (let row = 0; row < h && yBad < 0; row++) {
        for (let col = 0; col < w; col++) {
          if (y[row * yStride + col]! !== ref.y[row * w + col]!) {
            yBad = row * w + col
            break
          }
        }
      }
      let uBad = -1
      for (let row = 0; row < ref.uvH && uBad < 0; row++) {
        for (let col = 0; col < ref.uvW; col++) {
          if (u[row * uvStride + col]! !== ref.u[row * ref.uvW + col]!) {
            uBad = row * ref.uvW + col
            break
          }
        }
      }
      let vBad = -1
      for (let row = 0; row < ref.uvH && vBad < 0; row++) {
        for (let col = 0; col < ref.uvW; col++) {
          if (v[row * uvStride + col]! !== ref.v[row * ref.uvW + col]!) {
            vBad = row * ref.uvW + col
            break
          }
        }
      }
      expect({ name, yBad, uBad, vBad }, `${name}: the YUV planes`).toEqual({
        name,
        yBad: -1,
        uBad: -1,
        vBad: -1,
      })

      // The final RGBA: the fancy upsampler + the color matrix. For
      // files with an ALPH chunk the PAM carries the composited
      // alpha, so compare the whole-file decode (the keyframe's own
      // pixels are alpha-255 everywhere — the alpha lives in ALPH).
      const hasAlph = findChunk(bytes, 'ALPH') !== null
      const rgba = hasAlph ? decodeWholeFile(name) : keyframe.pixels
      const pam = readPam(name)
      expect(rgba.length, `${name}: RGBA size`).toBe(pam.length)
      let firstBad = -1
      for (let i = 0; i < pam.length; i++) {
        if (rgba[i]! !== pam[i]!) {
          firstBad = i
          break
        }
      }
      expect(firstBad, `${name}: the RGBA pixels`).toBe(-1)
    }
  })

  it('every DCT partition is consumed to within the look-ahead (the token oracle)', () => {
    for (const name of FIXTURES) {
      const { keyframe } = decode(name)
      const sizes = keyframe.header.partitionSizes
      for (let p = 0; p < keyframe.tokenBytesConsumed.length; p++) {
        const consumed = keyframe.tokenBytesConsumed[p]!
        const size = sizes[p + 1]!
        expect(
          { name, partition: p, consumed, size },
          `${name} partition ${p}: consumed must reach the size within 2 bytes`,
        ).toSatisfy((v: { consumed: number; size: number }) => v.consumed <= v.size && v.size - v.consumed <= 2)
      }
    }
  })

  it('the step log covers every macroblock, its tokens, and the rows — with honest anchors', () => {
    const { steps, keyframe } = decode('photo-q50.webp')
    const mbW = (keyframe.header.width + 15) >> 4
    const mbH = (keyframe.header.height + 15) >> 4
    expect(steps.filter((s) => s.type === 'vp8:mb')).toHaveLength(mbW * mbH)
    expect(steps.filter((s) => s.type === 'vp8:row')).toHaveLength(mbH)
    // The per-MB residual data is complete (nulls only for skip MBs).
    expect(keyframe.residuals).toHaveLength(mbW * mbH)
    // The Y/U/V planes are MB-aligned.
    expect(keyframe.planes.y.length).toBe(16 * mbW * 16 * mbH)
    expect(keyframe.planes.u.length).toBe(8 * mbW * 8 * mbH)

    // ---- per-token steps: every non-skipped MB's events, the values
    // matching the residual arrays ----
    const tokenSteps = steps.filter((s) => s.type === 'vp8:token')
    expect(tokenSteps.length).toBeGreaterThan(mbW * mbH)
    const seenCoeffs = new Map<number, number>()
    for (const s of tokenSteps) {
      if (s.type !== 'vp8:token' || s.kind !== 'coeff') continue
      const mb = s.mbRow * mbW + s.mbCol
      seenCoeffs.set(mb, (seenCoeffs.get(mb) ?? 0) + 1)
      // The token × its dequant lands in the residual array.
      const res = keyframe.residuals[mb]!
      const off = s.plane === 0 ? -1 : s.plane === 1 ? s.block * 16 : 256 + (s.plane - 2) * 64 + s.block * 16
      if (off >= 0) {
        expect(res.coeffs[off + ZIGZAG[s.position]!]!, `MB ${mb} token at ${s.position}`).toBe(
          s.value * (s.dequant ?? 1),
        )
      } else {
        // Y2: the WHT output spreads into the Y blocks' DC slots —
        // just check the token is a plausible WHT input.
        expect(Math.abs(s.value)).toBeGreaterThan(0)
      }
    }
    // Every non-skipped MB has coefficient events; skipped ones none.
    for (let i = 0; i < mbW * mbH; i++) {
      const res = keyframe.residuals[i]
      if (res) expect(seenCoeffs.has(i), `MB ${i}`).toBe(true)
      else expect(seenCoeffs.has(i), `skipped MB ${i}`).toBe(false)
    }

    // ---- honest anchors: each step highlights only its own bytes ----
    const p0Start = 10 * 8 // the compressed header begins after the 10-byte tag
    const p0End = keyframe.header.partition0End * 8
    let mbSpans = 0
    for (const s of steps) {
      if (s.type === 'vp8:mb') {
        // Within partition 0, and NOT the whole partition.
        expect(s.bitStart, 'MB span start').toBeGreaterThanOrEqual(p0Start)
        expect(s.bitEnd, 'MB span end').toBeLessThanOrEqual(p0End)
        if (s.bitEnd - s.bitStart < p0End - p0Start) mbSpans++
      } else if (s.type === 'vp8:uncompressed' && s.bitFields) {
        // The REAL bit fields (frame tag, dimensions): LSB-first
        // layouts whose spans lie inside the step, tiling it.
        let covered = 0
        for (const f of s.bitFields) {
          expect(f.bitStart, `field ${f.label} start`).toBeGreaterThanOrEqual(s.bitStart)
          expect(f.bitEnd, `field ${f.label} end`).toBeLessThanOrEqual(s.bitEnd)
          covered += f.bitEnd - f.bitStart
        }
        expect(covered, 'the uncompressed bit fields tile the step').toBe(s.bitEnd - s.bitStart)
      }
    }
    expect(mbSpans, 'macroblocks with their own (non-partition-wide) spans').toBe(mbW * mbH)
  })

  it('range-coded anchors are whole bytes, empty when nothing renormalized', () => {
    // The bool decoder pulls whole BYTES, only on renormalization —
    // a step's highlight is exactly the bytes its decisions pulled,
    // and NOTHING when they pulled none (the old single-bit anchor
    // was a lie: no bit is ever individually loaded).
    for (const name of FIXTURES) {
      const { steps } = decode(name)
      let empty = 0
      for (const s of steps) {
        if (s.type !== 'vp8:field' && s.type !== 'vp8:mb' && s.type !== 'vp8:token') continue
        // Whole bytes only — a single-bit span can never appear.
        expect((s.bitEnd - s.bitStart) % 8, `${name}: ${s.type} span is byte-aligned`).toBe(0)
        expect(s.bitEnd).toBeGreaterThanOrEqual(s.bitStart)
        if (s.bitEnd === s.bitStart) empty++
        // The symbol steps that carry their bools: the span IS the
        // consumption — the union of the renormalization bytes
        // (contiguous within a symbol) equals their total.
        if ((s.type === 'vp8:field' || s.type === 'vp8:mb') && s.bools.length > 0) {
          const renorm = s.bools.reduce((sum, b) => sum + b.renormBytes, 0)
          expect(s.bitEnd - s.bitStart, `${name}: ${s.type} span vs renorm bytes`).toBe(renorm * 8)
        }
      }
      // Steps that consumed nothing exist (skip macroblocks, "no
      // update" gates) — their anchors are empty, not invented.
      expect(empty, `${name}: steps with empty anchors`).toBeGreaterThan(0)
    }
  })

  it('the flat image carries almost no coefficients, noise carries many', () => {
    const flat = decode('flat-q90.webp').keyframe
    const noise = decode('noise-q50.webp').keyframe
    const nz = (kf: typeof flat): number =>
      kf.residuals.reduce((n, r) => n + (r ? r.nzTotal : 0), 0)
    expect(nz(flat)).toBeLessThan(60)
    expect(nz(noise)).toBeGreaterThan(100)
  })
})
