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

import { fieldsOfStep } from '@/lib/bit-fields'
import { decodeAll } from '@/lib/model'
import type { DecodeStep } from '@/lib/steps'
import { decodeBrotli } from '@/lib/brotli/brotli-model'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeFlac, openFlacSegment } from '@/lib/flac/flac-model'
import { decodeJpeg, openJpegScan } from '@/lib/jpeg/jpeg-model'
import { decodeLz4 } from '@/lib/lz4/lz4-model'
import { decodeMp3, openMp3Segment } from '@/lib/mp3/mp3-model'
import { decodePng } from '@/lib/png/png-model'
import { decodeZstd } from '@/lib/zstd/zstd-model'
import { decodeWebp } from '@/lib/webp/webp-model'
import { getSampleBytes } from '../helpers/sample-bytes'
import { makeGz, repetitiveText } from '../helpers/gz'

/** The step's fields — derived for hot steps, materialized for cold. */
function fieldsOf(step: DecodeStep) {
  return fieldsOfStep(step)
}

/** Fields must sit inside the step and never overlap (any read order). */
function assertFieldsWellFormed(step: DecodeStep): void {
  const fields = [...fieldsOf(step)].sort((a, b) => a.bitStart - b.bitStart)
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
  const fields = fieldsOf(step)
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
      const fields = fieldsOf(step)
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
      expect(fieldsOf(step)[0]!.group).toBe('length')
      expect(fieldsOf(step)[0]!.role).toBe('code')
    }
  })

  it('annotates block headers (BFINAL/BTYPE) and the dynamic counts', () => {
    const headers = steps.filter((s) => s.type === 'deflate:block-start')
    expect(headers.length).toBeGreaterThan(0)
    for (const step of headers) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.localFieldColors).toBe(true)
      // BFINAL and BTYPE are separate fields with their own colors.
      expect(fieldsOf(step).map((f) => f.group)).toEqual(['bfinal', 'btype'])
      expect(fieldsOf(step).map((f) => f.bitEnd - f.bitStart)).toEqual([1, 2])
      expect(fieldsOf(step).map((f) => f.label)).toEqual(
        expect.arrayContaining([expect.stringContaining('BFINAL'), expect.stringContaining('BTYPE')]),
      )
    }
    const counts = steps.filter((s) => s.type === 'deflate:dynamic:counts')
    expect(counts.length).toBeGreaterThan(0)
    for (const step of counts) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.localFieldColors).toBe(true)
      expect(fieldsOf(step).map((f) => f.group)).toEqual(['hlit', 'hdist', 'hclen'])
      // 5 + 5 + 4 bits.
      expect(fieldsOf(step).map((f) => f.bitEnd - f.bitStart)).toEqual([5, 5, 4])
    }
  })

  it('annotates code-length reads and repeats (code vs +n bits)', () => {
    const cl = steps.filter((s) => s.type === 'deflate:dynamic:cl-length')
    expect(cl.length).toBeGreaterThan(0)
    for (const step of cl) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(fieldsOf(step)[0]!.bitEnd - fieldsOf(step)[0]!.bitStart).toBe(3)
    }
    const repeats = steps.filter((s) => s.type === 'deflate:dynamic:code-length-repeat')
    expect(repeats.length).toBeGreaterThan(0)
    for (const step of repeats) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(fieldsOf(step).map((f) => f.role)).toEqual(['code', 'argument'])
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

describe('zstd bit-field annotations (the three state streams)', () => {
  const corpusFile = join(
    ensureCorpus('zstd-corpus', () => runScript('make-zstd-corpus.sh')),
    'text.l3.zst',
  )

  it('annotates sequences with per-stream fields that tile the step', () => {
    const bytes = new Uint8Array(readFileSync(corpusFile))
    const steps = decodeZstd(bytes, 't.zst').steps
    const sequences = steps.filter((s) => s.type === 'zstd:sequence')
    expect(sequences.length).toBeGreaterThan(5)
    let sawUpdates = 0
    for (const step of sequences) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      if (step.type !== 'zstd:sequence') continue
      const groups = new Set(fieldsOf(step).map((f) => f.group))
      // Every field belongs to one of the three state machines.
      for (const g of groups) {
        expect(['offset-state', 'match-length-state', 'literal-length-state']).toContain(g)
      }
      if (step.nextStateLL !== undefined) {
        sawUpdates++
        // State-update code fields (zero-bit updates emit no field).
        const codeFields = fieldsOf(step).filter((f) => f.role === 'code').length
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
      expect(fieldsOf(step)[0]!.group).toBe('literals')
      expect(fieldsOf(step)[0]!.role).toBe('code')
    }
  })
})

describe('PNG bit-field annotations (the IDAT remap)', () => {  it('remaps deflate fields into file-absolute positions', () => {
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
      expect(fieldsOf(step).length).toBeGreaterThan(0)
      assertFieldsWellFormed(step)
      // The fields must sit inside the IDAT data region of the file —
      // i.e. actually be file-absolute, not zlib-stream-relative.
      for (const field of fieldsOf(step)) {
        expect(field.bitStart).toBeGreaterThanOrEqual(step.bitStart)
        expect(field.bitEnd).toBeLessThanOrEqual(step.bitEnd)
      }
    }
  })
})

describe('zstd block headers and FSE state init', () => {
  const corpusFile = join(
    ensureCorpus('zstd-corpus', () => runScript('make-zstd-corpus.sh')),
    'text.l3.zst',
  )

  it('splits the 24-bit block header into Last_Block / Block_Type / Block_Size', () => {
    const bytes = new Uint8Array(
      readFileSync(join(process.cwd(), 'public/samples/sample-dynamic.txt.zst')),
    )
    const headers = decodeZstd(bytes, 't.zst').steps.filter((s) => s.type === 'zstd:block-header')
    expect(headers.length).toBeGreaterThan(0)
    for (const step of headers) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      // Locally colored: the three meanings get distinct colors in this
      // step, regardless of any global palette.
      expect(step.localFieldColors).toBe(true)
      expect(fieldsOf(step).map((f) => f.group)).toEqual(['last-block', 'block-type', 'block-size'])
      // Widths: 1 + 2 + 21 = 24 bits.
      expect(fieldsOf(step).map((f) => f.bitEnd - f.bitStart)).toEqual([1, 2, 21])
    }
  })

  it('labels the three state initializations in the fse-init step', () => {
    const bytes = new Uint8Array(readFileSync(corpusFile))
    const inits = decodeZstd(bytes, 't.zst').steps.filter((s) => s.type === 'zstd:fse-init')
    expect(inits.length).toBeGreaterThan(0)
    for (const step of inits) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      // One field per state machine, in LL → OF → ML reading order.
      expect(fieldsOf(step).map((f) => f.group)).toEqual([
        'literal-length-state', 'offset-state', 'match-length-state',
      ])
    }
  })
})

describe('JPEG bit-field annotations (category code vs amplitude bits)', () => {
  // JPEG scans decode lazily — the entropy-coded steps live on the scan.
  const jpegModel = decodeJpeg(
    new Uint8Array(readFileSync(join(process.cwd(), 'public/samples/sample-photo.jpg'))),
    't.jpg',
  )
  const steps = openJpegScan(
    new Uint8Array(readFileSync(join(process.cwd(), 'public/samples/sample-photo.jpg'))),
    jpegModel,
    0,
  )!.steps

  it('annotates DC coefficients (category code + amplitude)', () => {
    const dcs = steps.filter((s) => s.type === 'jpeg:dc')
    expect(dcs.length).toBeGreaterThan(20)
    let sawAmplitude = 0
    for (const step of dcs) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      if (step.type === 'jpeg:dc' && step.magnitudeCategory > 0) {
        sawAmplitude++
        expect(fieldsOf(step).map((f) => `${f.group}:${f.role}`)).toEqual(['jpeg-dc:code', 'jpeg-dc:argument'])
        // The amplitude field's width is the category.
        expect(fieldsOf(step)[1]!.bitEnd - fieldsOf(step)[1]!.bitStart).toBe(step.magnitudeCategory)
      }
    }
    expect(sawAmplitude).toBeGreaterThan(0)
  })

  it('annotates AC coefficients (run/size code + amplitude)', () => {
    const acs = steps.filter((s) => s.type === 'jpeg:ac')
    expect(acs.length).toBeGreaterThan(20)
    let sawAmplitude = 0
    for (const step of acs) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      if (step.type === 'jpeg:ac' && step.size > 0 && step.natural >= 0) {
        sawAmplitude++
        expect(fieldsOf(step).map((f) => `${f.group}:${f.role}`)).toEqual(['jpeg-ac:code', 'jpeg-ac:argument'])
        expect(fieldsOf(step)[1]!.bitEnd - fieldsOf(step)[1]!.bitStart).toBe(step.size)
      }
    }
    expect(sawAmplitude).toBeGreaterThan(0)
  })
})

describe('LZ4 bit-field annotations (token nibbles, offset, extensions)', () => {
  const steps = decodeLz4(
    new Uint8Array(readFileSync(join(process.cwd(), 'public/samples/sample-lz4.txt.lz4'))),
    't.lz4',
  ).steps

  it('splits the token byte into its two nibbles (+ extensions)', () => {
    const tokens = steps.filter((s) => s.type === 'lz4:token')
    expect(tokens.length).toBeGreaterThan(3)
    for (const step of tokens) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(fieldsOf(step).slice(0, 2).map((f) => f.group)).toEqual(['lz4-literals', 'lz4-match'])
      // The two nibbles are 4 bits each, byte-aligned.
      expect(fieldsOf(step)[0]!.bitEnd - fieldsOf(step)[0]!.bitStart).toBe(4)
      expect(fieldsOf(step)[1]!.bitEnd - fieldsOf(step)[1]!.bitStart).toBe(4)
    }
  })

  it('splits matches into offset + length extensions', () => {
    const matches = steps.filter((s) => s.type === 'lz4:match')
    expect(matches.length).toBeGreaterThan(3)
    for (const step of matches) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(fieldsOf(step)[0]!.group).toBe('lz4-offset')
      expect(fieldsOf(step)[0]!.bitEnd - fieldsOf(step)[0]!.bitStart).toBe(16)
    }
  })
})

describe('FLAC bit-field annotations (Rice quotient vs remainder)', () => {
  it('labels the unary quotient and the k remainder bits', () => {
    const bytes = new Uint8Array(readFileSync(join(process.cwd(), 'public/samples/sample-chords.flac')))
    const container = decodeFlac(bytes, 't.flac')
    // A segment of 4 frames (the app's default): thousands of samples,
    // decoded fast even under full-suite parallel load.
    const model = openFlacSegment(bytes, container, 0, 4)!
    const residuals = model.steps.filter(
      (s) => s.type === 'flac:sample' && (s as { kind?: string }).kind === 'residual',
    )
    expect(residuals.length).toBeGreaterThan(20)
    let sawRemainder = 0
    for (const step of residuals) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(fieldsOf(step)[0]!.group).toBe('rice-quotient')
      if (fieldsOf(step).length > 1) {
        sawRemainder++
        expect(fieldsOf(step)[1]!.group).toBe('rice-remainder')
        // The remainder width is the partition's k.
        expect(fieldsOf(step)[1]!.bitEnd - fieldsOf(step)[1]!.bitStart).toBe(
          (step as { riceParameter?: number }).riceParameter,
        )
      }
    }
    expect(sawRemainder).toBeGreaterThan(0)
  })
})

describe('MP3 bit-field annotations (header, side info, scalefactors, reservoir)', () => {
  const bytes = new Uint8Array(readFileSync(join(process.cwd(), 'public/samples/sample-chords.mp3')))
  const model = decodeMp3(bytes, 't.mp3')
  const segment = openMp3Segment(bytes, model, 0, 8)!

  it('splits the 32-bit frame header into its 13 fields', () => {
    const headers = segment.steps.filter((s) => s.type === 'mp3:frame-header')
    expect(headers.length).toBeGreaterThan(0)
    for (const step of headers) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.localFieldColors).toBe(true)
      const fields = fieldsOf(step)
      expect(fields.length).toBe(13)
      // sync(11) version(2) layer(2) protection(1) bitrate(4) rate(2)
      // padding(1) private(1) mode(2) modeExt(2) copyright(1)
      // original(1) emphasis(2) = 32 bits.
      expect(fields.map((f) => f.bitEnd - f.bitStart)).toEqual([
        11, 2, 2, 1, 4, 2, 1, 1, 2, 2, 1, 1, 2,
      ])
      expect(fields[0]!.label).toContain('sync')
      // The labels carry the decoded meanings.
      expect(fields.map((f) => f.label).join(' ')).toContain(`${step.bitrateKbps} kbps`)
      expect(fields.map((f) => f.label).join(' ')).toContain(step.channelMode)
    }
  })

  it('splits the side info into its read-order fields (both branches)', () => {
    const sides = segment.steps.filter((s) => s.type === 'mp3:side-info')
    expect(sides.length).toBeGreaterThan(4)
    let sawWindow = 0
    for (const step of sides) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(step.localFieldColors).toBe(true)
      const fields = fieldsOf(step)
      expect(fields[0]!.label).toContain('part2_3_length')
      expect(fields[1]!.label).toContain('big_values')
      expect(fields[2]!.label).toContain('global_gain')
      expect(fields[3]!.label).toContain('scalefac_compress')
      if (step.windowSwitching) {
        sawWindow++
        expect(fields.map((f) => f.label).join(' ')).toContain('block_type')
        expect(fields.map((f) => f.label).join(' ')).toContain('subblock_gain')
      } else {
        expect(fields.map((f) => f.label).join(' ')).toContain('region0_count')
      }
      expect(fields[fields.length - 1]!.label).toContain('count1table')
    }
    expect(sawWindow).toBeGreaterThan(0)
  })

  it('annotates each scalefactor value with its band (per group color)', () => {
    const scfs = segment.steps.filter((s) => s.type === 'mp3:scf')
    expect(scfs.length).toBeGreaterThan(8)
    let sawEmpty = 0
    for (const step of scfs) {
      expect(step.localFieldColors).toBe(true)
      const fields = fieldsOf(step)
      if (step.bits === 0) {
        sawEmpty++
        expect(fields.length).toBe(0)
        continue
      }
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(fields.length).toBe(step.values.length)
      // Every value's field is slen bits wide and labeled with its band.
      for (let k = 0; k < fields.length; k++) {
        expect(fields[k]!.bitEnd - fields[k]!.bitStart).toBe(step.bits)
        expect(fields[k]!.group).toBe(`scf g${step.group}`)
        expect(fields[k]!.label).toBe(`band ${step.bandStart + k} = ${step.values[k]} (${step.bits} bits)`)
      }
    }
    expect(sawEmpty).toBeGreaterThan(0)
  })

  it('anchors the reservoir step on the main_data_begin side-info bits', () => {
    const reservoirs = segment.steps.filter((s) => s.type === 'mp3:reservoir')
    expect(reservoirs.length).toBeGreaterThan(0)
    for (const step of reservoirs) {
      const frame = segment.frames.find((f) => f.index === step.frameIndex)!
      const sideInfoStart = frame.byteStart + 4 + (frame.header.protectedByCrc ? 2 : 0)
      // NOT the frame header: the anchor is the side info's first bits.
      expect(step.bitStart).toBe(sideInfoStart * 8)
      expect(step.bitFields).toBeDefined()
      const fields = step.bitFields!
      // MPEG-1: main_data_begin (9) + the private/scfsi block behind it.
      expect(fields[0]!.bitEnd - fields[0]!.bitStart).toBe(9)
      expect(fields[0]!.label).toContain(`main_data_begin = ${step.mainDataBegin}`)
      expect(fields.length).toBe(2)
      expect(fields[1]!.label).toContain('scfsi')
      assertFieldsWellFormed(step)
    }
  })

  it('spells out the Huffman code in the file bits at the field positions', () => {
    // Pins the bit-numbering convention: the highlighted cells must be
    // the code's own bits, MSB first (a mirrored numbering would light
    // up the wrong cells within each byte).
    const huffs = segment.steps.filter(
      (s): s is Extract<DecodeStep, { type: 'mp3:huffman' }> =>
        s.type === 'mp3:huffman' && s.codeLen > 0,
    )
    expect(huffs.length).toBeGreaterThan(50)
    let checked = 0
    for (const step of huffs) {
      const codeField = fieldsOf(step)[0]!
      let actual = ''
      for (let abs = codeField.bitStart; abs < codeField.bitEnd; abs++) {
        const byte = bytes[Math.floor(abs / 8)]!
        actual += (byte >> (7 - (abs % 8))) & 1
      }
      expect(actual, `f${step.frameIndex} g${step.granule} code`).toBe(
        step.code.toString(2).padStart(step.codeLen, '0'),
      )
      checked++
    }
    expect(checked).toBeGreaterThan(50)
  })
})

describe('Brotli bit-field annotations (distance code vs extra bits)', () => {
  it('labels distance codes and their extra bits', () => {
    const steps = decodeBrotli(
      new Uint8Array(readFileSync(join(process.cwd(), 'public/samples/sample-brotli.txt.br'))),
      't.br',
    ).steps
    const distances = steps.filter((s) => s.type === 'br:distance')
    expect(distances.length).toBeGreaterThan(5)
    let sawExtra = 0
    for (const step of distances) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      expect(fieldsOf(step)[0]!.group).toBe('br-distance')
      expect(fieldsOf(step)[0]!.role).toBe('code')
      if (fieldsOf(step).length > 1) {
        sawExtra++
        expect(fieldsOf(step)[1]!.role).toBe('argument')
      }
    }
    expect(sawExtra).toBeGreaterThan(0)
  })
})

describe('WebP bit-field annotations', () => {
  const model = decodeWebp(getSampleBytes('webp-photo')!, 'sample-photo.webp')
  const steps = model.steps

  it('splits the code-length repeat into code + extra bits', () => {
    const repeats = steps.filter((s) => s.type === 'webp:code-length-repeat')
    expect(repeats.length).toBeGreaterThan(0)
    for (const step of repeats) {
      assertFieldsWellFormed(step)
      assertFieldsTileStep(step)
      const fields = fieldsOf(step)
      // The trailing extra bits are the argument; the repeat op is coded.
      expect(fields[fields.length - 1]!.role).toBe('argument')
      if (fields.length === 2) expect(fields[0]!.role).toBe('code')
    }
  })

  it('annotates the code-length reads as single code fields', () => {
    const reads = steps.filter((s) => s.type === 'webp:code-length')
    expect(reads.length).toBeGreaterThan(0)
    for (const step of reads) {
      if (step.bitEnd > step.bitStart) {
        assertFieldsWellFormed(step)
        assertFieldsTileStep(step)
        expect(fieldsOf(step)[0]!.group).toBe('code-length')
      }
    }
  })

  it('tiles literal pixels with the four channel codes', () => {
    const literals = steps.filter(
      (s) => s.type === 'webp:pixel:literal' && s.image === 'main',
    )
    for (const step of literals.slice(0, 200)) {
      assertFieldsWellFormed(step)
      // Zero-bit single-leaf codes legitimately leave the range empty.
      if (step.bitEnd > step.bitStart) assertFieldsTileStep(step)
    }
  })

  it('tiles copy steps with length/distance codes and extra bits', () => {
    const copies = steps.filter((s) => s.type === 'webp:pixel:copy' && s.image === 'main')
    expect(copies.length).toBeGreaterThan(0)
    for (const step of copies) {
      assertFieldsWellFormed(step)
      if (step.bitEnd > step.bitStart) assertFieldsTileStep(step)
    }
  })

  it('materializes the structural fields of cold steps', () => {
    const transform = steps.find((s) => s.type === 'webp:transform')
    expect(transform).toBeDefined()
    expect(fieldsOf(transform!)[0]!.role).toBe('structure')
    const cache = steps.find((s) => s.type === 'webp:color-cache')
    expect(cache).toBeDefined()
    expect(fieldsOf(cache!).length).toBeGreaterThan(0)
    const simple = steps.find((s) => s.type === 'webp:simple-code')
    expect(simple).toBeDefined()
    const simpleFields = fieldsOf(simple!)
    expect(simpleFields.length).toBeGreaterThanOrEqual(4)
    assertFieldsTileStep(simple!)
  })
})
