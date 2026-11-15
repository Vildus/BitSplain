import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { buildIdatBitMapper, decodePngSteps } from '@/lib/png/decode-png'
import { paethPredictor, unfilterRow, filterBpp } from '@/lib/png/filters'
import {
  ADAM7_PASSES,
  isValidBitDepth,
  passHeight,
  passWidth,
  readSample,
  sampleTo8Bit,
  scanlineByteLength,
} from '@/lib/png/pixels'

/** Craft a minimal PNG from raw filtered bytes with full control. */
function craftPng(ihdr: number[], filtered: number[], corrupt?: 'crc' | 'critical' | 'truncate'): Uint8Array {
  function chunk(type: string, data: number[]): number[] {
    const length = data.length
    const typeBytes = [...Buffer.from(type, 'ascii')]
    let crc = 0xffffffff
    for (const byte of [...typeBytes, ...data]) {
      crc = crc ^ byte
      for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
    }
    crc = (crc ^ 0xffffffff) >>> 0
    return [
      (length >>> 24) & 0xff,
      (length >>> 16) & 0xff,
      (length >>> 8) & 0xff,
      length & 0xff,
      ...typeBytes,
      ...data,
      (crc >>> 24) & 0xff,
      (crc >>> 16) & 0xff,
      (crc >>> 8) & 0xff,
      crc & 0xff,
    ]
  }

  const parts: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  const ihdrData = [...ihdr]
  parts.push(...chunk('IHDR', ihdrData))
  if (corrupt === 'critical') {
    parts.push(...chunk('ZzZz', [1, 2, 3])) // uppercase first letter = critical
  }
  const zlibStream = [...zlibDeflate(filtered)]
  let idat = chunk('IDAT', zlibStream)
  if (corrupt === 'crc') {
    // Flip the last CRC byte.
    idat[idat.length - 1]! ^= 0xff
  }
  if (corrupt === 'truncate') {
    idat = idat.slice(0, idat.length - 5)
  }
  parts.push(...idat)
  parts.push(...chunk('IEND', []))
  return Uint8Array.from(parts)
}

/** node's deflateSync emits exactly the zlib stream format PNG needs. */
function zlibDeflate(data: number[]): Uint8Array {
  return deflateSync(Buffer.from(data), { level: 9 })
}

function decode(bytes: Uint8Array) {
  const gen = decodePngSteps(bytes)
  let next = gen.next()
  while (!next.done) next = gen.next()
  return { result: next.value, steps: null }
}

describe('PNG filters (spec §9)', () => {
  it('Paeth predictor matches the spec rules', () => {
    // Ties favor a, then b, then c.
    expect(paethPredictor(10, 20, 30)).toBe(10) // p=0: pa=10 ≤ pb=20, pc=20
    expect(paethPredictor(0, 0, 0)).toBe(0)
    expect(paethPredictor(255, 0, 255)).toBe(0) // p=0, pb=0 wins
    expect(paethPredictor(1, 2, 3)).toBe(1) // p=0, pa=1
    expect(paethPredictor(5, 5, 0)).toBe(5) // p=10, pa=5, pb=5 → a (tie)
    expect(paethPredictor(3, 5, 1)).toBe(5) // p=7, pa=4, pb=2, pc=6 → b=5
    expect(paethPredictor(100, 90, 95)).toBe(95) // p=95, pa=5, pb=5, pc=0 → c wins
    expect(paethPredictor(100, 90, 0)).toBe(100) // p=190, pa=90 → a
  })

  it('Sub filter: each byte adds bpp bytes back', () => {
    const row = Uint8Array.from([10, 20, 30, 40, 50, 60])
    unfilterRow(1, row, null, 3)
    // bpp=3: bytes 3..5 add bytes 0..2
    expect([...row]).toEqual([10, 20, 30, 50, 70, 90])
  })

  it('Up filter adds the previous row', () => {
    const row = Uint8Array.from([10, 20, 30])
    const prev = Uint8Array.from([1, 2, 3])
    unfilterRow(2, row, prev, 1)
    expect([...row]).toEqual([11, 22, 33])
  })

  it('Up filter on the first row is a no-op (no previous)', () => {
    const row = Uint8Array.from([10, 20, 30])
    unfilterRow(2, row, null, 1)
    expect([...row]).toEqual([10, 20, 30])
  })

  it('Average filter uses floor((a+b)/2) with zero edges', () => {
    // Hand-computed: bpp=1, prev=[4], filtered=[10, 20]
    const row = Uint8Array.from([10, 20])
    const prev = Uint8Array.from([4, 5])
    unfilterRow(3, row, prev, 1)
    // byte 0: a=0, b=4 → 10 + 2 = 12
    // byte 1: a=12, b=5 → 20 + 8 = 28
    expect([...row]).toEqual([12, 28])
  })

  it('Paeth filter combines predictors per byte', () => {
    const row = Uint8Array.from([5, 5, 5])
    const prev = Uint8Array.from([100, 100, 100])
    unfilterRow(4, row, prev, 1)
    // byte 0: a=0,b=100,c=0 → p=100, pa=100, pb=0, pc=0 → b=100 → 5+100=105
    // byte 1: a=105,b=100,c=100 → p=105 → pa=0 → a=105 → 5+105=110
    // byte 2: a=110,b=100,c=100 → p=110, pa=0 → a=110 → 115
    expect([...row]).toEqual([105, 110, 115])
  })

  it('filterBpp forces 1 for sub-byte depths', () => {
    expect(filterBpp(3, 8)).toBe(3)
    expect(filterBpp(1, 1)).toBe(1)
    expect(filterBpp(1, 4)).toBe(1)
    expect(filterBpp(2, 16)).toBe(2)
  })
})

describe('PNG pixel utilities', () => {
  it('validates the bit depth × color type matrix', () => {
    expect(isValidBitDepth(0, 1)).toBe(true)
    expect(isValidBitDepth(0, 16)).toBe(true)
    expect(isValidBitDepth(0, 3)).toBe(false)
    expect(isValidBitDepth(2, 8)).toBe(true)
    expect(isValidBitDepth(2, 4)).toBe(false)
    expect(isValidBitDepth(3, 4)).toBe(true)
    expect(isValidBitDepth(3, 16)).toBe(false)
    expect(isValidBitDepth(4, 16)).toBe(true)
    expect(isValidBitDepth(6, 8)).toBe(true)
    expect(isValidBitDepth(6, 4)).toBe(false)
  })

  it('Adam7 pass geometry matches the spec table', () => {
    expect(ADAM7_PASSES[0]).toEqual({ xStart: 0, yStart: 0, xStep: 8, yStep: 8 })
    expect(ADAM7_PASSES[6]).toEqual({ xStart: 0, yStart: 1, xStep: 1, yStep: 2 })
    // 8×8 image: every pass covers 1 row of 1 (for pass 1: rows = 1)
    expect(passHeight(ADAM7_PASSES[0]!, 8)).toBe(1)
    expect(passWidth(ADAM7_PASSES[0]!, 8)).toBe(1)
    expect(passWidth(ADAM7_PASSES[6]!, 8)).toBe(8)
    expect(passHeight(ADAM7_PASSES[6]!, 8)).toBe(4)
    // 32×32: pass 1 is 4×4
    expect(passWidth(ADAM7_PASSES[0]!, 32)).toBe(4)
    expect(passHeight(ADAM7_PASSES[0]!, 32)).toBe(4)
  })

  it('scanlineByteLength rounds packed sub-byte rows', () => {
    expect(scanlineByteLength(8, 8, 2)).toBe(24) // 8 px × 3 ch × 1 B
    expect(scanlineByteLength(1, 1, 0)).toBe(1) // 1 px, 1 bit → 1 byte
    expect(scanlineByteLength(8, 1, 0)).toBe(1) // 8 × 1 bit = 1 byte
    expect(scanlineByteLength(9, 1, 0)).toBe(2)
    expect(scanlineByteLength(4, 4, 3)).toBe(2) // 4 × 4 bits = 16 bits
    expect(scanlineByteLength(3, 16, 6)).toBe(24) // 3 × 4 ch × 2 B
  })

  it('readSample unpacks sub-byte samples MSB-first', () => {
    // 1-bit: 0b10110100 → [1,0,1,1,0,1,0,0]
    const row1 = Uint8Array.from([0b10110100])
    expect(readSample(row1, 0, 1)).toBe(1)
    expect(readSample(row1, 1, 1)).toBe(0)
    expect(readSample(row1, 3, 1)).toBe(1)
    // 2-bit: 0b10011100 → [0b10, 0b01, 0b11, 0b00] = [2, 1, 3, 0]
    const row2 = Uint8Array.from([0b10011100])
    expect(readSample(row2, 0, 2)).toBe(2)
    expect(readSample(row2, 1, 2)).toBe(1)
    expect(readSample(row2, 2, 2)).toBe(3)
    expect(readSample(row2, 3, 2)).toBe(0)
    // 4-bit: 0xDE 0xAD → [13, 14, 10, 13]
    const row4 = Uint8Array.from([0xde, 0xad])
    expect(readSample(row4, 0, 4)).toBe(13)
    expect(readSample(row4, 1, 4)).toBe(14)
    expect(readSample(row4, 2, 4)).toBe(10)
    expect(readSample(row4, 3, 4)).toBe(13)
    // 16-bit big-endian
    const row16 = Uint8Array.from([0x12, 0x34])
    expect(readSample(row16, 0, 16)).toBe(0x1234)
  })

  it('sampleTo8Bit scales depths to display range', () => {
    expect(sampleTo8Bit(1, 1)).toBe(255)
    expect(sampleTo8Bit(0, 1)).toBe(0)
    expect(sampleTo8Bit(3, 2)).toBe(255)
    expect(sampleTo8Bit(1, 2)).toBe(85)
    expect(sampleTo8Bit(15, 4)).toBe(255)
    expect(sampleTo8Bit(8, 4)).toBe(136)
    expect(sampleTo8Bit(200, 8)).toBe(200)
    expect(sampleTo8Bit(0x1234, 16)).toBe(0x12)
  })
})

describe('PNG error handling', () => {
  // 2×2 grayscale 8-bit, filter 0, values 10..13
  const IHDR = [0, 0, 0, 2, 0, 0, 0, 2, 8, 0, 0, 0, 0]
  const FILTERED = [0, 10, 11, 0, 12, 13]

  it('round-trips a crafted image', () => {
    const { result } = decode(craftPng(IHDR, FILTERED))
    expect(result.info.width).toBe(2)
    expect(result.info.height).toBe(2)
    expect([...result.pixels]).toEqual([10, 10, 10, 255, 11, 11, 11, 255, 12, 12, 12, 255, 13, 13, 13, 255])
  })

  it('rejects a corrupted chunk CRC', () => {
    const bytes = craftPng(IHDR, FILTERED, 'crc')
    const steps = [...decodePngSteps(bytes)]
    const error = steps.find((s) => s.type === 'decode:error')
    expect(error && error.type === 'decode:error' ? error.message : '').toMatch(/CRC/)
  })

  it('rejects an unknown critical chunk', () => {
    const bytes = craftPng(IHDR, FILTERED, 'critical')
    const steps = [...decodePngSteps(bytes)]
    const error = steps.find((s) => s.type === 'decode:error')
    expect(error && error.type === 'decode:error' ? error.message : '').toMatch(/critical/)
  })

  it('rejects a truncated IDAT', () => {
    const bytes = craftPng(IHDR, FILTERED, 'truncate')
    const steps = [...decodePngSteps(bytes)]
    // Truncation manifests as a decode error or an Adler mismatch.
    const hasProblem =
      steps.some((s) => s.type === 'decode:error') ||
      steps.some((s) => s.type === 'zlib:adler-check' && !s.ok)
    expect(hasProblem).toBe(true)
  })

  it('rejects an invalid IHDR (bad bit depth for color type)', () => {
    const badIhdr = [0, 0, 0, 2, 0, 0, 0, 2, 3, 2, 0, 0, 0] // depth 3, RGB
    const steps = [...decodePngSteps(craftPng(badIhdr, FILTERED))]
    const error = steps.find((s) => s.type === 'decode:error')
    expect(error && error.type === 'decode:error' ? error.message : '').toMatch(/bit depth/)
  })

  it('rejects a non-PNG file', () => {
    const steps = [...decodePngSteps(new TextEncoder().encode('not a png'))]
    expect(steps.find((s) => s.type === 'decode:error')).toBeDefined()
  })
})

describe('IDAT stream → file offset mapping (bit-stream view regression)', () => {
  // The zlib/deflate steps used to carry offsets relative to the concatenated
  // IDAT stream, so the bit-stream/hex views showed the PNG signature and
  // IHDR text where the zlib header should be. Steps must be file-absolute.

  it('the zlib header step points at the first IDAT payload bytes', () => {
    const filtered = [0, ...Array.from({ length: 4 }, (_, i) => i)] // 1×1 grey + filter byte... sized freely
    const bytes = craftPng([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0], filtered)
    const steps = [...decodePngSteps(bytes)]
    const header = steps.find((s) => s.type === 'zlib:header-field' && s.field === 'cmf')
    expect(header).toBeDefined()
    const offset = header!.bitStart / 8
    // The IDAT payload starts right after the IHDR chunk.
    const idatStart = 8 + 25 + 8 // signature + IHDR chunk (12+13) + IDAT header
    expect(offset).toBe(idatStart)
    expect(bytes[offset]).toBe(0x78) // zlib CMF magic
    expect(header!.bitEnd - header!.bitStart).toBe(16) // CMF+FLG byte pair
  })

  it('scanline and adler steps point inside the IDAT chunk, monotonically', () => {
    const filtered = Array.from({ length: 5 * 2 }, (_, i) => (i % 5 === 0 ? 1 : i)) // 2 rows of 1×1 grey
    const bytes = craftPng([0, 0, 0, 1, 0, 0, 0, 2, 8, 0, 0, 0, 0], filtered)
    const steps = [...decodePngSteps(bytes)]
    const gen = decodePngSteps(bytes)
    let result = gen.next()
    while (!result.done) result = gen.next()

    const idat = result.value.chunks.find((c) => c.type === 'IDAT')!
    expect(idat).toBeDefined()
    const dataStart = idat.dataStart
    const dataEnd = idat.byteEnd - 4 // before the CRC

    const scanlines = steps.filter((s) => s.type === 'png:scanline')
    expect(scanlines.length).toBe(2)
    let lastEnd = dataStart * 8
    for (const step of scanlines) {
      expect(step.bitStart).toBeGreaterThanOrEqual(dataStart * 8)
      expect(step.bitEnd).toBeLessThanOrEqual(dataEnd * 8)
      expect(step.bitStart).toBeGreaterThanOrEqual(lastEnd) // in decode order
      lastEnd = step.bitEnd
    }
    const adler = steps.find((s) => s.type === 'zlib:adler-check')!
    expect(adler.bitStart / 8).toBe(dataEnd - 4) // last 4 payload bytes
  })

  it('multi-IDAT: steps map into the right IDAT part of the file', () => {
    // Build a PNG whose zlib stream is split across two IDAT chunks.
    // 3×3 greyscale: each row = filter byte + 3 data bytes.
    const filtered = [0, 1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9]
    const zlibStream = zlibDeflate(filtered)
    const chunk = (type: string, data: Uint8Array): number[] => {
      const body = [...Buffer.from(type, 'ascii'), ...data]
      let crc = 0xffffffff
      for (const byte of body) {
        crc = crc ^ byte
        for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
      }
      crc = (crc ^ 0xffffffff) >>> 0
      return [
        data.length >>> 24,
        (data.length >>> 16) & 0xff,
        (data.length >>> 8) & 0xff,
        data.length & 0xff,
        ...body,
        crc >>> 24,
        (crc >>> 16) & 0xff,
        (crc >>> 8) & 0xff,
        crc & 0xff,
      ]
    }
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
    const ihdr = chunk('IHDR', Uint8Array.from([0, 0, 0, 3, 0, 0, 0, 3, 8, 0, 0, 0, 0]))
    const split = Math.floor(zlibStream.length / 2)
    const idat1 = chunk('IDAT', zlibStream.subarray(0, split))
    const idat2 = chunk('IDAT', zlibStream.subarray(split))
    const iend = chunk('IEND', new Uint8Array(0))
    const bytes = Uint8Array.from([...sig, ...ihdr, ...idat1, ...idat2, ...iend])

    const steps = [...decodePngSteps(bytes)]
    const gen = decodePngSteps(bytes)
    let result = gen.next()
    while (!result.done) result = gen.next()
    const idats = result.value.chunks.filter((c) => c.type === 'IDAT')
    expect(idats.length).toBe(2)

    // The zlib header is the very start of IDAT #1.
    const header = steps.find((s) => s.type === 'zlib:header-field')!
    expect(header.bitStart / 8).toBe(idats[0]!.dataStart)
    expect(bytes[header.bitStart / 8]).toBe(zlibStream[0])

    // Steps past the split land inside IDAT #2, not right after IDAT #1
    // (which would be IDAT #2's length+type header bytes).
    const adler = steps.find((s) => s.type === 'zlib:adler-check')!
    expect(adler.bitStart / 8).toBeGreaterThanOrEqual(idats[1]!.dataStart)
    expect(adler.bitEnd / 8).toBe(idats[1]!.byteEnd - 4)
  })
})

describe('buildIdatBitMapper (pure mapping)', () => {
  it('maps stream offsets through non-contiguous parts', () => {
    const mapper = buildIdatBitMapper([
      { dataStart: 100, data: new Uint8Array(10) },
      { dataStart: 300, data: new Uint8Array(5) },
    ])
    expect(mapper(0)).toBe(800) // 100 * 8
    expect(mapper(9 * 8 + 3)).toBe(109 * 8 + 3) // last byte of part 1
    expect(mapper(10 * 8)).toBe(300 * 8) // first byte of part 2
    expect(mapper(14 * 8 + 1)).toBe(304 * 8 + 1)
    expect(mapper(20 * 8)).toBe(310 * 8) // past the end continues from part 2
  })

  it('passes bits through unchanged with no parts', () => {
    const mapper = buildIdatBitMapper([])
    expect(mapper(123)).toBe(123)
  })
})
