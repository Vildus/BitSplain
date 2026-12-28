/** Vorbis floor 1 decode + curve rendering (Vorbis I §7). */
import type { DecodeStep } from '../steps'
import type { VorbisFloor1Config } from './setup'
import type { VorbisSetup } from './setup'
import { ilog, VorbisBitReader } from './bit-reader'
import { readCodebookEntry } from './codebook'

/** floor1_multiplier → the quantized Y range (libvorbis floor1_look). */
export function floor1QuantQ(multiplier: number): number {
  return multiplier === 1 ? 256 : multiplier === 2 ? 128 : multiplier === 3 ? 86 : 64
}

/** The 256-entry inverse-dB table, generated from the spec's formula
 *  (10^(-140/20 · (255-i)/256)) — not hand-transcribed. */
export const FLOOR1_INVERSE_DB: Float64Array = (() => {
  const table = new Float64Array(256)
  for (let i = 0; i < 256; i++) {
    table[i] = 10 ** (-(140 / 20) * ((255 - i) / 256))
  }
  return table
})()

interface Floor1Derived {
  /** Indices sorted by X coordinate. */
  forwardIndex: number[]
  /** Previous-in-decode-order neighbors for each post index ≥ 2. */
  low: number[]
  high: number[]
}

const derivedCache = new WeakMap<VorbisFloor1Config, Floor1Derived>()

function derive(config: VorbisFloor1Config): Floor1Derived {
  const cached = derivedCache.get(config)
  if (cached) return cached
  const n = config.xList.length
  const forwardIndex = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => config.xList[a]! - config.xList[b]!,
  )
  const low = new Array<number>(Math.max(0, n - 2))
  const high = new Array<number>(Math.max(0, n - 2))
  for (let i = 0; i + 2 < n; i++) {
    const current = config.xList[i + 2]!
    let lo = 0
    let hi = 1
    let lx = 0
    let hx = config.xList[1]!
    for (let j = 0; j < i + 2; j++) {
      const x = config.xList[j]!
      if (x > lx && x < current) {
        lo = j
        lx = x
      }
      if (x < hx && x > current) {
        hi = j
        hx = x
      }
    }
    low[i] = lo
    high[i] = hi
  }
  const result = { forwardIndex, low, high }
  derivedCache.set(config, result)
  return result
}

function renderPoint(x0: number, y0: number, x1: number, y1: number, x: number): number {
  y0 &= 0x7fff
  y1 &= 0x7fff
  const dy = y1 - y0
  const adx = x1 - x0
  const ady = Math.abs(dy)
  const err = ady * (x - x0)
  const off = Math.trunc(err / adx)
  return dy < 0 ? y0 - off : y0 + off
}

function renderLine(
  out: Float64Array,
  n: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): void {
  const dy = y1 - y0
  const adx = x1 - x0
  const ady0 = Math.abs(dy)
  const base = Math.trunc(dy / adx)
  const sy = dy < 0 ? base - 1 : base + 1
  let x = x0
  let y = y0
  let err = 0
  let ady = ady0 - Math.abs(base * adx)
  if (n > x1) n = x1
  if (x < n) out[x] = out[x]! * FLOOR1_INVERSE_DB[y]!
  while (++x < n) {
    err += ady
    if (err >= adx) {
      err -= adx
      y += sy
    } else {
      y += base
    }
    out[x] = out[x]! * FLOOR1_INVERSE_DB[y]!
  }
}

export interface VorbisFloorResult {
  nonzero: boolean
  floorNumber: number
  multiplier: number
  yValues: number[]
  curve: Float64Array
  steps: DecodeStep[]
}

export function decodeFloor1(
  reader: VorbisBitReader,
  setup: VorbisSetup,
  floorNumber: number,
  channel: number,
  packetIndex: number,
  blockSize: number,
  collectSteps = true,
): VorbisFloorResult {
  const config = setup.floors[floorNumber]
  if (!config || config.type !== 1) {
    throw new Error(`floor ${floorNumber} is not a floor1 configuration`)
  }
  const steps: DecodeStep[] = []
  const emit = (step: DecodeStep): void => {
    if (collectSteps) steps.push(step)
  }
  const floorStart = reader.pos
  const zeroFloor = (): VorbisFloorResult => ({
    nonzero: false,
    floorNumber,
    multiplier: 0,
    yValues: [],
    curve: new Float64Array(blockSize / 2),
    steps,
  })
  const nonzero = reader.readBit() === 1
  if (reader.overran) return zeroFloor()
  if (!nonzero) {
    emit({
      type: 'vorbis:floor',
      category: 'vorbis',
      bitStart: reader.fileBit(floorStart),
      bitEnd: reader.fileBitEnd(reader.pos),
      packetIndex,
      channel,
      floorNumber,
      nonzero: false,
      multiplier: 0,
      yValues: [],
      description: `Floor ${floorNumber} channel ${channel}: silent (nonzero flag 0)`,
    })
    return zeroFloor()
  }
  const quantQ = floor1QuantQ(config.multiplier)
  const postBits = ilog(quantQ - 1)
  const y: number[] = new Array(config.xList.length).fill(0)
  for (let i = 0; i < 2; i++) {
    const start = reader.pos
    y[i] = reader.readBits(postBits)
    emit({
      type: 'vorbis:floor-read',
      category: 'vorbis',
      bitStart: reader.fileBit(start),
      bitEnd: reader.fileBitEnd(reader.pos),
      packetIndex,
      channel,
      floorNumber,
      partition: -1,
      book: -1,
      entry: y[i]!,
      code: 0,
      codeLen: reader.pos - start,
      x: config.xList[i]!,
      y: y[i]!,
    })
  }
  if (reader.overran) return zeroFloor()
  let j = 2
  for (let p = 0; p < config.partitionCount; p++) {
    const classIndex = config.partitionClass[p]!
    const cls = config.classes[classIndex]!
    const csub = 1 << cls.subclasses
    let cval = 0
    if (cls.subclasses > 0) {
      const start = reader.pos
      const read = readCodebookEntry(reader, setup.codebooks[cls.masterbook]!)
      if (!read) {
        if (reader.overran) return zeroFloor()
        throw new Error(`floor ${floorNumber} channel ${channel}: invalid master codebook ${cls.masterbook}`)
      }
      cval = read.entry
      emit({
        type: 'vorbis:floor-read',
        category: 'vorbis',
        bitStart: reader.fileBit(start),
        bitEnd: reader.fileBitEnd(reader.pos),
        packetIndex,
        channel,
        floorNumber,
        partition: p,
        master: true,
        book: cls.masterbook,
        entry: read.entry,
        code: read.code,
        codeLen: read.codeLen,
        x: -1,
        y: read.entry,
      })
    }
    for (let k = 0; k < cls.dimensions; k++, j++) {
      const book = cls.subbooks[cval & (csub - 1)]!
      cval >>>= cls.subclasses
      if (book < 0) {
        y[j] = 0
        continue
      }
      const start = reader.pos
      const read = readCodebookEntry(reader, setup.codebooks[book]!)
      if (!read) {
        if (reader.overran) return zeroFloor()
        throw new Error(`floor ${floorNumber} channel ${channel}: invalid codebook ${book}`)
      }
      y[j] = read.entry
      emit({
        type: 'vorbis:floor-read',
        category: 'vorbis',
        bitStart: reader.fileBit(start),
        bitEnd: reader.fileBitEnd(reader.pos),
        packetIndex,
        channel,
        floorNumber,
        partition: p,
        book,
        entry: read.entry,
        code: read.code,
        codeLen: read.codeLen,
        x: config.xList[j]!,
        y: read.entry,
      })
    }
  }
  if (reader.overran) return zeroFloor()
  const derived = derive(config)
  for (let i = 2; i < config.xList.length; i++) {
    const low = derived.low[i - 2]!
    const high = derived.high[i - 2]!
    const predicted = renderPoint(
      config.xList[low]!,
      y[low]!,
      config.xList[high]!,
      y[high]!,
      config.xList[i]!,
    )
    const hiroom = quantQ - predicted
    const loroom = predicted
    const room = Math.min(hiroom, loroom) * 2
    let val = y[i]!
    if (val !== 0) {
      if (val >= room) {
        val = hiroom > loroom ? val - loroom : -1 - (val - hiroom)
      } else {
        val = val & 1 ? -((val + 1) >> 1) : val >> 1
      }
      y[i] = (val + predicted) & 0x7fff
      y[low] = y[low]! & 0x7fff
      y[high] = y[high]! & 0x7fff
    } else {
      y[i] = predicted | 0x8000
    }
  }
  const curve = new Float64Array(blockSize / 2).fill(1)
  let lx = 0
  let ly = Math.max(0, Math.min(255, y[0]! * config.multiplier))
  for (let i = 1; i < config.xList.length; i++) {
    const current = derived.forwardIndex[i]!
    const hyRaw = y[current]! & 0x7fff
    if (hyRaw !== y[current]) continue
    const hx = config.xList[current]!
    const hy = Math.max(0, Math.min(255, hyRaw * config.multiplier))
    renderLine(curve, blockSize / 2, lx, hx, ly, hy)
    lx = hx
    ly = hy
  }
  for (let i = lx; i < curve.length; i++) curve[i] = curve[i]! * FLOOR1_INVERSE_DB[ly]!
  emit({
    type: 'vorbis:floor',
    category: 'vorbis',
    bitStart: reader.fileBit(floorStart),
    bitEnd: reader.fileBitEnd(reader.pos),
    packetIndex,
    channel,
    floorNumber,
    nonzero: true,
    multiplier: config.multiplier,
    yValues: y,
    description: `Floor ${floorNumber} channel ${channel}: ${config.xList.length} Y values, multiplier ${config.multiplier}, ${config.partitionCount} partitions`,
  })
  return { nonzero: true, floorNumber, multiplier: config.multiplier, yValues: y, curve, steps }
}
