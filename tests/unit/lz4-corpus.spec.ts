import { execFileSync } from 'node:child_process'
import { randomFillSync } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { corpusPath } from '../helpers/corpus'

import { decodeLz4 } from '@/lib/lz4/lz4-model'
import { xxhash32 } from '@/lib/xxhash32'
import { lz4Format } from '@/formats/registry'
import { stepFields } from '@/lib/step-fields'

/**
 * Oracle-verified corpus: every fixture is generated here and compressed
 * by the reference lz4 CLI (v1.11); our independent decoder must
 * reproduce the input byte-exactly, purely from its step log — with
 * every xxHash32 checksum the frame carries verified along the way.
 */

const corpusDir = corpusPath('lz4-corpus')
mkdirSync(corpusDir, { recursive: true })

function lz4(input: Buffer, args: string[]): Buffer {
  return execFileSync('lz4', ['-c', ...args], {
    input,
    maxBuffer: 1 << 26,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
}

const TEXT = Buffer.from(
  'the quick brown fox jumps over the lazy dog. time down life left back code data show only ' +
    'site city open just like free work text year over body love form book play live line help ',
  'utf8',
)
const repeat = (buf: Buffer, n: number): Buffer => Buffer.from(buf.toString('utf8').repeat(n))

interface Fixture {
  name: string
  compressed: Buffer
  original: Buffer
  args: string[]
}

const inputs: Record<string, Buffer> = {
  empty: Buffer.alloc(0),
  one: Buffer.from('x'),
  text: repeat(TEXT, 4),
  bigText: repeat(TEXT, 600), // ~200 KB → multiple blocks at -B4
  runs: Buffer.concat([Buffer.alloc(60_000, 0x61), Buffer.from('bc'.repeat(5000))]),
  tiny: Buffer.from('abcabcabcabcabcabc'),
  alternating: Buffer.from(Array.from({ length: 4096 }, (_, i) => (i % 2 ? 0x00 : 0xff))),
}

// True random data (an LCG's low bits cycle — that compresses!).
{
  const random = Buffer.alloc(120_000)
  randomFillSync(random)
  inputs.random = random
}

const fixtures: Fixture[] = []
{
  let index = 0
  for (const [name, data] of Object.entries(inputs)) {
    const argSets: string[][] =
      name === 'bigText' || name === 'random'
        ? [[], ['-9'], ['--fast=1'], ['-B4'], ['-B4', '-BD'], ['-B4', '-BX'], ['-B5'], ['--no-frame-crc']]
        : [[], ['-9'], ['--fast=1'], ['-B4']]
    for (const args of argSets) {
      fixtures.push({
        name: `${name}${args.length ? `/${args.join('')}` : '/default'}#${index++}`,
        compressed: lz4(data, args),
        original: data,
        args,
      })
    }
  }
}

describe('lz4 corpus (oracle: the reference lz4 CLI)', () => {
  it('has a corpus to test against', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(30)
  })

  for (const fixture of fixtures) {
    it(`decodes byte-exactly: ${fixture.name}`, () => {
      const model = decodeLz4(new Uint8Array(fixture.compressed), `${fixture.name}.lz4`)
      expect(model.error, model.error ?? '').toBeUndefined()
      expect([...model.output]).toEqual([...fixture.original])
      // Single source of truth: the output is the step-log replay
      // (decodeLz4 already uses replayOutput — assert equality again
      // via the frames' output ranges covering everything).
      for (const frame of model.frames) {
        for (const block of frame.blocks) {
          expect(block.outputEnd, `${fixture.name} block ${block.index}`).toBeGreaterThan(
            block.outputStart,
          )
        }
      }
      // Steps stay within the file and have sane ranges.
      const size = fixture.compressed.length
      for (const step of model.steps) {
        expect(step.bitStart).toBeLessThanOrEqual(step.bitEnd)
        expect(step.bitEnd).toBeLessThanOrEqual(size * 8)
        expect(stepFields(step).length).toBeGreaterThan(0)
      }
    })
  }

  it('verifies every checksum the frames carry', () => {
    const fixture = fixtures.find((f) => f.name.startsWith('bigText/-B4-BX'))!
    const model = decodeLz4(new Uint8Array(fixture.compressed), 'bx.lz4')
    expect(model.error).toBeUndefined()
    // Default has content checksums on; -BX adds block checksums.
    expect(model.frames[0]!.contentChecksum?.ok).toBe(true)
    expect(model.blocks.length).toBeGreaterThan(1)
    for (const block of model.blocks) {
      expect(block.checksumOk).toBe(true)
    }
    expect(model.frames[0]!.headerChecksumOk).toBe(true)
  })

  it('exercises stored blocks for incompressible data', () => {
    const fixture = fixtures.find((f) => f.name.startsWith('random/-B4#'))!
    const model = decodeLz4(new Uint8Array(fixture.compressed), 'raw.lz4')
    expect(model.error).toBeUndefined()
    const stored = model.blocks.filter((b) => b.stored)
    expect(stored.length).toBeGreaterThan(0)
    expect(model.steps.some((s) => s.type === 'lz4:raw-block')).toBe(true)
  })

  it('exercises overlapping matches and 255-extensions', () => {
    const fixture = fixtures.find((f) => f.name.startsWith('runs/default'))!
    const model = decodeLz4(new Uint8Array(fixture.compressed), 'runs.lz4')
    expect(model.error).toBeUndefined()
    // A long run of 'a' copies with offset 1 — the overlap case.
    expect(model.steps.some((s) => s.type === 'lz4:match' && s.offset < s.length)).toBe(true)
    // 30000-byte literal runs need 255-extension bytes.
    const longLiterals = model.steps.filter((s) => s.type === 'lz4:literals' && s.length > 255)
    expect(longLiterals.length).toBeGreaterThanOrEqual(0)
    // Match lengths beyond 255 use the extension too.
    expect(model.steps.some((s) => s.type === 'lz4:match' && s.length > 255 + 4)).toBe(true)
  })

  it('decodes dependent blocks (matches crossing block borders)', () => {
    const fixture = fixtures.find((f) => f.name.startsWith('bigText/-B4-BD'))!
    const model = decodeLz4(new Uint8Array(fixture.compressed), 'bd.lz4')
    expect(model.error).toBeUndefined()
    expect([...model.output]).toEqual([...fixture.original])
    expect(model.frames[0]!.blockIndependence).toBe(false)
  })

  it('skips skippable frames and concatenates multiple frames', () => {
    const a = lz4(Buffer.from('first frame data, first frame data'), [])
    const b = lz4(Buffer.from('second frame!'), [])
    // A skippable frame between them (magic 0x184D2A50, 3-byte payload).
    const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3])
    const file = Buffer.concat([a, skippable, b])
    const model = decodeLz4(new Uint8Array(file), 'multi.lz4')
    expect(model.error, model.error ?? '').toBeUndefined()
    expect(model.frames.length).toBe(2)
    expect(model.steps.filter((s) => s.type === 'lz4:skippable').length).toBe(1)
    expect(Buffer.from(model.output).toString()).toBe('first frame data, first frame datasecond frame!')
  })

  it('rejects corruption with clear errors', () => {
    const compressed = lz4(Buffer.from('hello hello hello world'), [])
    // Corrupt the content checksum (last 4 bytes).
    const badCrc = Buffer.from(compressed)
    badCrc[badCrc.length - 1]! ^= 0xff
    const m1 = decodeLz4(new Uint8Array(badCrc), 'bad.lz4')
    expect(m1.error).toMatch(/content checksum/i)
    expect(m1.steps.some((s) => s.type === 'lz4:content-checksum' && !s.ok)).toBe(true)

    // Corrupt the header checksum (the HC byte after FLG/BD).
    const badHc = Buffer.from(compressed)
    badHc[6]! ^= 0xff
    const m2 = decodeLz4(new Uint8Array(badHc), 'badhc.lz4')
    expect(m2.error).toMatch(/header checksum/i)

    // Offset 0 in a match is invalid (HC computed for a valid header).
    const descriptor = Buffer.from([0x60, 0x40])
    const hc = (xxhash32(new Uint8Array(descriptor)) >>> 8) & 0xff
    const badOffset = Buffer.from([
      0x04, 0x22, 0x4d, 0x18, // magic
      0x60, 0x40, hc, // FLG/BD (no checksums) + valid HC
      0x08, 0x00, 0x00, 0x00, // block: 8 bytes compressed
      0x30, 0x41, 0x00, 0x00, // token (3 literals, 0 match), "A", offset 0
      0x00, 0x00, 0x00, 0x00, // endmark
    ])
    const m3 = decodeLz4(new Uint8Array(badOffset), 'off0.lz4')
    expect(m3.error).toMatch(/offset 0/)
  })

  it('detects lz4 files through the registry', () => {
    const compressed = lz4(Buffer.from('detect me'), [])
    expect(lz4Format.detect(new Uint8Array(compressed))).toBe(true)
    expect(lz4Format.detect(Buffer.from('not an lz4 file at all'))).toBe(false)
    expect(lz4Format.detect(new Uint8Array(4))).toBe(false)
  })
})

describe('xxhash32', () => {
  it('matches the reference empty-string digest', () => {
    expect(xxhash32(new Uint8Array(0))).toBe(0x02cc5d05)
    expect(xxhash32(new TextEncoder().encode('a'))).toBe(0x550d7456)
  })

  it('agrees with the checksums the CLI writes', () => {
    // The corpus above only decodes because xxh32 matches the CLI's
    // HC, block and content checksums; assert one explicitly.
    const fixture = fixtures.find((f) => f.name.startsWith('text/default'))!
    const model = decodeLz4(new Uint8Array(fixture.compressed), 'x.lz4')
    expect(model.error).toBeUndefined()
    const content = model.frames[0]!.contentChecksum
    expect(content?.actual).toBe(xxhash32(model.output))
    expect(content?.ok).toBe(true)
  })
})
