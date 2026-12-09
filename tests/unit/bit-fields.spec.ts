/**
 * Bit-field annotations: steps may carry `bitFields` — sub-ranges of the
 * step's bit range, each with a group (color) and role (fill pattern) —
 * which the Bit Stream view colors per-field. These specs pin the
 * invariants: fields live inside the step, don't overlap, and (for the
 * token steps, where every bit is accounted for) tile the whole range.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeAll } from '@/lib/model'
import type { DecodeStep } from '@/lib/steps'
import { decodePng } from '@/lib/png/png-model'
import { decodeZstd } from '@/lib/zstd/zstd-model'
import { getSampleBytes } from '../helpers/sample-bytes'
import { makeGz, repetitiveText } from '../helpers/gz'

/** Fields must sit inside the step and never overlap (any read order). */
function assertFieldsWellFormed(step: DecodeStep): void {
  const fields = [...step.bitFields!].sort((a, b) => a.bitStart - b.bitStart)
  let previousEnd = step.bitStart
  for (const field of fields) {
    expect(field.bitStart, `${step.type} field ${field.label}`).toBeGreaterThanOrEqual(previousEnd)
    expect(field.bitEnd, `${step.type} field ${field.label}`).toBeGreaterThanOrEqual(field.bitStart)
    expect(field.bitEnd, `${step.type} field ${field.label}`).toBeLessThanOrEqual(step.bitEnd)
    expect(field.bitEnd - field.bitStart, `${step.type} field ${field.label} is empty`).toBeGreaterThan(0)
    previousEnd = field.bitEnd
  }
}

/** The fields cover the step's whole range exactly (every bit owned). */
function assertFieldsTileStep(step: DecodeStep): void {
  const fields = step.bitFields!
  const covered = fields.reduce((sum, f) => sum + (f.bitEnd - f.bitStart), 0)
  expect(covered, step.type).toBe(step.bitEnd - step.bitStart)
}

function stepsOf(bytes: Uint8Array, name: string): DecodeStep[] {
  return decodeAll(bytes, name).steps
}

describe('DEFLATE bit-field annotations', () => {
  // The 'dynamic' sample: a real dynamic-block gzip with matches that
  // carry extra bits (level 9 on small inputs can pick fixed codes).
  const steps = decodeAll(getSampleBytes('dynamic')!, 'sample-dynamic.txt.gz').steps

  it('annotates every LZ77 match with length/distance code + extra fields', () => {
    const matches = steps.filter((s) => s.type === 'deflate:token:match')
    expect(matches.length).toBeGreaterThan(10)
    let sawFullLayout = 0
    for (const step of matches) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      const fields = step.bitFields!
      // First field: the literal/length code; last: distance extra.
      expect(fields[0]!.group).toBe('length')
      expect(fields[0]!.role).toBe('code')
      expect(fields[fields.length - 1]!.group).toBe('distance')
      if (step.type === 'deflate:token:match' && step.lengthExtraCount > 0 && step.distExtraCount > 0) {
        sawFullLayout++
        // The full four-field layout the feature is named for.
        expect(fields.map((f) => `${f.group}:${f.role}`)).toEqual([
          'length:code', 'length:argument', 'distance:code', 'distance:argument',
        ])
        // The argument field widths equal the recorded extra-bit counts.
        expect(fields[1]!.bitEnd - fields[1]!.bitStart).toBe(step.lengthExtraCount)
        expect(fields[3]!.bitEnd - fields[3]!.bitStart).toBe(step.distExtraCount)
      }
    }
    expect(sawFullLayout).toBeGreaterThan(0)
  })

  it('annotates literals with a single code field', () => {
    const literals = steps.filter((s) => s.type === 'deflate:token:literal')
    expect(literals.length).toBeGreaterThan(10)
    for (const step of literals) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.bitFields![0]!.group).toBe('length')
      expect(step.bitFields![0]!.role).toBe('code')
    }
  })

  it('annotates block headers (BFINAL/BTYPE) and the dynamic counts', () => {
    const headers = steps.filter((s) => s.type === 'deflate:block-start')
    expect(headers.length).toBeGreaterThan(0)
    for (const step of headers) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.bitFields!.map((f) => f.label)).toEqual(
        expect.arrayContaining([expect.stringContaining('BFINAL'), expect.stringContaining('BTYPE')]),
      )
    }
    const counts = steps.filter((s) => s.type === 'deflate:dynamic:counts')
    expect(counts.length).toBeGreaterThan(0)
    for (const step of counts) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.bitFields!.map((f) => f.group)).toEqual(['table-counts', 'table-counts', 'table-counts'])
    }
  })

  it('annotates code-length reads and repeats (code vs +n bits)', () => {
    const cl = steps.filter((s) => s.type === 'deflate:dynamic:cl-length')
    expect(cl.length).toBeGreaterThan(0)
    for (const step of cl) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.bitFields![0]!.bitEnd - step.bitFields![0]!.bitStart).toBe(3)
    }
    const repeats = steps.filter((s) => s.type === 'deflate:dynamic:code-length-repeat')
    expect(repeats.length).toBeGreaterThan(0)
    for (const step of repeats) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.bitFields!.map((f) => f.role)).toEqual(['code', 'argument'])
    }
  })

  it('annotates stored blocks (LEN and NLEN)', () => {
    // Level 0 → one stored block; the LEN/NLEN fields tile the 32 raw
    // bits (the byte-alignment padding stays unannotated by design).
    const storedSteps = stepsOf(makeGz(repetitiveText(200), { level: 0 }), 's.gz')
    const header = storedSteps.find((s) => s.type === 'deflate:stored-header')
    expect(header).toBeDefined()
    assertFieldsWellFormed(header!)
    const fields = header!.bitFields!
    expect(fields.map((f) => f.group)).toEqual(['stored-length', 'stored-check'])
    expect(fields[0]!.bitEnd - fields[0]!.bitStart).toBe(16)
    expect(fields[1]!.bitEnd - fields[1]!.bitStart).toBe(16)
    expect(fields[1]!.bitStart).toBe(fields[0]!.bitEnd)
  })
})

describe('zstd bit-field annotations (the three state streams)', () => {  const corpusFile = '/tmp/opencode/zstd-corpus/text.l3.zst'
  const available = (() => {
    try {
      readFileSync(corpusFile)
      return true
    } catch {
      return false
    }
  })()

  it.skipIf(!available)('annotates sequences with per-stream fields that tile the step', () => {
    const bytes = new Uint8Array(readFileSync(corpusFile))
    const steps = decodeZstd(bytes, 't.zst').steps
    const sequences = steps.filter((s) => s.type === 'zstd:sequence')
    expect(sequences.length).toBeGreaterThan(5)
    let sawUpdates = 0
    for (const step of sequences) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      if (step.type !== 'zstd:sequence') continue
      const groups = new Set(step.bitFields!.map((f) => f.group))
      // Every field belongs to one of the three state machines.
      for (const g of groups) {
        expect(['offset-state', 'match-length-state', 'literal-length-state']).toContain(g)
      }
      if (step.nextStateLL !== undefined) {
        sawUpdates++
        // State-update code fields (zero-bit updates emit no field).
        const codeFields = step.bitFields!.filter((f) => f.role === 'code').length
        expect(codeFields).toBeGreaterThan(0)
        expect(codeFields).toBeLessThanOrEqual(3)
      }
    }
    expect(sawUpdates).toBeGreaterThan(0)
  })

  it('annotates literal Huffman codes', () => {
    const bytes = new Uint8Array(
      readFileSync(join(process.cwd(), 'public/samples/sample-dynamic.txt.zst')),
    )
    const steps = decodeZstd(bytes, 't.zst').steps
    const literals = steps.filter((s) => s.type === 'zstd:literal')
    expect(literals.length).toBeGreaterThan(5)
    for (const step of literals) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.bitFields![0]!.group).toBe('literals')
      expect(step.bitFields![0]!.role).toBe('code')
    }
  })
})

describe('PNG bit-field annotations (the IDAT remap)', () => {
  it('remaps deflate fields into file-absolute positions', () => {
    // The PNG decoder decodes the zlib stream over the concatenated IDAT
    // bytes, then remaps step positions to file offsets. The fields must
    // follow — before the remap covered them, the legend showed but the
    // cells kept the plain highlight (fields never matched a file bit).
    const bytes = new Uint8Array(
      readFileSync(join(process.cwd(), 'public/samples/sample-photo.png')),
    )
    const steps = decodePng(bytes, 't.png').steps
    const matches = steps.filter((s) => s.type === 'deflate:token:match')
    expect(matches.length).toBeGreaterThan(5)
    for (const step of matches) {
      expect(step.bitFields!.length).toBeGreaterThan(0)
      assertFieldsWellFormed(step)
      // The fields must sit inside the IDAT data region of the file —
      // i.e. actually be file-absolute, not zlib-stream-relative.
      for (const field of step.bitFields!) {
        expect(field.bitStart).toBeGreaterThanOrEqual(step.bitStart)
        expect(field.bitEnd).toBeLessThanOrEqual(step.bitEnd)
      }
    }
  })
})
