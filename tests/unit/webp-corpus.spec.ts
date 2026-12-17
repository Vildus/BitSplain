import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeWebp } from '@/lib/webp/webp-model'
import { replayOutput } from '@/lib/model'
import type { DecodeStep } from '@/lib/steps'

import { ensureCorpus, runScript } from '../helpers/corpus'

// Self-generating: built under .corpus/ on the first run; a missing
// cwebp/PIL fails loudly.
const corpusDir = ensureCorpus('webp-corpus', () => runScript('make-webp-corpus.py'))

function corpusFiles(): string[] {
  try {
    return readdirSync(corpusDir).filter((name) => name.endsWith('.webp'))
  } catch {
    return []
  }
}

function load(name: string): { compressed: Uint8Array; expected: Uint8Array } {
  const base = name.replace(/\.webp$/, '')
  return {
    compressed: new Uint8Array(readFileSync(join(corpusDir, name))),
    expected: new Uint8Array(readFileSync(join(corpusDir, `${base}.rgba`))),
  }
}

describe('WebP lossless corpus (cwebp encodes, PIL/libwebp decodes)', () => {
  const files = corpusFiles()

  it('has a corpus to test against', () => {
    expect(files.length).toBeGreaterThan(15)
  })

  for (const name of files) {
    it(`decodes ${name} pixel-exactly`, () => {
      const { compressed, expected } = load(name)
      const model = decodeWebp(compressed, name)
      expect(model.error, `decode error: ${model.error}`).toBeUndefined()
      expect(model.pixels.length).toBe(expected.length)
      expect([...model.pixels]).toEqual([...expected])
      // The step log is the single source of truth: the replayed
      // residual stream must cover exactly the decoded pixels.
      const replayed = replayOutput(compressed, model.steps)
      expect(replayed.length).toBe(model.residualWidth * model.height * 4)
      expect(model.rows.length).toBe(model.height)
    })
  }

  it('step bit ranges are well-formed and in-file', () => {
    for (const name of files) {
      const { compressed } = load(name)
      const model = decodeWebp(compressed, name)
      const fileBits = compressed.length * 8
      let pixelPrevEnd = 0
      for (const step of model.steps as DecodeStep[]) {
        expect(step.bitEnd).toBeGreaterThanOrEqual(step.bitStart)
        expect(step.bitStart).toBeLessThanOrEqual(fileBits)
        // Scanline steps intentionally overlap the pixel steps they
        // summarize (like PNG's scanlines vs DEFLATE tokens) — only the
        // pixel steps themselves must be strictly ordered.
        if (
          step.type === 'webp:pixel:literal' ||
          step.type === 'webp:pixel:cache' ||
          step.type === 'webp:pixel:copy'
        ) {
          expect(step.bitStart).toBeGreaterThanOrEqual(pixelPrevEnd)
          pixelPrevEnd = Math.max(pixelPrevEnd, step.bitEnd)
        }
      }
    }
  })
})
