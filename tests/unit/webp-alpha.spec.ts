/**
 * The ALPH chunk's own oracle (S5): every corpus fixture decodes
 * bit-exactly with dwebp's alpha (the PAM's fourth channel), and the
 * spatial-filter identity holds per pixel — the prediction the hover
 * shows (alphaFilterPrediction, reading the unfiltered plane's
 * neighbors) plus the stored byte IS the final byte, everywhere.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeAlphaChunk, alphaFilterPrediction } from '@/lib/webp/vp8/alpha'
import type { DecodeStep } from '@/lib/steps'

const dir = ensureCorpus('webp-lossy-corpus', () => {
  runScript('make-webp-lossy-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** The ALPH chunk bounds + the canvas dims (from VP8X) in a RIFF file. */
function alphAndCanvas(bytes: Uint8Array): {
  alph: { start: number; end: number }
  width: number
  height: number
} {
  let at = 12
  let canvas = { width: 0, height: 0 }
  let alph: { start: number; end: number } | null = null
  while (at + 8 <= bytes.length) {
    const cc = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
    const size = bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)
    const payloadStart = at + 8
    if (cc === 'VP8X') {
      canvas = {
        width: (bytes[payloadStart + 4]! | (bytes[payloadStart + 5]! << 8) | (bytes[payloadStart + 6]! << 16)) + 1,
        height: (bytes[payloadStart + 7]! | (bytes[payloadStart + 8]! << 8) | (bytes[payloadStart + 9]! << 16)) + 1,
      }
    }
    if (cc === 'ALPH') alph = { start: payloadStart, end: payloadStart + size }
    at += 8 + size + (size % 2)
  }
  if (!alph) throw new Error('no ALPH chunk')
  return { alph, ...canvas }
}

/** dwebp -pam: RGBA — the fourth channel is the alpha oracle. */
function readPamAlpha(name: string, count: number): Uint8Array {
  const all = readFileSync(join(dir, name.replace('.webp', '.pam')))
  const head = all.toString('latin1')
  const pam = new Uint8Array(all.buffer, all.byteOffset + head.indexOf('ENDHDR\n') + 7)
  const alpha = new Uint8Array(count)
  for (let i = 0; i < count; i++) alpha[i] = pam[i * 4 + 3]!
  return alpha
}

function decodeAlpha(name: string) {
  const bytes = readFixture(name)
  const { alph, width, height } = alphAndCanvas(bytes)
  const gen = decodeAlphaChunk(bytes, alph.start, alph.end, width, height)
  let result = gen.next()
  const steps: DecodeStep[] = []
  while (!result.done) {
    steps.push(result.value)
    result = gen.next()
  }
  return { ...result.value, steps, width, height }
}

const FIXTURES = readdirSync(dir).filter(
  (n) => n.startsWith('alphachan-alpha') && n.endsWith('.webp'),
).sort()

describe('the ALPH chunk (lossy alpha)', () => {
  it('has the alpha fixtures to test against', () => {
    // raw + compressed methods, none/best filters.
    expect(FIXTURES.length).toBeGreaterThanOrEqual(4)
  })

  it('every fixture decodes bit-exactly with dwebp (the alpha oracle)', () => {
    for (const name of FIXTURES) {
      const { plane, width, height } = decodeAlpha(name)
      const ref = readPamAlpha(name, width * height)
      let bad = -1
      for (let i = 0; i < ref.length; i++) {
        if (plane[i] !== ref[i]) {
          bad = i
          break
        }
      }
      expect(bad, `${name}: the alpha plane`).toBe(-1)
    }
  })

  it('the spatial-filter identity: prediction + stored === the final byte, per pixel', () => {
    // The hover's filter-stage math, pinned as an identity over the
    // whole plane of every fixture (the shared helper reads only the
    // unfiltered neighbors the unfilter itself used).
    for (const name of FIXTURES) {
      const { plane, stored, filter, width, height } = decodeAlpha(name)
      let bad = -1
      for (let y = 0; y < height && bad < 0; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * width + x
          const pred = alphaFilterPrediction(filter, plane, width, x, y)
          if (((pred + stored[i]!) & 0xff) !== plane[i]!) {
            bad = i
            break
          }
        }
      }
      expect(bad, `${name}: the filter-stage identity`).toBe(-1)
    }
  })

  it('the compressed method keeps the reconstructed ARGB (the hover\'s stage-1 input)', () => {
    for (const name of FIXTURES) {
      const { argb, steps, width, height } = decodeAlpha(name)
      const header = steps.find((s) => s.type === 'webp:alpha-header') as
        | { method: number }
        | undefined
      if (header?.method === 1) {
        expect(argb.length).toBe(width * height)
        // Its green channel IS the stored bytes the filter unfilters.
        // (Checked in the component spec via the model; here: shape.)
      } else {
        expect(argb.length).toBe(0)
      }
    }
  })
})
