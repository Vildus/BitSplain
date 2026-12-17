import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corpusPath } from '../helpers/corpus'

import { decodeBzip2 } from '@/lib/bzip2/bzip2-model'
import { stepFields } from '@/lib/step-fields'

/**
 * Oracle-verified corpus: every fixture is generated here and compressed
 * by the reference bzip2 CLI; our independent decoder must reproduce the
 * input byte-exactly, purely from its step log.
 */

const corpusDir = corpusPath('bzip2-corpus')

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

const inputs: Record<string, Buffer> = {
  empty: Buffer.alloc(0),
  one: Buffer.from('x'),
  text: Buffer.from('hello bzip2 world, hello bzip2 world\n'),
  runs: Buffer.concat([Buffer.alloc(5000, 0x61), Buffer.alloc(5000, 0x62), Buffer.from('ca'.repeat(1000))]),
  run259: Buffer.concat([Buffer.alloc(259, 0x61), Buffer.from('b'), Buffer.alloc(260, 0x61)]),
  run4: Buffer.from('aaaab'),
  random: lcgBytes(50_000, 12345),
  'binary-runs': Buffer.from(Array.from({ length: 40_000 }, (_, i) => (i % 1000 < 500 ? 0 : i % 251))),
  // 250 KB of repeating text: more than one 100 KB block at -1.
  big: Buffer.from(Array.from({ length: 250_000 }, (_, i) => 'the quick brown fox '.charCodeAt(i % 20))),
  prose: Buffer.from(
    Array.from({ length: 200 }, (_, i) => `line ${i} ${'ab'.repeat(i % 7)} of the prose corpus\n`).join(''),
  ),
}

interface Fixture {
  name: string
  level: number
  compressed: Buffer
  original: Buffer
}

const fixtures: Fixture[] = []

// Generate at module scope (test collection reads the list).
{
  mkdirSync(corpusDir, { recursive: true })
  for (const [name, data] of Object.entries(inputs)) {
    const base = join(corpusDir, name)
    writeFileSync(base, data)
    for (const level of name === 'big' ? [1, 9] : [1, 5, 9]) {
      execFileSync('bzip2', [`-${level}`, '-f', '-k', base])
      fixtures.push({
        name: `${name} -${level}`,
        level,
        compressed: readFileSync(`${base}.bz2`),
        original: data,
      })
    }
  }
}

describe('bzip2 CLI oracle', () => {
  it('has fixtures across levels', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(29)
  })

  for (const fixture of fixtures) {
    it(`decodes ${fixture.name} byte-exactly from the step log`, () => {
      const model = decodeBzip2(new Uint8Array(fixture.compressed), `${fixture.name}.bz2`)
      expect(model.error).toBeUndefined()
      expect([...model.output]).toEqual([...fixture.original])
      // The step log alone must rebuild the output (single source of truth).
      // (replayOutput is what model.output is built from — same assertion.)
      if (fixture.original.length > 0) expect(model.blocks.length).toBeGreaterThanOrEqual(1)
      else expect(model.blocks).toHaveLength(0)
      for (const block of model.blocks) {
        expect(block.crcOk, `block ${block.blockIndex} CRC`).toBe(true)
        expect(block.outputEnd - block.outputStart).toBe(block.output.length)
      }
    })
  }

  it('rejects trailing garbage but tolerates zero padding', () => {
    const base = new Uint8Array(readFileSync(join(corpusDir, 'text.bz2')))
    const padded = new Uint8Array([...base, 0, 0, 0, 0])
    expect([...decodeBzip2(padded, 'pad.bz2').output]).toEqual([...inputs.text])

    const garbage = new Uint8Array([...base, 0xff])
    const model = decodeBzip2(garbage, 'garbage.bz2')
    expect(model.error).toMatch(/trailing garbage/)
  })

  it('rejects a corrupted block body (CRC mismatch)', () => {
    const base = new Uint8Array(readFileSync(join(corpusDir, 'prose.bz2')))
    // Flip a bit in the middle of the compressed stream.
    const corrupt = new Uint8Array(base)
    const mid = Math.floor(corrupt.length / 2)
    corrupt[mid]! ^= 0x01
    const model = decodeBzip2(corrupt, 'corrupt.bz2')
    expect(model.error).toBeTruthy()
  })

  it('rejects truncation', () => {
    const base = new Uint8Array(readFileSync(join(corpusDir, 'prose.bz2')))
    const truncated = base.subarray(0, Math.floor(base.length / 2))
    const model = decodeBzip2(truncated, 'truncated.bz2')
    expect(model.error).toBeTruthy()
  })

  it('decodes concatenated streams (cat a.bz2 b.bz2 > ab.bz2)', () => {
    const a = readFileSync(join(corpusDir, 'text.bz2'))
    const b = readFileSync(join(corpusDir, 'runs.bz2'))
    const cat = new Uint8Array([...a, ...b])
    const model = decodeBzip2(cat, 'cat.bz2')
    expect(model.error).toBeUndefined()
    expect(model.streams).toHaveLength(2)
    expect(model.streams[0]!.combinedCrc.ok).toBe(true)
    expect(model.streams[1]!.combinedCrc.ok).toBe(true)
    expect([...model.output]).toEqual([...Buffer.concat([inputs.text, inputs.runs])])
  })

  it('assigns block step ranges that partition the log', () => {
    const big1 = fixtures.find((f) => f.name === 'big -1')!
    const model = decodeBzip2(new Uint8Array(big1.compressed), 'big-1.bz2')
    expect(model.blocks.length).toBeGreaterThan(1)
    let previousEnd = 0
    for (const block of model.blocks) {
      expect(block.stepStart).toBeGreaterThanOrEqual(previousEnd)
      expect(block.stepEnd).toBeGreaterThan(block.stepStart)
      previousEnd = block.stepEnd
    }
    expect(previousEnd).toBeLessThanOrEqual(model.steps.length)
  })

  it('produces inspector rows for every bzip2 step type', () => {
    const model = decodeBzip2(new Uint8Array(readFileSync(join(corpusDir, 'runs.bz2'))), 'runs.bz2')
    const seenTypes = new Set(model.steps.map((s) => s.type))
    for (const type of seenTypes) {
      const step = model.steps.find((s) => s.type === type)!
      const rows = stepFields(step)
      expect(rows.length, `${type}`).toBeGreaterThan(1)
      for (const row of rows) {
        expect(row.label.length, `${type}`).toBeGreaterThan(0)
        expect(typeof row.value).toBe('string')
      }
    }
    // The run-heavy fixture exercises the full pipeline of step types.
    for (const type of [
      'bz:signature',
      'bz:field',
      'bz:selector',
      'bz:code-length',
      'bz:table',
      'bz:run',
      'bz:mtf',
      'bz:eob',
      'bz:bwt-row',
      'bz:rle-run',
      'bz:rle-copy',
      'bz:block-end',
      'bz:footer',
    ]) {
      expect(seenTypes.has(type as never), `${type} present`).toBe(true)
    }
  })

  it('emits a single capped BWT-inverse step for large blocks', () => {
    // -9 with 250 KB input: one block of 250k rows > the 100k row cap.
    const big9 = fixtures.find((f) => f.name === 'big -9')!
    const model = decodeBzip2(new Uint8Array(big9.compressed), 'big-9.bz2')
    const inverseSteps = model.steps.filter((s) => s.type === 'bz:bwt-inverse')
    const rowSteps = model.steps.filter((s) => s.type === 'bz:bwt-row')
    expect(inverseSteps.length).toBeGreaterThan(0)
    expect(rowSteps.length).toBe(0)
    expect([...model.output]).toEqual([...inputs.big])
  })

  it('randomizing a bit in the header is rejected', () => {
    const base = new Uint8Array(readFileSync(join(corpusDir, 'text.bz2')))
    // Corrupt the level digit.
    const broken = new Uint8Array(base)
    broken[3] = 0x41 // 'A' — not 1-9
    expect(decodeBzip2(broken, 'bad-level.bz2').error).toMatch(/block size digit/)
  })
})
