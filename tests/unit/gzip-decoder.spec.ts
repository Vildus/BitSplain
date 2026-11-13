import { describe, expect, it } from 'vitest'

import { decodeAll, buildOutputMeta, buildModel } from '@/lib/model'
import { decodeGzipSteps } from '@/lib/gzip/decode-gzip'
import type { FileModel } from '@/lib/model'
import { MAX_HUFFMAN_CODE_LENGTH } from '@/lib/huffman'

import { BitWriter, STRATEGIES, gzWrapDeflate, makeGz, randomBytes, repetitiveText } from '../helpers/gz'

function decode(gz: Uint8Array, fineSteps = false): FileModel {
  return decodeAll(gz, 'test.gz', { fineSteps })
}

describe('gzip/DEFLATE decoder — round-trip vs node zlib oracle', () => {
  it('decodes plain text (dynamic Huffman)', () => {
    const text = 'Hello, DEFLATE! This is a test of the step-by-step decoder.'
    const gz = makeGz(text)
    const model = decode(gz)
    expect(model.error).toBeUndefined()
    expect(new TextDecoder().decode(model.output)).toBe(text)
    expect(model.members).toHaveLength(1)
    expect(model.members[0]!.trailer!.crcOk).toBe(true)
    expect(model.members[0]!.trailer!.isizeOk).toBe(true)
  })

  it('decodes the empty input', () => {
    const gz = makeGz('')
    const model = decode(gz)
    expect(model.output.length).toBe(0)
    expect(model.members[0]!.trailer!.crcOk).toBe(true)
    expect(model.members[0]!.trailer!.isizeOk).toBe(true)
  })

  it('decodes incompressible random data', () => {
    const data = randomBytes(50_000, 42)
    const model = decode(makeGz(data))
    expect([...model.output]).toEqual([...data])
  })

  it('decodes highly repetitive data (lots of LZ77 matches)', () => {
    const data = repetitiveText(100_000)
    const model = decode(makeGz(data, { level: 9 }))
    expect([...model.output]).toEqual([...data])
  })

  it('decodes at every compression level', () => {
    const data = new TextEncoder().encode(
      'compression levels trade speed for ratio. '.repeat(500),
    )
    for (const level of [0, 1, 3, 6, 9]) {
      const model = decode(makeGz(data, { level }))
      expect([...model.output], `level ${level}`).toEqual([...data])
      expect(model.error).toBeUndefined()
    }
  })

  it('decodes with special strategies (fixed, huffman-only, RLE)', () => {
    const data = repetitiveText(20_000)
    for (const [name, strategy] of Object.entries(STRATEGIES)) {
      const model = decode(makeGz(data, { strategy: strategy as number | undefined }))
      expect([...model.output], `strategy ${name}`).toEqual([...data])
    }
  })

  it('fuzz: 60 randomized inputs across shapes, levels and strategies', () => {
    let seed = 1
    for (let i = 0; i < 60; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      const length = seed % 4000
      const kind = seed % 3
      const level = (seed >> 3) % 10
      const data =
        kind === 0
          ? randomBytes(length, seed)
          : kind === 1
            ? repetitiveText(length)
            : new TextEncoder().encode(
                `seed ${seed} mix of text ${'ab'.repeat(seed % 30)} and numbers ${seed % 97}. `.repeat(
                  Math.ceil(length / 50),
                ),
              )
      const gz = makeGz(data, { level })
      const model = decode(gz)
      expect(model.error, `iteration ${i} seed ${seed}`).toBeUndefined()
      expect(model.output.length, `iteration ${i} seed ${seed}`).toBe(data.length)
      expect([...model.output], `iteration ${i} seed ${seed}`).toEqual([...data])
    }
  })
})

describe('gzip container parsing', () => {
  it('parses the standard header fields', () => {
    // node's zlib has no MTIME option, so we splice one into a valid file
    // (the trailer CRC only covers the DEFLATE output, not the header).
    const gz = Uint8Array.from(makeGz('header test'))
    const mtime = 1731456000
    gz.set([mtime & 0xff, (mtime >> 8) & 0xff, (mtime >> 16) & 0xff, (mtime >> 24) & 0xff], 4)
    const model = decode(gz)
    const header = model.members[0]!.header!
    expect(header.magic).toEqual([0x1f, 0x8b])
    expect(header.cm).toBe(8)
    expect(header.flg).toBe(0)
    expect(header.mtime).toBe(mtime)
    expect(header.os).toBe(3)
  })

  it('parses multi-member files (concatenated gzip)', () => {
    const a = makeGz('first member output. ')
    const b = makeGz('second member output.')
    const model = decode(Uint8Array.from([...a, ...b]))
    expect(model.members).toHaveLength(2)
    expect(model.error).toBeUndefined()
    expect(new TextDecoder().decode(model.output)).toBe('first member output. second member output.')
    const [m0, m1] = model.members
    expect(m0!.byteEnd).toBe(a.length)
    expect(m1!.byteStart).toBe(a.length)
    expect(m1!.byteEnd).toBe(a.length + b.length)
    expect(m0!.outputEnd).toBe(m1!.outputStart)
  })

  it('ignores trailing zero padding like gzip(1)', () => {
    const gz = makeGz('padded')
    const padded = Uint8Array.from([...gz, 0, 0, 0, 0])
    const model = decode(padded)
    expect(model.error).toBeUndefined()
    expect(model.members).toHaveLength(1)
  })

  it('rejects trailing garbage with a global error', () => {
    const gz = makeGz('data')
    const garbage = Uint8Array.from([...gz, 0xde, 0xad, 0xbe, 0xef])
    const model = decode(garbage)
    expect(model.error).toMatch(/trailing data/)
    // Members still parsed and displayed.
    expect(model.members).toHaveLength(1)
    expect(new TextDecoder().decode(model.output)).toBe('data')
  })

  it('detects a corrupted CRC-32 in the trailer', () => {
    const gz = makeGz('corrupt me')
    const corrupted = Uint8Array.from(gz)
    const trailerStart = corrupted.length - 8
    corrupted[trailerStart]! ^= 0xff // flip first CRC byte
    const model = decode(corrupted)
    const trailer = model.members[0]!.trailer!
    expect(trailer.crcOk).toBe(false)
    expect(trailer.isizeOk).toBe(true)
    // The step log records the mismatch.
    const trailerStep = model.steps.find((s) => s.type === 'gzip:trailer')!
    expect(trailerStep.description).toContain('MISMATCH')
  })

  it('detects a corrupted ISIZE in the trailer', () => {
    const gz = makeGz('corrupt me')
    const corrupted = Uint8Array.from(gz)
    const isizeStart = corrupted.length - 4
    corrupted[isizeStart]! ^= 0x01
    const model = decode(corrupted)
    const trailer = model.members[0]!.trailer!
    expect(trailer.isizeOk).toBe(false)
    expect(trailer.crcOk).toBe(true)
  })

  it('emits header-field steps for every header byte', () => {
    const model = decode(makeGz('x'))
    const fields = model.steps.filter((s) => s.type === 'gzip:header-field')
    const names = fields.map((s) => (s.type === 'gzip:header-field' ? s.field : ''))
    // minimum: magic, cm, flg, mtime, xfl, os
    for (const required of ['magic', 'cm', 'flg', 'mtime', 'xfl', 'os']) {
      expect(names).toContain(required)
    }
  })
})

describe('DEFLATE block decoding', () => {
  it('parses stored blocks (level 0)', () => {
    const text = 'stored block payload - passed through verbatim'
    const model = decode(makeGz(text, { level: 0 }))
    const block = model.members[0]!.blocks[0]!
    expect(block.type).toBe('stored')
    expect(block.final).toBe(true)
    // Compare against the UTF-8 byte length, not the string length.
    expect(block.stats.outputBytes).toBe(new TextEncoder().encode(text).length)
    expect(model.steps.some((s) => s.type === 'deflate:stored-copy')).toBe(true)
  })

  it('parses fixed-Huffman blocks (Z_FIXED strategy)', () => {
    const model = decode(makeGz('fixed strategy text with some repetition repetition', {
      strategy: STRATEGIES.fixed,
    }))
    const block = model.members[0]!.blocks[0]!
    expect(block.type).toBe('fixed')
    expect(model.steps.some((s) => s.type === 'deflate:fixed-tables')).toBe(true)
  })

  it('parses dynamic-Huffman blocks including tables and repeat operators', () => {
    const model = decode(makeGz(repetitiveText(5000), { level: 9 }))
    const block = model.members[0]!.blocks[0]!
    expect(block.type).toBe('dynamic')
    expect(block.tables.hlit).toBeGreaterThanOrEqual(257)
    expect(block.tables.litlen!.entries.length).toBeGreaterThan(0)
    expect(block.tables.dist).toBeDefined()

    const stepTypes = new Set(model.steps.map((s) => s.type))
    expect(stepTypes.has('deflate:dynamic:counts')).toBe(true)
    expect(stepTypes.has('deflate:dynamic:cl-lengths')).toBe(true)
    expect(stepTypes.has('deflate:dynamic:cl-table')).toBe(true)
    expect(stepTypes.has('deflate:table')).toBe(true)

    // Repetitive data reliably produces code-length repeat operators (16/17/18).
    const repeats = model.steps.filter((s) => s.type === 'deflate:dynamic:code-length-repeat')
    expect(repeats.length).toBeGreaterThan(0)
    for (const r of repeats) {
      if (r.type !== 'deflate:dynamic:code-length-repeat') continue
      expect([16, 17, 18]).toContain(r.op)
      if (r.op === 16) {
        expect(r.repeat).toBeGreaterThanOrEqual(3)
        expect(r.repeat).toBeLessThanOrEqual(6)
      }
      if (r.op === 17) {
        expect(r.repeat).toBeGreaterThanOrEqual(3)
        expect(r.repeat).toBeLessThanOrEqual(10)
      }
      if (r.op === 18) {
        expect(r.repeat).toBeGreaterThanOrEqual(11)
        expect(r.repeat).toBeLessThanOrEqual(138)
      }
    }
  })

  it('emits literal and match token steps with full decode detail', () => {
    const model = decode(makeGz('abcabcabcabcabc'.repeat(50), { level: 9 }))
    const literals = model.steps.filter((s) => s.type === 'deflate:token:literal')
    const matches = model.steps.filter((s) => s.type === 'deflate:token:match')
    expect(literals.length).toBeGreaterThan(0)
    expect(matches.length).toBeGreaterThan(0)

    const match = matches.find((s) => s.type === 'deflate:token:match')! as Extract<
      (typeof model.steps)[number],
      { type: 'deflate:token:match' }
    >
    expect(match.length).toBeGreaterThanOrEqual(3)
    expect(match.distance).toBeGreaterThanOrEqual(1)
    expect(match.lengthSymbol).toBeGreaterThanOrEqual(257)
    expect(match.lengthSymbol).toBeLessThanOrEqual(285)
    expect(match.distSymbol).toBeGreaterThanOrEqual(0)
    expect(match.distSymbol).toBeLessThanOrEqual(29)
    // bitEnd covers the whole token: length code + extra bits + distance code + extra bits.
    expect(match.bitEnd).toBeGreaterThan(match.bitStart)
    expect(match.outputStart).toBeGreaterThanOrEqual(0)
  })

  it('enforces the 32 KiB maximum distance', () => {
    // 40 KB of random data forces distances <= 32768 when matching.
    const model = decode(makeGz(randomBytes(40_000, 7), { level: 9 }))
    for (const s of model.steps) {
      if (s.type === 'deflate:token:match') {
        expect(s.distance).toBeLessThanOrEqual(32768)
      }
    }
  })

  it('reports an error for BTYPE=11 (invalid block type)', () => {
    // Hand-craft: standard header, then BFINAL=1, BTYPE=11.
    const writer = new BitWriter()
    writer.writeBits(1, 1) // BFINAL
    writer.writeBits(3, 2) // BTYPE = 11
    const gz = gzWrapDeflate(writer.toUint8Array())
    const model = decode(gz)
    expect(model.members[0]!.error).toMatch(/block type/)
    const errorStep = model.steps.find((s) => s.type === 'decode:error')
    expect(errorStep).toBeDefined()
  })

  it('reports an error for a match reaching before the member start', () => {
    // Fixed Huffman: literal 'a', then length 3 (symbol 257, code 0000001),
    // distance 1 (symbol 0, code 00000) — distance exceeds history of 1 byte.
    const writer = new BitWriter()
    writer.writeBits(1, 1) // BFINAL
    writer.writeBits(1, 2) // BTYPE = 01 fixed
    // literal 'a' = symbol 97: 8-bit code = 97 + 0x30 = 0x91 = 10010001
    writer.writeCode('10010001')
    // length symbol 257: 7-bit code = 0000001 (256 + n where 257-256=1)
    writer.writeCode('0000001')
    // distance symbol 1: 5-bit code 00001 → base distance 2, but only
    // 1 byte of history exists → "distance too far back" error
    writer.writeCode('00001')
    const gz = gzWrapDeflate(writer.toUint8Array())
    const model = decode(gz)
    expect(model.members[0]!.error).toMatch(/distance/)
    const outputText = new TextDecoder().decode(model.output)
    expect(outputText).toBe('a')
  })

  it('reports an error for a bad stored-block NLEN', () => {
    const writer = new BitWriter()
    writer.writeBits(1, 1) // BFINAL
    writer.writeBits(0, 2) // BTYPE = 00 stored
    writer.alignToByte()
    writer.writeByte(0x05)
    writer.writeByte(0x00)
    writer.writeByte(0x00) // NLEN should be 0xFA — deliberately wrong
    writer.writeByte(0x00)
    const gz = gzWrapDeflate(writer.toUint8Array())
    const model = decode(gz)
    expect(model.members[0]!.error).toMatch(/NLEN|one/)
  })

  it('reports an unsupported compression method', () => {
    const gz = Uint8Array.from(makeGz('x'))
    const bad = Uint8Array.from(gz)
    bad[2] = 9 // CM = 9 (reserved)
    const model = decode(bad)
    expect(model.members[0]!.error).toMatch(/compression method/)
  })

  it('reports reserved FLG bits as an error', () => {
    const gz = Uint8Array.from(makeGz('x'))
    gz[3]! |= 0x80 // reserved bit
    const model = decode(gz)
    expect(model.members[0]!.error).toMatch(/reserved FLG/)
  })
})

describe('step log invariants', () => {
  const gz = makeGz(repetitiveText(3000), { level: 9 })
  const model = decode(gz, true) // with fine steps

  it('has consistent, monotonically advancing bit ranges', () => {
    // Summary steps (table built, lengths complete, tokens) re-anchor to the
    // start of the range they summarize, but the reading position itself
    // never moves backwards: bitEnd must be non-decreasing across the log.
    let lastEnd = 0
    for (const step of model.steps) {
      expect(step.bitEnd).toBeGreaterThanOrEqual(step.bitStart)
      expect(step.bitEnd).toBeGreaterThanOrEqual(lastEnd)
      lastEnd = step.bitEnd
    }
    // Fine steps cover exactly one bit each.
    for (const step of model.steps) {
      if (step.fine) expect(step.bitEnd - step.bitStart).toBe(1)
    }
  })

  it('has fine symbol-bit steps only when requested', () => {
    expect(model.steps.some((s) => s.type === 'deflate:symbol-bit')).toBe(true)
    const coarse = decode(gz, false)
    expect(coarse.steps.some((s) => s.type === 'deflate:symbol-bit')).toBe(false)
  })

  it('marks fine steps with the fine flag', () => {
    for (const step of model.steps) {
      if (step.type === 'deflate:symbol-bit') {
        expect(step.fine).toBe(true)
        expect(step.bitEnd - step.bitStart).toBe(1)
        expect(step.codeSoFar.length).toBeLessThanOrEqual(MAX_HUFFMAN_CODE_LENGTH)
      }
    }
  })

  it('covers the output bytes exactly once with token steps', () => {
    let covered = 0
    for (const step of model.steps) {
      if (step.type === 'deflate:token:literal') covered += 1
      if (step.type === 'deflate:token:match') covered += step.length
      if (step.type === 'deflate:stored-copy') covered += step.length
    }
    expect(covered).toBe(model.output.length)
  })

  it('produces a byte→step index covering every output byte', () => {
    const meta = buildOutputMeta(model)!
    expect(meta.byteStepIndex.length).toBe(model.output.length)
    for (let i = 0; i < meta.byteStepIndex.length; i++) {
      const stepIndex = meta.byteStepIndex[i]!
      expect(stepIndex).toBeGreaterThan(0)
      const step = model.steps[stepIndex]!
      if (step.type === 'deflate:token:literal') expect(step.outputStart).toBe(i)
      if (step.type === 'deflate:token:match') {
        expect(i).toBeGreaterThanOrEqual(step.outputStart)
        expect(i).toBeLessThan(step.outputStart + step.length)
      }
    }
    // Match bytes are flagged.
    const matchStep = model.steps.find((s) => s.type === 'deflate:token:match') as Extract<
      (typeof model.steps)[number],
      { type: 'deflate:token:match' }
    >
    expect(matchStep).toBeDefined()
    expect(meta.byteIsMatch[matchStep.outputStart]!).toBe(1)
  })

  it('aggregates block and member step ranges that are consistent', () => {
    for (const member of model.members) {
      expect(member.stepEnd).toBeLessThanOrEqual(model.steps.length)
      for (const block of member.blocks) {
        expect(block.stepStart).toBeGreaterThanOrEqual(member.stepStart)
        expect(block.stepEnd).toBeLessThanOrEqual(member.stepEnd)
        expect(block.outputEnd - block.outputStart).toBe(block.stats.outputBytes)
        // Every step in the block range is anchored within it.
        for (let i = block.stepStart; i < block.stepEnd; i++) {
          const step = model.steps[i]!
          expect(step.bitStart).toBeLessThan(block.bitEnd + 8 * 16)
        }
      }
      // Member output is contiguous across blocks.
      let cursor = member.outputStart
      for (const block of member.blocks) {
        expect(block.outputStart).toBe(cursor)
        cursor = block.outputEnd
      }
      expect(cursor).toBe(member.outputEnd)
    }
  })

  it('builds a working model directly from a drained generator', () => {
    const steps = [...decodeGzipSteps(gz, {})]
    const model2 = buildModel(gz, steps, 'direct.gz', false)
    expect(model2.output.length).toBe(model.output.length)
    expect(model2.members.length).toBe(model.members.length)
  })
})

describe('fine steps detail', () => {
  it('walks Huffman codes bit by bit with a growing code-so-far', () => {
    const model = decode(makeGz('aaa aaa aaa bbb'), true)
    const bits = model.steps.filter((s) => s.type === 'deflate:symbol-bit') as Extract<
      (typeof model.steps)[number],
      { type: 'deflate:symbol-bit' }
    >[]
    expect(bits.length).toBeGreaterThan(3)
    // Find a completed literal: the symbol-bit run right before it.
    const literalIndex = model.steps.findIndex((s) => s.type === 'deflate:token:literal')
    expect(literalIndex).toBeGreaterThan(0)
    const preceding = model.steps
      .slice(0, literalIndex)
      .reverse()
      .find((s) => s.type === 'deflate:symbol-bit') as Extract<
      (typeof model.steps)[number],
      { type: 'deflate:symbol-bit' }
    >
    expect(preceding.codeSoFar).toMatch(/^[01]+$/)
  })
})
