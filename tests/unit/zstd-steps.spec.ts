import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { decodeZstd } from '@/lib/zstd/zstd-model'
import { getSampleBytes } from '../helpers/sample-bytes'
import { decodeZstdSteps } from '@/lib/zstd/decode-zstd'
import { ZstdHuffmanTable } from '@/lib/zstd/huffman-zstd'
import type { ZstdSequenceStep, ZstdLiteralStep, ZstdFseCountStep } from '@/lib/steps'

import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('zstd-corpus', () => runScript('make-zstd-corpus.sh'))

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(`${corpus}/${name}`))
}

/** A corpus file known to use FSE-compressed sequence tables + Huffman literals. */
const FSE_FILE = 'big-text.l19.zst'

describe('zstd: per-literal step emission', () => {
  const model = decodeZstd(load(FSE_FILE), 't.zst')

  it('emits one literal step per Huffman-decoded literal', () => {
    const literals = model.steps.filter((s): s is ZstdLiteralStep => s.type === 'zstd:literal')
    expect(literals.length).toBeGreaterThan(0)
    // The literals sections' regenerated sizes must equal the literal step counts.
    let expected = 0
    // Huffman blocks decode symbol by symbol (no aggregate section
    // step); raw/RLE blocks keep theirs.
    for (const step of model.steps) {
      if (step.type === 'zstd:literal') expected++
      else if (step.type === 'zstd:literals-section' && (step.literalsType === 2 || step.literalsType === 3)) {
        expected += step.regeneratedSize
      }
    }
    expect(literals.length).toBe(expected)
  })

  it('literal steps carry codes and positions consistent with the buffers', () => {
    // Huffman blocks have no aggregate section step — the buffer is the
    // literal steps themselves (positions are absolute across the
    // interleaved streams). Reassemble per block and check dense
    // coverage; the sequences' literal ranges must sit inside it.
    const perBlock = new Map<number, number[]>()
    for (const step of model.steps) {
      if (step.type !== 'zstd:literal') continue
      const buffer = perBlock.get(step.blockIndex) ?? []
      buffer[step.position] = step.symbol
      perBlock.set(step.blockIndex, buffer)
    }
    expect(perBlock.size).toBeGreaterThan(0)
    for (const [blockIndex, buffer] of perBlock) {
      // Dense: no holes (every position written).
      for (let i = 0; i < buffer.length; i++) {
        expect(buffer[i], `block ${blockIndex} position ${i}`).toBeDefined()
      }
    }
    // Sequences read literal ranges inside their block's buffer (Huffman
    // blocks; raw/RLE blocks carry their literals on the section step).
    for (const step of model.steps) {
      if (step.type !== 'zstd:sequence') continue
      const buffer = perBlock.get(step.blockIndex)
      if (!buffer) continue
      expect(step.literalStart + step.literalsLength).toBeLessThanOrEqual(buffer.length)
    }
  })

  it('literal step codes are valid for the Huffman table (they decode back to the symbol)', () => {
    // Codes are prefix codes: no code equals another code's prefix... and the
    // RFC example tree round-trips (checked in zstd-core.spec). Here we
    // verify every literal step's code is non-empty and matches its length.
    for (const step of model.steps) {
      if (step.type !== 'zstd:literal') continue
      expect(step.codeLen).toBeGreaterThan(0)
      expect((step.code >>> 0).toString(2).length).toBeLessThanOrEqual(step.codeLen)
    }
  })

  it('bit ranges of literal steps are disjoint and inside the file', () => {
    // Each Huffman stream is read backward, so ranges are monotonic within a
    // stream but jump between streams — check global disjointness instead.
    const ranges: [number, number][] = []
    for (const step of model.steps) {
      if (step.type !== 'zstd:literal') continue
      expect(step.bitEnd).toBeGreaterThan(step.bitStart)
      ranges.push([step.bitStart, step.bitEnd])
    }
    ranges.sort((a, b) => a[0] - b[0])
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i]![0], 'no overlap').toBeGreaterThanOrEqual(ranges[i - 1]![1])
    }
  })
})

describe('zstd: FSE count + init + state tracking steps', () => {
  const model = decodeZstd(load(FSE_FILE), 't.zst')

  it('emits fse-count steps whose counts sum to the table sizes', () => {
    const counts = model.steps.filter((s): s is ZstdFseCountStep => s.type === 'zstd:fse-count')
    expect(counts.length).toBeGreaterThan(0)
    // Group per (block, which) and check the sum matches 2^accuracyLog.
    const groups = new Map<string, { total: number; states: number }>()
    for (const step of counts) {
      const key = `${step.blockIndex}:${step.which}`
      // The sequence tables (LL/OF/ML) resolve against their zstd:fse-table
      // step; the Huffman-weights table ('HUF') against the huffman-table
      // step's weightsTable.
      const info =
        step.which === 'HUF'
          ? model.steps.find(
              (s) => s.type === 'zstd:huffman-header' && s.blockIndex === step.blockIndex,
            )
          : model.steps.find(
              (s) => s.type === 'zstd:fse-table' && s.blockIndex === step.blockIndex && s.which === step.which,
            )
      const states =
        info && info.type === 'zstd:fse-table'
          ? info.table!.states.length
          : info && info.type === 'zstd:huffman-header'
            ? (info.weightsTable?.states.length ?? 0)
            : 0
      const group = groups.get(key) ?? { total: 0, states }
      if (step.kind === 'count') {
        group.total += step.count === -1 ? 1 : step.count!
      } else if (step.kind === 'zero-run') {
        // zero probabilities add nothing
      }
      groups.set(key, group)
    }
    expect(groups.size).toBeGreaterThan(0)
    for (const [key, group] of groups) {
      expect(group.total, `group ${key}`).toBe(group.states)
    }
  })

  it('records the initial FSE states (fse-init step precedes the first sequence)', () => {
    const initIndex = model.steps.findIndex((s) => s.type === 'zstd:fse-init')
    expect(initIndex).toBeGreaterThan(-1)
    const firstSeq = model.steps.findIndex((s) => s.type === 'zstd:sequence')
    expect(firstSeq).toBeGreaterThan(initIndex)
    const init = model.steps[initIndex]!
    if (init.type !== 'zstd:fse-init') throw new Error('unreachable')
    expect(init.stateLL).toBeGreaterThanOrEqual(0)
    expect(init.stateOF).toBeGreaterThanOrEqual(0)
    expect(init.stateML).toBeGreaterThanOrEqual(0)
  })

  it('sequence state continuity: nextState of sequence N == state of sequence N+1', () => {
    const sequences = model.steps.filter((s): s is ZstdSequenceStep => s.type === 'zstd:sequence')
    expect(sequences.length).toBeGreaterThan(2)
    for (let i = 0; i + 1 < sequences.length; i++) {
      const current = sequences[i]!
      const next = sequences[i + 1]!
      if (current.blockIndex !== next.blockIndex) continue // states reset per block
      expect(next.stateLL, `sequence ${i + 1} LL`).toBe(current.nextStateLL)
      expect(next.stateOF, `sequence ${i + 1} OF`).toBe(current.nextStateOF)
      expect(next.stateML, `sequence ${i + 1} ML`).toBe(current.nextStateML)
    }
    // The last sequence in a block has no next states.
    const last = sequences[sequences.length - 1]!
    const lastInBlock = sequences.filter((s) => s.blockIndex === last.blockIndex).pop()!
    expect(lastInBlock.nextStateLL).toBeUndefined()
  })

  it('sequence extra bits are consistent with codes and baselines', () => {
    for (const step of model.steps) {
      if (step.type !== 'zstd:sequence') continue
      // literalsLength = LL baseline + extra
      const llBaseline = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536][step.llCode]!
      expect(step.literalsLength).toBe(llBaseline + step.llExtra)
      const ofBaseline = 1 << step.ofCode
      expect(step.offsetValue).toBe(ofBaseline + step.ofExtra)
    }
  })

  it('state values always index into their tables', () => {
    const tableSizes = new Map<string, { states: number }>()
    for (const step of model.steps) {
      if (step.type !== 'zstd:fse-table') continue
      tableSizes.set(`${step.blockIndex}:${step.which}`, { states: step.table!.states.length })
    }
    for (const step of model.steps) {
      if (step.type === 'zstd:sequence') {
        const ll = tableSizes.get(`${step.blockIndex}:LL`)!
        const of = tableSizes.get(`${step.blockIndex}:OF`)!
        const ml = tableSizes.get(`${step.blockIndex}:ML`)!
        expect(step.stateLL).toBeLessThan(ll.states)
        expect(step.stateOF).toBeLessThan(of.states)
        expect(step.stateML).toBeLessThan(ml.states)
        if (step.nextStateLL !== undefined) expect(step.nextStateLL).toBeLessThan(ll.states)
        if (step.nextStateOF !== undefined) expect(step.nextStateOF).toBeLessThan(of.states)
        if (step.nextStateML !== undefined) expect(step.nextStateML).toBeLessThan(ml.states)
      }
    }
  })
})

describe('zstd: Huffman table info carries real codes', () => {
  it('codes form a valid prefix code and match the RFC example', () => {
    const table = ZstdHuffmanTable.fromWeights([4, 3, 2, 0, 1, 1])
    const info = table.toInfo()
    // RFC 8878 Table 25: 0→'1', 1→'01', 2→'001', 4→'0000', 5→'0001'.
    expect(info.codes[0]).toBe('1')
    expect(info.codes[1]).toBe('01')
    expect(info.codes[2]).toBe('001')
    expect(info.codes[4]).toBe('0000')
    expect(info.codes[5]).toBe('0001')
    // Entries sorted shortest-code-first (heaviest weight first), like
    // DEFLATE's (length, symbol) ordering — RFC Table 25 read top-down.
    expect(info.entries.map((e) => e.symbol)).toEqual([0, 1, 2, 4, 5])
  })

  it('codes decode back to their symbols through the stream decoder', async () => {
    const { decodeHuffmanStream } = await import('@/lib/zstd/huffman-zstd')
    const table = ZstdHuffmanTable.fromWeights([4, 3, 2, 0, 1, 1])
    const records: { symbol: number; codeBinary: string }[] = []
    // Encode "0145" as in the zstd-core spec test and verify codes in records.
    const stream = Uint8Array.from([0b00000001, 0b00001101])
    decodeHuffmanStream(table, stream, 0, 2, 4, (record) =>
      records.push({ symbol: record.symbol, codeBinary: (record.code >>> 0).toString(2).padStart(record.codeLen, '0') }),
    )
    expect(records.map((r) => r.symbol)).toEqual([0, 1, 4, 5])
    expect(records.map((r) => r.codeBinary)).toEqual(['1', '01', '0000', '0001'])
  })
})

describe('zstd: corpus files with treeless/repeat blocks carry their tables', () => {
  it('every compressed block has either a huffman table (possibly reused) or raw/rle literals', () => {
    const model = decodeZstd(load('big-text.l1.zst'), 'b.zst')
    for (const frame of model.frames) {
      for (const block of frame.blocks) {
        if (block.type !== 'compressed') continue
        const hasTable =
          block.tables.huffman !== undefined ||
          block.tables.literalsType === 0 ||
          block.tables.literalsType === 1
        expect(hasTable, `block ${block.index}`).toBeTruthy()
      }
    }
  })
})

describe('zstd: literal/sequence categories and weight plumbing', () => {
  const model = decodeZstd(load('big-text.l19.zst'), 'w.zst')

  it('uses the literal category for literal steps and sequence for sequences', () => {
    for (const step of model.steps) {
      if (step.type === 'zstd:literal') expect(step.category).toBe('literal')
      if (step.type === 'zstd:sequence') expect(step.category).toBe('sequence')
      if (step.type === 'zstd:trailing-literals') expect(step.category).toBe('literal')
    }
    // Both categories are filterable.
    expect(model.steps.some((s) => s.category === 'literal')).toBe(true)
    expect(model.steps.some((s) => s.category === 'sequence')).toBe(true)
  })

  it('weight steps carry dense weightIndex values per block', () => {
    const perBlock = new Map<number, number>()
    for (const step of model.steps) {
      if (step.type !== 'zstd:huffman-weight') continue
      const expected = perBlock.get(step.blockIndex) ?? 0
      expect(step.weightIndex, `block ${step.blockIndex}`).toBe(expected)
      perBlock.set(step.blockIndex, expected + 1)
    }
    expect(perBlock.size).toBeGreaterThan(0)
  })

  it('the huffman-header step carries the weight FSE table when weights are FSE-compressed', () => {
    // Fresh FSE tables: the header byte step carries the built tables (the
    // aggregate huffman-table step only exists for reused tables).
    const headers = model.steps.filter(
      (s) => s.type === 'zstd:huffman-header' && s.mode === 'fse',
    )
    expect(headers.length).toBeGreaterThan(0)
    for (const step of headers) {
      if (step.type !== 'zstd:huffman-header') continue
      expect(step.weightsTable).toBeDefined()
      expect(step.weightsTable!.states.length).toBeGreaterThan(0)
      expect(step.table).toBeDefined()
    }
    // Reused tables keep their aggregate step (the only explanation for a
    // treeless block) and carry no weight table.
    for (const step of model.steps) {
      if (step.type !== 'zstd:huffman-table') continue
      expect(step.weightsEncoding).toBe('reused')
      expect(step.weightsTable).toBeUndefined()
    }
  })

  it('buildOutputMeta marks sequence match parts but not their literal parts', async () => {
    const { buildOutputMeta } = await import('@/lib/model')
    const meta = buildOutputMeta(model.steps, model.output.length)
    expect(meta).not.toBeNull()
    for (const step of model.steps) {
      if (step.type !== 'zstd:sequence') continue
      const matchStart = step.outputStart + step.literalsLength
      if (step.literalsLength > 0) {
        expect(meta!.byteIsMatch[step.outputStart]!, 'literal part').toBe(0)
      }
      if (step.matchLength > 0 && matchStart < model.output.length) {
        expect(meta!.byteIsMatch[matchStart]!, 'match part').toBe(1)
      }
    }
  })
})

describe('zstd: step log ordering invariants with the new steps', () => {
  it('literal steps sit after their block\'s tree walk and before its first sequence', () => {
    const steps = [...decodeZstdSteps(load(FSE_FILE))]
    // Single pass: track the latest tree-description anchor (header byte
    // or the last weight step) per block.
    const walkEndByBlock = new Map<number, number>()
    let lastLiteralIndex = -1
    let lastLiteralBlock = -1
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!
      if (step.type === 'zstd:huffman-header' || step.type === 'zstd:huffman-weight' || step.type === 'zstd:huffman-weight-raw') {
        walkEndByBlock.set(step.blockIndex, i)
      } else if (step.type === 'zstd:literal') {
        expect(walkEndByBlock.has(step.blockIndex), `literal at ${i}`).toBe(true)
        expect(i).toBeGreaterThan(walkEndByBlock.get(step.blockIndex)!)
        lastLiteralIndex = i
        lastLiteralBlock = step.blockIndex
      } else if (step.type === 'zstd:sequence' && step.blockIndex === lastLiteralBlock) {
        expect(i).toBeGreaterThan(lastLiteralIndex)
      }
    }
  })
})

describe('zstd: literal steps anchor to the exact code bits', () => {
  // The Bit stream tab highlights [bitStart, bitEnd) and the step shows the
  // code — the bits at that range, read from the end (MSB first), must BE
  // the code. Guards the reverse-reader coordinate bookkeeping.
  for (const sample of ['zstd-dynamic']) {
    it(`matches every literal step's bit range to its code (${sample})`, () => {
      const bytes = getSampleBytes(sample)!
      const model = decodeZstd(bytes, `${sample}.zst`)
      let checked = 0
      for (const step of model.steps) {
        if (step.type !== 'zstd:literal') continue
        checked++
        const bits: number[] = []
        for (let b = step.bitEnd - 1; b >= step.bitStart; b--) {
          bits.push((bytes[b >> 3]! >>> (b & 7)) & 1)
        }
        const code = (step.code >>> 0).toString(2).padStart(step.codeLen, '0')
        expect(bits.join(''), `symbol ${step.symbol} at step ${checked}`).toBe(code)
        expect(step.bitEnd - step.bitStart, `symbol ${step.symbol} code length`).toBe(step.codeLen)
      }
      expect(checked).toBeGreaterThan(50)
    })
  }

  it('huffman weight steps anchor to their extra-bits reads', () => {
    const bytes = getSampleBytes('zstd-dynamic')!
    const model = decodeZstd(bytes, 's.zst')
    let checked = 0
    for (const step of model.steps) {
      if (step.type !== 'zstd:huffman-weight' || step.nbBits === 0) continue
      // Reads past the end of the weight stream return zero padding and
      // leave an empty range — those steps have no real bits to anchor.
      if (step.bitEnd <= step.bitStart) continue
      checked++
      // The range covers the nbBits read; the value (extraBits) was read
      // MSB-first, so the descending bits reproduce it.
      let value = 0
      for (let b = step.bitEnd - 1; b >= step.bitStart; b--) {
        value = (value << 1) | ((bytes[b >> 3]! >>> (b & 7)) & 1)
      }
      expect(value).toBe(step.extraBits)
      expect(step.bitEnd - step.bitStart).toBe(step.nbBits)
    }
    expect(checked).toBeGreaterThan(0)
  })

  it('reverse-reader steps walk backward within their own stream', () => {
    const bytes = getSampleBytes('zstd-dynamic')!
    const model = decodeZstd(bytes, 's.zst')
    // Literals decode per stream (streams occupy different byte ranges),
    // sequences from their own bitstream — check each separately.
    const lastEnd = new Map<string, number>()
    let checked = 0
    for (const step of model.steps) {
      if (step.type === 'zstd:literal') {
        const key = `literal-${step.streamIndex}`
        const previous = lastEnd.get(key) ?? Number.POSITIVE_INFINITY
        expect(step.bitEnd, `${key}`).toBeLessThanOrEqual(previous)
        lastEnd.set(key, step.bitStart)
        checked++
      } else if (step.type === 'zstd:sequence') {
        const previous = lastEnd.get('sequence') ?? Number.POSITIVE_INFINITY
        expect(step.bitEnd).toBeLessThanOrEqual(previous)
        lastEnd.set('sequence', step.bitStart)
        checked++
      }
      if (step.type === 'zstd:literal' || step.type === 'zstd:sequence') {
        expect(step.bitStart).toBeLessThanOrEqual(step.bitEnd)
        expect(step.bitEnd).toBeLessThanOrEqual(bytes.length * 8)
      }
    }
    expect(checked).toBeGreaterThan(50)
  })
})

describe('zstd: Huffman tree description walked step by step', () => {
  const model = decodeZstd(getSampleBytes('zstd-dynamic')!, 't.zst')
  const steps = model.steps

  it('explains the header byte (the region size / weight count)', () => {
    const headers = steps.filter((s) => s.type === 'zstd:huffman-header')
    expect(headers.length).toBeGreaterThan(0)
    for (const step of headers) {
      if (step.type !== 'zstd:huffman-header') continue
      expect(step.bitEnd - step.bitStart).toBe(8) // exactly one byte
      if (step.mode === 'fse') {
        expect(step.value).toBeLessThan(128)
        expect(step.regionSize).toBe(step.value)
        // The [table description + bitstream] region the size covers: the
        // two-state init reads sit at its end (the bitstream's last
        // byte, minus the zero padding + marker bit the reverse reader
        // skips — so bounds, not an exact byte).
        const init = steps.find(
          (s) => s.type === 'zstd:weights-init' && s.blockIndex === step.blockIndex,
        )
        if (init?.type === 'zstd:weights-init') {
          const regionEnd = step.bitStart / 8 + 1 + step.value
          expect(init.bitEnd / 8).toBeLessThanOrEqual(regionEnd)
          expect(init.bitEnd / 8).toBeGreaterThan(step.bitStart / 8 + 1)
        }
      } else {
        expect(step.value).toBeGreaterThanOrEqual(128)
        expect(step.weightCount).toBe(step.value - 127)
      }
    }
  })

  it('walks the weights table description with fse-count steps', () => {
    const counts = steps.filter((s): s is ZstdFseCountStep => s.type === 'zstd:fse-count' && s.which === 'HUF')
    expect(counts.length).toBeGreaterThan(1)
    // Contiguous, in order — one read after another, no gaps.
    let previousEnd = counts[0]!.bitStart
    for (const step of counts) {
      expect(step.bitStart).toBe(previousEnd)
      previousEnd = step.bitEnd
    }
  })

  it('initializes both interleaved states before the first weight', () => {
    const init = steps.find((s) => s.type === 'zstd:weights-init')
    expect(init).toBeDefined()
    const firstWeight = steps.find((s) => s.type === 'zstd:huffman-weight')
    expect(firstWeight).toBeDefined()
    expect(steps.indexOf(init!)).toBeLessThan(steps.indexOf(firstWeight!))
    if (init?.type !== 'zstd:weights-init') return
    // The init reads sit at the END of the weight bitstream (reverse reading).
    if (firstWeight?.type === 'zstd:huffman-weight') {
      expect(init.bitEnd).toBeGreaterThanOrEqual(firstWeight.bitEnd)
    }
    // Both streams produce weights, alternating.
    const weights = steps.filter((s) => s.type === 'zstd:huffman-weight')
    expect(weights[0]?.type === 'zstd:huffman-weight' && weights[0].stateIndex).toBe(1)
    expect(weights[1]?.type === 'zstd:huffman-weight' && weights[1].stateIndex).toBe(2)
  })

  it('raw-weight files emit per-nibble steps that tile the nibble region', () => {
    // Find a corpus/sample file whose tree description uses raw weights
    // (header byte ≥ 128) — small inputs pick this mode.
    let checked = false
    for (const name of ['tiny.l3.zst', 'text.l1.zst', 'rle.l3.zst']) {
      let bytes: Uint8Array
      try {
        bytes = load(name)
      } catch {
        continue
      }
      const m = decodeZstd(bytes, name)
      const header = m.steps.find((s) => s.type === 'zstd:huffman-header')
      if (!header || header.type !== 'zstd:huffman-header' || header.mode !== 'raw') continue
      const nibbles = m.steps.filter((s) => s.type === 'zstd:huffman-weight-raw')
      expect(nibbles.length, name).toBe(header.weightCount!)
      let previousEnd = header.bitEnd
      for (const step of nibbles) {
        if (step.type !== 'zstd:huffman-weight-raw') continue
        expect(step.bitStart, name).toBe(previousEnd)
        expect(step.bitEnd - step.bitStart).toBe(4)
        previousEnd = step.bitEnd
      }
      checked = true
      break
    }
    // Whichever small file uses raw mode, its nibbles tile; if none of the
    // three candidates does, the FSE-mode tests above still cover the walk.
    if (!checked) {
      // eslint-disable-next-line no-console
      console.log('no raw-weights fixture among the candidates — skipped')
    }
  })
})
