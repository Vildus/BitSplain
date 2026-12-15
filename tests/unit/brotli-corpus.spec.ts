import { brotliCompressSync, brotliDecompressSync, constants, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { decodeBrotli, brotliReplayOutput } from '@/lib/brotli/brotli-model'
import { buildOutputMeta } from '@/lib/model'
import { brotliFormat, detectFormat } from '@/formats/registry'
import { stepFields } from '@/lib/step-fields'
import type { BrTreeStep, DecodeStep } from '@/lib/steps'

/**
 * Oracle-verified corpus: every fixture is generated here and compressed
 * by node's zlib brotli (which wraps the reference implementation);
 * our independent decoder must reproduce the input byte-exactly, purely
 * from its step log — and the step log alone must reconstruct the output.
 */

const TEXT =
  'Hello brotli world, hello brotli world, hello. The quick brown fox jumps over the lazy dog. ' +
  'time down life left back code data show only site city open just like free work text year over ' +
  'body love form book play live line help home side more word long them view find page days full ' +
  'head term each area from true mark able upon high date land and new even case both post used ' +
  'made hand real what name link blog size base hold ends with News read were sign take have games ' +
  'seen call path well plus menu film part join this list good need way west job mind also log ' +
  'rich use last team army food king will east ward best fire Page know way png move than '

/** Deterministic LCG byte generator (stable across runs). */
function lcgBytes(length: number, seed: number): Buffer {
  let state = seed
  const out = Buffer.alloc(length)
  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    out[i] = state & 0xff
  }
  return out
}

/** Mixed segments → meta-block splits + block switching at q11. */
function mixedInput(iterations: number): Buffer {
  const parts: Buffer[] = []
  for (let i = 0; i < iterations; i++) {
    parts.push(Buffer.from(TEXT.repeat(20).slice(0, 20_000)))
    parts.push(lcgBytes(8000, 1000 + i))
    parts.push(Buffer.alloc(8000, (i * 37) & 0xff))
  }
  return Buffer.concat(parts)
}

const inputs: Record<string, Buffer> = {
  empty: Buffer.alloc(0),
  one: Buffer.from('a'),
  two: Buffer.from('ab'),
  text: Buffer.from(TEXT),
  prose: Buffer.from(
    Array.from({ length: 200 }, (_, i) => `line ${i} ${'ab'.repeat(i % 7)} of the prose corpus\n`).join(''),
  ),
  runs: Buffer.concat([Buffer.alloc(5000, 0x78), Buffer.from('yz'.repeat(500))]),
  random: lcgBytes(3000, 12345),
  'tiny-random': lcgBytes(10, 777),
  bigRandom: lcgBytes(50_000, 54321),
  'dictionary-friendly': Buffer.from(
    Array.from({ length: 300 }, (_, i) => {
      const words = ['time', 'down', 'life', 'left', 'back', 'code', 'data', 'show']
      const w = words[i % words.length]!
      const r = i % 4
      return r === 0 ? w.toUpperCase() : r === 1 ? w[0]!.toUpperCase() + w.slice(1) : r === 2 ? w + '.' : w
    }).join(' '),
  ),
  mixed: mixedInput(12),
}

interface Fixture {
  name: string
  quality: number
  lgwin: number
  mode?: number
  compressed: Buffer
  original: Buffer
}

const fixtures: Fixture[] = []
/** One representative fixture per input kind, for the structural tests. */
const keyFixtures = new Map<string, Fixture>()

{
  let index = 0
  for (const [name, data] of Object.entries(inputs)) {
    const qualities =
      name === 'mixed'
        ? [11]
        : name === 'bigRandom'
          ? [1]
          : name === 'empty' || name === 'one' || name === 'two'
            ? [0, 11]
            : [0, 1, 5, 11]
    for (const quality of qualities) {
      for (const lgwin of name === 'text' ? [10, 16, 22, 24] : [22]) {
        const modes = name === 'text' ? [constants.BROTLI_MODE_TEXT, constants.BROTLI_MODE_FONT] : [undefined]
        for (const mode of modes) {
          const compressed = brotliCompressSync(data, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: quality,
              [constants.BROTLI_PARAM_LGWIN]: lgwin,
              ...(mode !== undefined ? { [constants.BROTLI_PARAM_MODE]: mode } : {}),
            },
          })
          // The oracle must round-trip its own output first.
          expect(brotliDecompressSync(compressed).equals(data)).toBe(true)
          const fixture: Fixture = {
            name: `${name}/q${quality}/w${lgwin}${mode !== undefined ? `/m${mode}` : ''}#${index++}`,
            quality,
            lgwin,
            mode,
            compressed,
            original: data,
          }
          fixtures.push(fixture)
          // Remember one fixture per input kind (any quality/window) for
          // the structural tests below.
          if (!keyFixtures.has(name)) keyFixtures.set(name, fixture)
          if (name === 'text' && quality === 11 && lgwin === 22 && mode === constants.BROTLI_MODE_TEXT) {
            keyFixtures.set('text/q11', fixture)
          }
          if (name === 'random' && quality === 11) keyFixtures.set('random/q11', fixture)
          if (name === 'tiny-random' && quality === 0) keyFixtures.set('tiny-random/q0', fixture)
        }
      }
    }
  }
}

describe('brotli corpus (oracle: node zlib brotli)', () => {
  it('built a non-trivial corpus', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(20)
  })

  for (const fixture of fixtures) {
    it(`decodes byte-exactly: ${fixture.name}`, () => {
      const model = decodeBrotli(new Uint8Array(fixture.compressed), `${fixture.name}.br`)
      expect(model.error, model.error ?? '').toBeUndefined()
      expect([...model.output]).toEqual([...fixture.original])
      // The generator's own output (a separate code path from the
      // step-log replay) must agree.
      expect([...model.result.output]).toEqual([...fixture.original])
      // Single source of truth: replay purely from the steps.
      expect([...brotliReplayOutput(new Uint8Array(fixture.compressed), model.steps)]).toEqual([
        ...fixture.original,
      ])
      // Steps stay within the file and have sane bit ranges.
      const bits = fixture.compressed.length * 8
      for (const step of model.steps) {
        expect(step.bitStart).toBeLessThanOrEqual(step.bitEnd)
        expect(step.bitEnd).toBeLessThanOrEqual(bits)
        // Every step type must render inspector rows.
        expect(stepFields(step).length).toBeGreaterThan(0)
      }
    })
  }

  it('parses the meta-block structure of a text fixture', () => {
    const fixture = keyFixtures.get('text/q11')!
    const model = decodeBrotli(new Uint8Array(fixture.compressed), 'text.br')
    expect(model.error).toBeUndefined()
    expect(model.result.windowBits).toBe(22)
    // One last meta-block carrying the whole output.
    const last = model.result.metablocks.at(-1)!
    expect(last.isLast).toBe(true)
    expect(last.dataLength).toBe(fixture.original.length)
    // q11 text uses the static dictionary.
    const dictSteps = model.steps.filter((s) => s.type === 'br:dictionary')
    expect(dictSteps.length).toBeGreaterThan(0)
    // Complex Huffman trees were read through the code-length meta-code,
    // one sub-step per individual read.
    const complexTrees = model.steps.filter((s) => s.type === 'br:tree' && s.kind === 'complex')
    expect(complexTrees.length).toBeGreaterThan(0)
    for (const type of ['br:meta-length', 'br:code-length', 'br:code-length-repeat']) {
      expect(model.steps.some((s) => s.type === type), type).toBe(true)
    }
    // Every meta-length read defines a value in 0..5.
    for (const step of model.steps) {
      if (step.type === 'br:meta-length') {
        expect(step.value).toBeGreaterThanOrEqual(0)
        expect(step.value).toBeLessThanOrEqual(5)
        expect(step.orderIndex).toBeGreaterThanOrEqual(0)
        expect(step.orderIndex).toBeLessThan(18)
      }
      if (step.type === 'br:code-length-repeat') {
        expect(step.lastSymbol - step.firstSymbol).toBe(step.delta)
      }
    }
  })

  it('decomposes simple-code reads into per-symbol steps', () => {
    const fixture = keyFixtures.get('runs')!
    const model = decodeBrotli(new Uint8Array(fixture.compressed), 'runs.br')
    expect(model.error).toBeUndefined()
    const simple = model.steps.filter((s): s is Extract<DecodeStep, { type: 'br:simple-symbol' }> => s.type === 'br:simple-symbol')
    expect(simple.length).toBeGreaterThan(0)
    // The sub-steps' symbols match the br:tree summaries that follow.
    const trees = model.steps.filter(
      (s): s is BrTreeStep & { kind: 'simple' } => s.type === 'br:tree' && s.kind === 'simple',
    )
    for (const tree of trees) {
      const syms = simple
        .filter((s) => s.group === tree.group && s.treeIndex === tree.treeIndex)
        .map((s) => s.symbol)
      expect(syms).toEqual(tree.simpleSymbols ?? [])
    }
  })

  it('carries the Huffman code on every token step', () => {
    const fixture = keyFixtures.get('text/q11')!
    const model = decodeBrotli(new Uint8Array(fixture.compressed), 'text.br')
    expect(model.error).toBeUndefined()
    for (const step of model.steps) {
      if (
        step.type === 'br:literal' ||
        step.type === 'br:command' ||
        step.type === 'br:distance'
      ) {
        expect(step.codeLength).toBeGreaterThanOrEqual(0)
        expect(step.codeLength).toBeLessThanOrEqual(15)
        if (step.codeLength > 0) {
          // The code value fits in its length.
          expect(step.huffmanCode).toBeLessThan(1 << step.codeLength)
        }
      }
    }
  })

  it('marks copied bytes (LZ77 + dictionary) as matches in the output meta', () => {
    const fixture = keyFixtures.get('text/q11')!
    const model = decodeBrotli(new Uint8Array(fixture.compressed), 'text.br')
    expect(model.error).toBeUndefined()
    const meta = buildOutputMeta(model.steps, model.output.length)
    expect(meta).not.toBeNull()
    const byteIsMatch = meta!.byteIsMatch
    let copied = 0
    let literal = 0
    for (const step of model.steps) {
      if (step.type === 'br:literal') {
        expect(byteIsMatch[step.outputStart]).toBe(0)
        literal++
      } else if (step.type === 'br:copy' || step.type === 'br:dictionary') {
        const end = step.type === 'br:copy' ? step.outputStart + step.length : step.outputEnd
        for (let b = step.outputStart; b < end; b++) {
          expect(byteIsMatch[b]).toBe(1)
        }
        copied++
      }
    }
    expect(copied).toBeGreaterThan(0)
    expect(literal).toBeGreaterThan(0)
  })

  it('reads the literal context map of a binary fixture', () => {
    const fixture = keyFixtures.get('random/q11')!
    const model = decodeBrotli(new Uint8Array(fixture.compressed), 'random.br')
    expect(model.error).toBeUndefined()
    const maps = model.steps.filter((s) => s.type === 'br:context-map')
    // Literal context map (64 entries) + distance context map (4).
    expect(maps.length).toBe(2)
    expect(maps[0]!.size).toBe(64)
    expect(maps[1]!.size).toBe(4)
    // Literals carry per-byte contexts and cover part of the output
    // (copies and dictionary words produce the rest).
    const literals = model.steps.filter((s) => s.type === 'br:literal')
    expect(literals.length).toBeGreaterThan(0)
    for (const step of literals) {
      expect(step.context).toBeGreaterThanOrEqual(0)
      expect(step.context).toBeLessThan(64)
    }
  })

  it('exercises block switching on the mixed fixture', () => {
    const fixture = keyFixtures.get('mixed')!
    const model = decodeBrotli(new Uint8Array(fixture.compressed), 'mixed.br')
    expect(model.error).toBeUndefined()
    expect(model.steps.filter((s) => s.type === 'br:block-switch').length).toBeGreaterThan(0)
    expect(model.steps.some((s) => s.type === 'br:block-types' && s.count > 1)).toBe(true)
  })

  it('produces an uncompressed meta-block for tiny random input at q0', () => {
    const fixture = keyFixtures.get('tiny-random/q0')!
    const model = decodeBrotli(new Uint8Array(fixture.compressed), 'tiny.br')
    expect(model.error).toBeUndefined()
    expect(model.steps.some((s) => s.type === 'br:uncompressed')).toBe(true)
  })
})

describe('brotli format detection', () => {
  it('detects a brotli stream', () => {
    const compressed = brotliCompressSync(Buffer.from(TEXT), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
    })
    expect(detectFormat(new Uint8Array(compressed))?.id).toBe('brotli')
  })

  it('does not claim plain text', () => {
    expect(brotliFormat.detect(Buffer.from(TEXT))).toBe(false)
  })

  it('does not claim random data', () => {
    expect(brotliFormat.detect(lcgBytes(10_000, 999))).toBe(false)
    expect(brotliFormat.detect(lcgBytes(1000, 42))).toBe(false)
  })

  it('does not claim other formats', () => {
    const gz = gzipSync(Buffer.from('hello world, hello world'))
    expect(brotliFormat.detect(new Uint8Array(gz))).toBe(false)
  })
})
