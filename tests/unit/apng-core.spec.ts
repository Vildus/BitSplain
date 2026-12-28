import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { crc32 } from '@/lib/crc32'
import { apngDelayMs, compositeApngFrame, isApng, openApngFrame } from '@/lib/png/apng'
import { decodePng } from '@/lib/png/png-model'
import { getSampleBytes } from '../helpers/sample-bytes'

function be32(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]
}
function chunk(type: string, data: number[]): number[] {
  const typeBytes = [...Buffer.from(type, 'ascii')]
  const crc = crc32(Uint8Array.from([...typeBytes, ...data]))
  return [...be32(data.length), ...typeBytes, ...data, ...be32(crc)]
}

interface FrameSpec {
  width?: number
  height?: number
  x?: number
  y?: number
  delayNum?: number
  delayDen?: number
  dispose?: number
  blend?: number
  /** Override the sequence number written in fcTL/fdAT. */
  sequence?: number
  /** Omit the fdAT data for this frame. */
  noData?: boolean
}

function rawFrame(width: number, height: number, rgba: number[]): number[] {
  const out: number[] = []
  for (let y = 0; y < height; y++) {
    out.push(0) // filter type None
    for (let x = 0; x < width; x++) out.push(...rgba)
  }
  return out
}

function makeApng(options: {
  frames: FrameSpec[]
  defaultImage?: boolean
  numFrames?: number
  numPlays?: number
  acTLLength?: number
  fcTLLength?: number
  fdAtBeforeFctl?: boolean
}): Uint8Array {
  const width = 4
  const height = 4
  const ihdr = [0, 0, 0, width, 0, 0, 0, height, 8, 6, 0, 0, 0]
  const parts: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  parts.push(...chunk('IHDR', ihdr))
  const numFrames = options.numFrames ?? options.frames.length
  const actl = [...be32(numFrames), ...be32(options.numPlays ?? 0)]
  if (options.acTLLength !== undefined) actl.length = options.acTLLength
  parts.push(...chunk('acTL', actl))

  const defaultImage = options.defaultImage === true
  let seq = 0
  const zlib = (data: number[]) => [...deflateSync(Buffer.from(data), { level: 9 })]
  const fctl = (frame: FrameSpec, sequence: number) => {
    const data = [
      ...be32(sequence),
      ...be32(frame.width ?? width),
      ...be32(frame.height ?? height),
      ...be32(frame.x ?? 0),
      ...be32(frame.y ?? 0),
      (frame.delayNum ?? 1) >> 8, (frame.delayNum ?? 1) & 0xff,
      (frame.delayDen ?? 10) >> 8, (frame.delayDen ?? 10) & 0xff,
      frame.dispose ?? 0,
      frame.blend ?? 0,
    ]
    if (options.fcTLLength !== undefined) data.length = options.fcTLLength
    return data
  }
  const fdats = (frame: FrameSpec, sequence: number) => {
    const data = frame.noData ? [] : rawFrame(frame.width ?? width, frame.height ?? height, [255, 0, 0, 255])
    return [...be32(sequence), ...zlib(data)]
  }

  if (defaultImage) {
    parts.push(...chunk('IDAT', zlib(rawFrame(width, height, [9, 8, 7, 255]))))
  }
  if (options.fdAtBeforeFctl) {
    parts.push(...chunk('fdAT', fdats(options.frames[0] ?? {}, seq++)))
  }
  const startIndex = defaultImage ? 0 : 0
  for (let i = startIndex; i < options.frames.length; i++) {
    const frame = options.frames[i]!
    const fctlSeq = frame.sequence ?? seq
    if (!defaultImage && i === 0) {
      parts.push(...chunk('fcTL', fctl(frame, fctlSeq)))
      seq = fctlSeq + 1
      parts.push(...chunk('IDAT', zlib(rawFrame(width, height, [255, 0, 0, 255]))))
      continue
    }
    parts.push(...chunk('fcTL', fctl(frame, fctlSeq)))
    seq = fctlSeq + 1
    if (!frame.noData) {
      parts.push(...chunk('fdAT', fdats(frame, frame.sequence !== undefined ? frame.sequence + 1 : seq++)))
    }
  }
  parts.push(...chunk('IEND', []))
  return Uint8Array.from(parts)
}

function errorOf(bytes: Uint8Array): string {
  const model = decodePng(bytes, 'test.png')
  return model.error ?? ''
}

describe('APNG container parsing', () => {
  it('is detected by a bounded chunk-header probe', () => {
    expect(isApng(makeApng({ frames: [{}] }))).toBe(true)
    expect(isApng(getSampleBytes('png-photo')!)).toBe(false)
  })

  it('reads acTL/fcTL/fdAT and marks IDAT as frame 0 when fcTL precedes it', () => {
    const model = decodePng(makeApng({ frames: [{}, {}] }), 'a.png')
    expect(model.error).toBeUndefined()
    expect(model.animation).toBeDefined()
    expect(model.animation!.defaultImageIsFrame0).toBe(true)
    expect(model.animation!.frames.map((f) => f.index)).toEqual([0, 1])
    expect(model.animation!.frames[0]!.dataParts.length).toBeGreaterThan(0)
    expect(model.animation!.frames[1]!.dataParts.length).toBeGreaterThan(0)
  })

  it('keeps a separate default image when the first fcTL follows IDAT', () => {
    const model = decodePng(makeApng({ frames: [{}], defaultImage: true }), 'a.png')
    expect(model.error).toBeUndefined()
    expect(model.animation!.defaultImageIsFrame0).toBe(false)
    expect(model.animation!.defaultImage.index).toBe(-1)
    expect(model.animation!.frames.length).toBe(1)
  })

  it('converts delays, including the denominator-zero rule', () => {
    expect(apngDelayMs({ delayNum: 1, delayDen: 10 } as never)).toBe(100)
    expect(apngDelayMs({ delayNum: 1, delayDen: 0 } as never)).toBe(10)
  })

  it('rejects structural APNG errors by name', () => {
    expect(errorOf(makeApng({ frames: [{}], numFrames: 2 }))).toMatch(/declares 2 frames/)
    expect(errorOf(makeApng({ frames: [{}, { sequence: 5 }] }))).toMatch(/sequence/)
    expect(errorOf(makeApng({ frames: [{ width: 3, x: 3 }] }))).toMatch(/exceeds/)
    expect(errorOf(makeApng({ frames: [{ dispose: 3 }] }))).toMatch(/dispose_op/)
    expect(errorOf(makeApng({ frames: [{ blend: 2 }] }))).toMatch(/blend_op/)
    expect(errorOf(makeApng({ frames: [{ noData: true }], defaultImage: true }))).toMatch(/no image data/)
    expect(
      errorOf(makeApng({ frames: [{}], defaultImage: true, fdAtBeforeFctl: true })),
    ).toMatch(/fdAT before any fcTL/)
  })
})

describe('APNG compositing', () => {
  const entry = {
    index: 0, sequence: 0, width: 1, height: 1, x: 0, y: 0,
    delayNum: 1, delayDen: 10, disposeOp: 0, blendOp: 0,
    byteStart: 0, byteEnd: 0, dataParts: [],
  }
  const red = Uint8Array.from([255, 0, 0, 255])
  const blue = Uint8Array.from([0, 0, 255, 255])

  it('source replaces the destination', () => {
    const out = compositeApngFrame(blue, 1, 1, entry, red)
    expect([...out.canvasShown]).toEqual([255, 0, 0, 255])
    expect([...out.canvasAfter]).toEqual([255, 0, 0, 255])
  })

  it('over uses the non-premultiplied source-over formula', () => {
    const src = Uint8Array.from([255, 0, 0, 128])
    const out = compositeApngFrame(blue, 1, 1, { ...entry, blendOp: 1 }, src)
    expect([...out.canvasShown]).toEqual([128, 0, 127, 255])
  })

  it('dispose background clears the frame rectangle', () => {
    const before = new Uint8Array(4 * 4 * 4).fill(255)
    const out = compositeApngFrame(before, 4, 4, { ...entry, width: 2, height: 2, x: 1, y: 1, disposeOp: 1 }, red)
    const at = (1 * 4 + 1) * 4
    expect([...out.canvasShown.subarray(at, at + 4)]).toEqual([255, 0, 0, 255])
    expect([...out.canvasAfter.subarray(at, at + 4)]).toEqual([0, 0, 0, 0])
    expect([...out.canvasAfter.subarray(0, 4)]).toEqual([255, 255, 255, 255])
  })

  it('dispose previous restores the frame rectangle', () => {
    const before = new Uint8Array(4 * 4 * 4).fill(255)
    const out = compositeApngFrame(before, 4, 4, { ...entry, width: 2, height: 2, x: 1, y: 1, disposeOp: 2 }, red)
    const at = (1 * 4 + 1) * 4
    expect([...out.canvasShown.subarray(at, at + 4)]).toEqual([255, 0, 0, 255])
    expect([...out.canvasAfter.subarray(at, at + 4)]).toEqual([255, 255, 255, 255])
  })
})

describe('APNG lazy frame scopes', () => {
  it('reuses the IDAT decode for frame 0 and appends fdAT frames', () => {
    const bytes = makeApng({ frames: [{}, {}] })
    const model = decodePng(bytes, 'a.png')
    const first = openApngFrame(model, 0)
    expect(first.appended).toBe(false)
    expect(first.steps).toEqual([])
    expect(first.stepStart).toBe(model.idatStepStart)

    const second = openApngFrame(model, 1)
    expect(second.appended).toBe(true)
    expect(second.steps.some((s) => s.type === 'png:frame-start')).toBe(true)
    expect(second.stepStart).toBe(model.steps.length)
    expect(second.stepEnd).toBe(model.steps.length + second.steps.length)
    expect(second.scanlines.length).toBeGreaterThan(0)
    expect(second.scanlines[0]!.stepIndex).toBeGreaterThanOrEqual(second.stepStart)
  })
})