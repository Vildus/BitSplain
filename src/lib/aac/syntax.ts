/**
 * AAC raw_data_block syntax (ISO/IEC 14496-3): SCE/CPE/LFE/DSE/PCE/FIL
 * elements, individual_channel_stream info, section data, scalefactors,
 * pulse/TNS data, and the spectral Huffman walk. The result is a set of
 * dequantized spectral channels ready for stereo reconstruction, TNS and
 * the filterbank.
 */
import type { AacElementStep, DecodeStep } from '../steps'
import {
  AAC_CODED_LAYOUTS,
  AAC_NUM_SWB_1024,
  AAC_NUM_SWB_120,
  AAC_NUM_SWB_128,
  AAC_NUM_SWB_960,
  AAC_OUTPUT_ORDERS,
  AAC_SWB_OFFSET_1024,
  AAC_SWB_OFFSET_120,
  AAC_SWB_OFFSET_128,
  AAC_SWB_OFFSET_960,
  AAC_TNS_MAX_BANDS_1024,
  AAC_TNS_MAX_BANDS_128,
  AAC_TNS_TMP2_MAP,
} from './tables'
import { AacBitReader } from './bit-reader'
import type { AacConfig } from './config'
import { readScalefactorCode, readSpectralCode } from './huffman'
import { decodeSpectralTuple, signedPow43 } from './spectral'
import { synthesizeFrame, type AacOverlapTrace, type AacWindowState } from './filterbank'

export interface AacIcsInfo {
  windowSequence: 0 | 1 | 2 | 3
  windowShape: number
  maxSfb: number
  numWindowGroups: number
  groupLengths: number[]
  numWindows: number
  swbOffsets: readonly number[]
  numSwb: number
  tnsMaxBands: number
  predictorPresent: boolean
  globalGain: number
}

export interface AacTnsFilter {
  length: number
  order: number
  direction: number
  coefCompress: number
  coefRes: number
  coefficients: number[]
}

export interface AacChannelState {
  key: string
  elementType: number
  elementId: number
  channel: number
  ics: AacIcsInfo | null
  bandType: Int16Array
  sfo: Int16Array
  coeffs: Float64Array
  quantized: Int32Array
  tnsPresent: boolean
  tnsFilters: AacTnsFilter[][]
  window: AacWindowState
}

export interface AacDecodeState {
  channels: Map<string, AacChannelState>
  randomState: number
  /** The current frame's configuration (ADTS can change it). */
  frameLength: 960 | 1024
  sampleRateIndex: number
}

export interface AacRawBlockResult {
  bitEnd: number
  /** Channels in the bitstream's coded order (AAC_CODED_LAYOUTS). */
  codedChannels: AacChannelState[]
  /** Deinterleaved PCM in the container's native output channel order. */
  outputChannels: Float64Array[]
  windowSequences: number[]
  /** Each coded channel's previous-window sequence before this frame. */
  previousWindowSequences: number[]
  /** Populated only when the caller supplied an overlap collector. */
  overlaps?: AacOverlapTrace[]
}

export function initialAacDecodeState(): AacDecodeState {
  return { channels: new Map(), randomState: 0x1f2e3d4c, frameLength: 1024, sampleRateIndex: 0 }
}

function channelKey(type: number, id: number, channel: number): string {
  return `${type}:${id}:${channel}`
}

function channelState(
  state: AacDecodeState,
  type: number,
  id: number,
  channel: number,
): AacChannelState {
  const key = channelKey(type, id, channel)
  let ch = state.channels.get(key)
  if (!ch) {
    ch = {
      key,
      elementType: type,
      elementId: id,
      channel,
      ics: null,
      bandType: new Int16Array(128),
      sfo: new Int16Array(128),
      coeffs: new Float64Array(1024),
      quantized: new Int32Array(1024),
      tnsPresent: false,
      tnsFilters: [],
      window: {
        saved: new Float64Array(1536),
        prevWindowSequence: 0,
        prevWindowShape: 0,
      },
    }
    state.channels.set(key, ch)
  }
  return ch
}

function resetForFrame(ch: AacChannelState): void {
  ch.bandType.fill(0)
  ch.sfo.fill(0)
  ch.coeffs.fill(0)
  ch.quantized.fill(0)
  ch.tnsPresent = false
  ch.tnsFilters = []
}

function scaleForBand(ch: AacChannelState, index: number): number {
  const band = ch.bandType[index]!
  if (band === 0) return 0
  const sfo = ch.sfo[index]!
  if (band >= 14) return Math.pow(2, (-sfo - 100) / 4)
  return -Math.pow(2, sfo / 4)
}

function readIcsInfo(
  reader: AacBitReader,
  frameLength: 960 | 1024,
  sampleRateIndex: number,
): AacIcsInfo {
  reader.readBit() // ics_reserved_bit
  const windowSequence = reader.readBits(2) as 0 | 1 | 2 | 3
  const windowShape = reader.readBit()
  let maxSfb: number
  let numWindowGroups = 1
  const groupLengths: number[] = [1]
  if (windowSequence === 2) {
    maxSfb = reader.readBits(4)
    for (let i = 0; i < 7; i++) {
      if (reader.readBit() === 1) {
        groupLengths[numWindowGroups - 1]!++
      } else {
        numWindowGroups++
        groupLengths.push(1)
      }
    }
  } else {
    maxSfb = reader.readBits(6)
  }
  const numWindows = windowSequence === 2 ? 8 : 1
  let swbOffsets: readonly number[]
  let numSwb: number
  let tnsMaxBands: number
  if (windowSequence === 2) {
    swbOffsets = frameLength === 960 ? AAC_SWB_OFFSET_120[sampleRateIndex]! : AAC_SWB_OFFSET_128[sampleRateIndex]!
    numSwb = frameLength === 960 ? AAC_NUM_SWB_120[sampleRateIndex]! : AAC_NUM_SWB_128[sampleRateIndex]!
    tnsMaxBands = AAC_TNS_MAX_BANDS_128[sampleRateIndex]!
  } else {
    swbOffsets = frameLength === 960 ? AAC_SWB_OFFSET_960[sampleRateIndex]! : AAC_SWB_OFFSET_1024[sampleRateIndex]!
    numSwb = frameLength === 960 ? AAC_NUM_SWB_960[sampleRateIndex]! : AAC_NUM_SWB_1024[sampleRateIndex]!
    tnsMaxBands = AAC_TNS_MAX_BANDS_1024[sampleRateIndex]!
  }
  if (maxSfb > numSwb) {
    throw new Error(`AAC scalefactor bands ${maxSfb} exceed the ${numSwb}-band table`)
  }
  let predictorPresent = false
  if (windowSequence !== 2) {
    predictorPresent = reader.readBit() === 1
    if (predictorPresent) {
      throw new Error('AAC Main-profile prediction is not supported (AAC-LC only)')
    }
  }
  return {
    windowSequence,
    windowShape,
    maxSfb,
    numWindowGroups,
    groupLengths,
    numWindows,
    swbOffsets,
    numSwb,
    tnsMaxBands,
    predictorPresent,
    globalGain: 0,
  }
}

function readSectionData(
  reader: AacBitReader,
  ch: AacChannelState,
  frameIndex: number,
  channelIndex: number,
  steps: DecodeStep[],
): void {
  const ics = ch.ics!
  const bits = ics.windowSequence === 2 ? 3 : 5
  const escape = (1 << bits) - 1
  for (let g = 0; g < ics.numWindowGroups; g++) {
    let sfb = 0
    while (sfb < ics.maxSfb) {
      const start = reader.pos
      const codebook = reader.readBits(4)
      if (codebook === 12) throw new Error('AAC section codebook 12 is reserved')
      let end = sfb
      let increment: number
      do {
        increment = reader.readBits(bits)
        end += increment
        if (end > ics.maxSfb) {
          throw new Error(`AAC section run (${end}) exceeds max_sfb ${ics.maxSfb}`)
        }
      } while (increment === escape)
      for (let k = sfb; k < end; k++) ch.bandType[g * ics.maxSfb + k] = codebook
      steps.push({
        type: 'aac:section',
        category: 'aac',
        bitStart: start,
        bitEnd: reader.pos,
        frameIndex,
        channel: channelIndex,
        group: g,
        sfbStart: sfb,
        sfbEnd: end,
        codebook,
        description: `Section: group ${g}, bands ${sfb}–${end - 1} → codebook ${codebook}${codebook === 0 ? ' (zero)' : codebook === 13 ? ' (noise)' : codebook === 14 ? ' (intensity, out of phase)' : codebook === 15 ? ' (intensity, in phase)' : ''}`,
      })
      sfb = end
    }
  }
}

function readScalefactors(
  reader: AacBitReader,
  ch: AacChannelState,
  frameIndex: number,
  channelIndex: number,
  steps: DecodeStep[],
): void {
  const ics = ch.ics!
  const offsets = [ics.globalGain, ics.globalGain - 90, 0]
  let noiseFlag = 1
  for (let g = 0; g < ics.numWindowGroups; g++) {
    for (let sfb = 0; sfb < ics.maxSfb; sfb++) {
      const idx = g * ics.maxSfb + sfb
      const band = ch.bandType[idx]!
      if (band === 0) {
        ch.sfo[idx] = 0
        continue
      }
      if (band === 14 || band === 15) {
        const start = reader.pos
        const code = readScalefactorCode(reader)
        offsets[2] += code.symbol - 60
        const clipped = Math.max(-155, Math.min(100, offsets[2]!))
        const value = clipped - 100
        ch.sfo[idx] = value
        steps.push({
          type: 'aac:scalefactor',
          category: 'aac',
          bitStart: start,
          bitEnd: reader.pos,
          frameIndex,
          channel: channelIndex,
          group: g,
          sfb,
          codebook: band,
          symbol: code.symbol,
          delta: code.symbol - 60,
          value,
          code: code.code,
          codeLen: code.codeLen,
        })
        continue
      }
      if (band === 13) {
        const start = reader.pos
        let symbol: number
        let delta: number
        let code = 0
        let codeLen = 0
        let preamble = false
        if (noiseFlag-- > 0) {
          symbol = reader.readBits(9)
          delta = symbol - 256
          code = symbol
          codeLen = 9
          preamble = true
        } else {
          const read = readScalefactorCode(reader)
          symbol = read.symbol
          delta = symbol - 60
          code = read.code
          codeLen = read.codeLen
        }
        offsets[1] += delta
        const clipped = Math.max(-100, Math.min(155, offsets[1]!))
        ch.sfo[idx] = clipped
        steps.push({
          type: 'aac:scalefactor',
          category: 'aac',
          bitStart: start,
          bitEnd: reader.pos,
          frameIndex,
          channel: channelIndex,
          group: g,
          sfb,
          codebook: band,
          symbol,
          delta,
          value: clipped,
          code,
          codeLen,
          noisePreamble: preamble,
        })
        continue
      }
      const start = reader.pos
      const code = readScalefactorCode(reader)
      offsets[0] += code.symbol - 60
      if (offsets[0]! < 0 || offsets[0]! > 255) {
        throw new Error(`AAC scalefactor offset ${offsets[0]} is outside 0..255`)
      }
      const value = offsets[0]! - 100
      ch.sfo[idx] = value
      steps.push({
        type: 'aac:scalefactor',
        category: 'aac',
        bitStart: start,
        bitEnd: reader.pos,
        frameIndex,
        channel: channelIndex,
        group: g,
        sfb,
        codebook: band,
        symbol: code.symbol,
        delta: code.symbol - 60,
        value,
        code: code.code,
        codeLen: code.codeLen,
      })
    }
  }
}

function readPulseData(
  reader: AacBitReader,
  ch: AacChannelState,
  frameIndex: number,
  channelIndex: number,
  steps: DecodeStep[],
): { pulseStartSfb: number; positions: number[]; amplitudes: number[] } {
  const ics = ch.ics!
  const start = reader.pos
  const count = reader.readBits(2) + 1
  const pulseStartSfb = reader.readBits(6)
  if (pulseStartSfb >= ics.numSwb) {
    throw new Error(`AAC pulse_start_sfb ${pulseStartSfb} exceeds the ${ics.numSwb}-band table`)
  }
  const positions: number[] = []
  const amplitudes: number[] = []
  // The first offset counts from the first line of the named band;
  // later offsets count from the previous pulse position.
  let position = ics.swbOffsets[pulseStartSfb]!
  const limit = ics.swbOffsets[ics.numSwb]!
  for (let i = 0; i < count; i++) {
    position += reader.readBits(5)
    if (position >= limit) {
      throw new Error(`AAC pulse position ${position} lies past the last scalefactor band`)
    }
    positions.push(position)
    amplitudes.push(reader.readBits(4))
  }
  steps.push({
    type: 'aac:pulse',
    category: 'aac',
    bitStart: start,
    bitEnd: reader.pos,
    frameIndex,
    channel: channelIndex,
    pulseStartSfb,
    positions,
    amplitudes,
    description: `Pulse data: ${count} pulse${count === 1 ? '' : 'es'} from scalefactor band ${pulseStartSfb} — spectral positions ${positions.join(', ')}, amplitudes ${amplitudes.join(', ')}`,
  })
  return { pulseStartSfb, positions, amplitudes }
}

function readTnsData(
  reader: AacBitReader,
  ch: AacChannelState,
  frameIndex: number,
  channelIndex: number,
  steps: DecodeStep[],
): void {
  const ics = ch.ics!
  const isShort = ics.windowSequence === 2
  const maxOrder = isShort ? 7 : 12
  ch.tnsFilters = []
  for (let w = 0; w < ics.numWindows; w++) {
    const nFilt = reader.readBits(isShort ? 1 : 2)
    const filters: AacTnsFilter[] = []
    if (nFilt > 0) {
      const coefRes = reader.readBit()
      for (let f = 0; f < nFilt; f++) {
        const start = reader.pos
        const length = reader.readBits(isShort ? 4 : 6)
        const order = reader.readBits(isShort ? 3 : 5)
        if (order > maxOrder) {
          throw new Error(`AAC TNS order ${order} exceeds the LC limit ${maxOrder}`)
        }
        let direction = 0
        let coefCompress = 0
        const coefficients: number[] = []
        if (order > 0) {
          direction = reader.readBit()
          coefCompress = reader.readBit()
          const coefLen = coefRes + 3 - coefCompress
          const map = AAC_TNS_TMP2_MAP[2 * coefCompress + coefRes]!
          for (let i = 0; i < order; i++) coefficients.push(map[reader.readBits(coefLen)]!)
        }
        filters.push({ length, order, direction, coefCompress, coefRes, coefficients })
        steps.push({
          type: 'aac:tns',
          category: 'aac',
          bitStart: start,
          bitEnd: reader.pos,
          frameIndex,
          channel: channelIndex,
          window: w,
          filter: f,
          length,
          order,
          direction,
          coefCompress,
          coefRes,
          shortWindow: isShort,
          coefficients,
          description: `TNS: window ${w}, filter ${f} — length ${length} bands, order ${order}, ${direction ? 'backward' : 'forward'}${order ? `, coefficients ${coefficients.map((c) => c.toFixed(3)).join(', ')}` : ''}`,
        })
      }
    }
    ch.tnsFilters.push(filters)
  }
}

function applyPulse(
  ch: AacChannelState,
  pulse: { pulseStartSfb: number; positions: number[]; amplitudes: number[] },
): void {
  const ics = ch.ics!
  let sfb = pulse.pulseStartSfb
  for (let i = 0; i < pulse.positions.length; i++) {
    const pos = pulse.positions[i]!
    while (sfb + 1 < ics.swbOffsets.length && ics.swbOffsets[sfb + 1]! <= pos) sfb++
    const idx = sfb
    if (ch.bandType[idx] === 13) continue
    const scale = scaleForBand(ch, idx)
    if (scale === 0) continue
    const q = ch.quantized[pos]!
    const amp = pulse.amplitudes[i]!
    const next = q > 0 ? q + amp : q < 0 ? q - amp : -amp
    ch.quantized[pos] = next
    ch.coeffs[pos] = signedPow43(next) * scale
  }
}

function decodeSpectralData(
  reader: AacBitReader,
  ch: AacChannelState,
  state: AacDecodeState,
  frameIndex: number,
  channelIndex: number,
  steps: DecodeStep[],
): void {
  const ics = ch.ics!
  let groupStartWindow = 0
  for (let g = 0; g < ics.numWindowGroups; g++) {
    const groupLength = ics.groupLengths[g]!
    for (let sfb = 0; sfb < ics.maxSfb; sfb++) {
      const idx = g * ics.maxSfb + sfb
      const codebook = ch.bandType[idx]!
      if (codebook === 0 || codebook === 13 || codebook >= 14) continue
      const start = ics.swbOffsets[sfb]!
      const end = ics.swbOffsets[sfb + 1]!
      const scale = scaleForBand(ch, idx)
      const width = end - start
      if (codebook <= 4) {
        if (width % 4 !== 0) throw new Error(`AAC quad band ${sfb} has width ${width}`)
        for (let w = 0; w < groupLength; w++) {
          const base = (groupStartWindow + w) * 128
          for (let pos = start; pos < end; pos += 4) {
            const stepStart = reader.pos
            const code = readSpectralCode(reader, codebook)
            const tuple = decodeSpectralTuple(reader, codebook, code.vectorCode)
            const lineStart = base + pos
            for (let k = 0; k < 4; k++) {
              ch.quantized[lineStart + k] = tuple.quantized[k]!
              ch.coeffs[lineStart + k] = tuple.magnitudes[k]! * scale
            }
            steps.push({
              type: 'aac:spectral',
              category: 'aac',
              bitStart: stepStart,
              bitEnd: reader.pos,
              frameIndex,
              channel: channelIndex,
              group: g,
              windowInGroup: w,
              sfb,
              codebook,
              lineStart,
              lineCount: 4,
              values: tuple.magnitudes.map((v) => v * scale),
              quantized: tuple.quantized,
              code: code.code,
              codeLen: code.codeLen,
              escape: tuple.escape,
              signBits: tuple.signBits,
            })
          }
        }
      } else {
        if (width % 2 !== 0) throw new Error(`AAC pair band ${sfb} has width ${width}`)
        for (let w = 0; w < groupLength; w++) {
          const base = (groupStartWindow + w) * 128
          for (let pos = start; pos < end; pos += 2) {
            const stepStart = reader.pos
            const code = readSpectralCode(reader, codebook)
            const tuple = decodeSpectralTuple(reader, codebook, code.vectorCode)
            const lineStart = base + pos
            for (let k = 0; k < 2; k++) {
              ch.quantized[lineStart + k] = tuple.quantized[k]!
              ch.coeffs[lineStart + k] = tuple.magnitudes[k]! * scale
            }
            steps.push({
              type: 'aac:spectral',
              category: 'aac',
              bitStart: stepStart,
              bitEnd: reader.pos,
              frameIndex,
              channel: channelIndex,
              group: g,
              windowInGroup: w,
              sfb,
              codebook,
              lineStart,
              lineCount: 2,
              values: tuple.magnitudes.map((v) => v * scale),
              quantized: tuple.quantized,
              code: code.code,
              codeLen: code.codeLen,
              escape: tuple.escape,
              signBits: tuple.signBits,
            })
          }
        }
      }
    }
    groupStartWindow += groupLength
  }

  // PNS: noise bands are synthesized in the same group/sfb/window order
  // as the reference's spectral walk, using its LCG state.
  groupStartWindow = 0
  for (let g = 0; g < ics.numWindowGroups; g++) {
    const groupLength = ics.groupLengths[g]!
    for (let sfb = 0; sfb < ics.maxSfb; sfb++) {
      const idx = g * ics.maxSfb + sfb
      if (ch.bandType[idx] !== 13) continue
      const start = ics.swbOffsets[sfb]!
      const end = ics.swbOffsets[sfb + 1]!
      const scale = scaleForBand(ch, idx)
      for (let w = 0; w < groupLength; w++) {
        const base = (groupStartWindow + w) * 128
        const values = new Float64Array(end - start)
        let energy = 0
        for (let k = 0; k < values.length; k++) {
          state.randomState = (Math.imul(state.randomState, 1664525) + 1013904223) | 0
          const v = state.randomState
          values[k] = v
          energy += v * v
        }
        const factor = scale / Math.sqrt(energy)
        for (let k = 0; k < values.length; k++) {
          ch.coeffs[base + start + k] = values[k]! * factor
          ch.quantized[base + start + k] = 0
        }
      }
    }
    groupStartWindow += groupLength
  }
}

function decodeIcsBody(
  reader: AacBitReader,
  ch: AacChannelState,
  shared: AacIcsInfo | null,
  state: AacDecodeState,
  frameIndex: number,
  elementIndex: number,
  /** The channel's index in the config's CODED layout (not the
   *  element-local 0/1) — the identity every step and the Spectrum
   *  tab use, so multichannel files never collide CPE 0/1. */
  channelIndex: number,
  steps: DecodeStep[],
  emitIcsStep: boolean,
): { pulse: { pulseStartSfb: number; positions: number[]; amplitudes: number[] } | null } {
  const icsStart = reader.pos
  const globalGain = reader.readBits(8)
  const ics = shared ? { ...shared, globalGain } : null
  if (!shared) {
    const parsed = readIcsInfo(reader, state.frameLength, state.sampleRateIndex)
    parsed.globalGain = globalGain
    ch.ics = parsed
  } else {
    ch.ics = ics
  }
  const info = ch.ics!
  if (emitIcsStep) {
    steps.push({
      type: 'aac:ics',
      category: 'aac',
      bitStart: icsStart,
      bitEnd: reader.pos,
      frameIndex,
      elementIndex,
      channel: channelIndex,
      commonWindow: shared !== null,
      windowSequence: info.windowSequence,
      windowShape: info.windowShape,
      maxSfb: info.maxSfb,
      numWindowGroups: info.numWindowGroups,
      groupLengths: info.groupLengths,
      numWindows: info.numWindows,
      predictorPresent: info.predictorPresent,
      globalGain: info.globalGain,
      description: `ICS: ${info.windowSequence === 2 ? 'eight short windows' : info.windowSequence === 1 ? 'long-start' : info.windowSequence === 3 ? 'long-stop' : 'only long'}, ${info.windowShape ? 'KBD' : 'sine'} window, ${info.numWindowGroups} group${info.numWindowGroups === 1 ? '' : 's'}, max_sfb ${info.maxSfb}, global_gain ${info.globalGain}`,
    })
  }
  readSectionData(reader, ch, frameIndex, channelIndex, steps)
  readScalefactors(reader, ch, frameIndex, channelIndex, steps)

  let pulse: { pulseStartSfb: number; positions: number[]; amplitudes: number[] } | null = null
  const pulsePresent = reader.readBit() === 1
  if (pulsePresent) {
    if (info.windowSequence === 2) throw new Error('AAC pulse data is not allowed with eight short windows')
    pulse = readPulseData(reader, ch, frameIndex, channelIndex, steps)
  }

  ch.tnsPresent = reader.readBit() === 1
  if (ch.tnsPresent) readTnsData(reader, ch, frameIndex, channelIndex, steps)

  const gainControlPresent = reader.readBit() === 1
  if (gainControlPresent) {
    throw new Error('AAC SSR gain control data is not supported (AAC-LC only)')
  }

  decodeSpectralData(reader, ch, state, frameIndex, channelIndex, steps)
  if (pulse) applyPulse(ch, pulse)
  return { pulse }
}

function applyMidSide(
  left: AacChannelState,
  right: AacChannelState,
  mask: number[],
  msPresent: number,
): void {
  if (!msPresent) return
  const ics = left.ics!
  const maxSfb = Math.min(left.ics!.maxSfb, right.ics!.maxSfb)
  let groupStartWindow = 0
  for (let g = 0; g < ics.numWindowGroups; g++) {
    const groupLength = ics.groupLengths[g]!
    for (let sfb = 0; sfb < maxSfb; sfb++) {
      const idx = g * ics.maxSfb + sfb
      if (!mask[idx]) continue
      if (left.bandType[idx]! >= 13 || right.bandType[idx]! >= 13) continue
      const start = ics.swbOffsets[sfb]!
      const end = ics.swbOffsets[sfb + 1]!
      for (let w = 0; w < groupLength; w++) {
        const base = (groupStartWindow + w) * 128
        for (let k = start; k < end; k++) {
          const a = left.coeffs[base + k]!
          const b = right.coeffs[base + k]!
          left.coeffs[base + k] = a + b
          right.coeffs[base + k] = a - b
        }
      }
    }
    groupStartWindow += groupLength
  }
}

function applyIntensity(
  left: AacChannelState,
  right: AacChannelState,
  mask: number[],
  msPresent: number,
): void {
  const ics = right.ics!
  let groupStartWindow = 0
  for (let g = 0; g < ics.numWindowGroups; g++) {
    const groupLength = ics.groupLengths[g]!
    for (let sfb = 0; sfb < ics.maxSfb; sfb++) {
      const idx = g * ics.maxSfb + sfb
      const band = right.bandType[idx]!
      if (band !== 14 && band !== 15) continue
      let direction = band === 15 ? 1 : -1
      if (msPresent) direction *= 1 - 2 * (mask[idx] ?? 0)
      const scale = direction * scaleForBand(right, idx)
      const start = ics.swbOffsets[sfb]!
      const end = ics.swbOffsets[sfb + 1]!
      for (let w = 0; w < groupLength; w++) {
        const base = (groupStartWindow + w) * 128
        for (let k = start; k < end; k++) {
          right.coeffs[base + k] = left.coeffs[base + k]! * scale
        }
      }
    }
    groupStartWindow += groupLength
  }
}

function lpcFromTmp2(tmp2: number[]): number[] {
  const lpc = new Array<number>(tmp2.length).fill(0)
  for (let i = 0; i < tmp2.length; i++) {
    const r = -tmp2[i]!
    lpc[i] = r
    for (let j = 0; j < (i + 1) >> 1; j++) {
      const f = lpc[j]!
      const b = lpc[i - 1 - j]!
      lpc[j] = f + r * b
      lpc[i - 1 - j] = b + r * f
    }
  }
  return lpc
}

function applyTns(ch: AacChannelState): void {
  if (!ch.tnsPresent) return
  const ics = ch.ics!
  const mmm = Math.min(ics.tnsMaxBands, ics.maxSfb)
  if (mmm === 0) return
  for (let w = 0; w < ics.numWindows; w++) {
    let bottom = ics.numSwb
    const filters = ch.tnsFilters[w] ?? []
    for (const filter of filters) {
      const top = bottom
      bottom = Math.max(0, top - filter.length)
      const order = filter.order
      if (order === 0) continue
      const lpc = lpcFromTmp2(filter.coefficients)
      const startBand = Math.min(bottom, mmm)
      const endBand = Math.min(top, mmm)
      let start = ics.swbOffsets[startBand]!
      const end = ics.swbOffsets[endBand]!
      const size = end - start
      if (size <= 0) continue
      const inc = filter.direction ? -1 : 1
      if (filter.direction) start = end - 1
      start += w * 128
      for (let m = 0; m < size; m++, start += inc) {
        const limit = Math.min(m, order)
        for (let i = 1; i <= limit; i++) {
          ch.coeffs[start] = ch.coeffs[start]! - ch.coeffs[start - i * inc]! * lpc[i - 1]!
        }
      }
    }
  }
}

function skipPce(reader: AacBitReader): void {
  reader.readBits(2)
  reader.readBits(4)
  const front = reader.readBits(4)
  const side = reader.readBits(4)
  const back = reader.readBits(4)
  const lfe = reader.readBits(2)
  const assoc = reader.readBits(3)
  const cc = reader.readBits(4)
  if (reader.readBit() === 1) reader.readBits(4)
  if (reader.readBit() === 1) reader.readBits(4)
  if (reader.readBit() === 1) reader.readBits(3)
  for (let i = 0; i < front; i++) {
    reader.readBit()
    reader.readBits(4)
  }
  for (let i = 0; i < side; i++) {
    reader.readBit()
    reader.readBits(4)
  }
  for (let i = 0; i < back; i++) {
    reader.readBit()
    reader.readBits(4)
  }
  for (let i = 0; i < lfe; i++) reader.readBits(4)
  for (let i = 0; i < assoc; i++) reader.readBits(4)
  for (let i = 0; i < cc; i++) {
    reader.readBit()
    reader.readBits(4)
  }
  reader.alignToByte()
  const commentBytes = reader.readBits(8)
  reader.skipBits(commentBytes * 8)
}

/** DRC channel exclusions (ISO/IEC 14496-3 table 4.53): groups of
 *  seven exclusion bits, each followed by a continuation bit. Returns
 *  the number of whole bytes consumed, like the reference. */
function skipDrcChannelExclusions(reader: AacBitReader): number {
  let groups = 0
  for (;;) {
    for (let i = 0; i < 7; i++) reader.readBit()
    groups++
    if (reader.readBit() === 0) break
    if (groups > 32) throw new Error('AAC DRC channel exclusions are unreasonably long')
  }
  return groups
}

/** dynamic_range_info() (table 4.52), used only to find the next
 *  extension payload; returns the bytes it consumed including the
 *  byte holding the extension type (the reference's accounting). */
function skipDynamicRange(reader: AacBitReader): number {
  let bytes = 1
  let drcBands = 1
  if (reader.readBit() === 1) {
    reader.readBits(4) // pce_instance_tag
    reader.readBits(4) // tag reserved
    bytes++
  }
  if (reader.readBit() === 1) bytes += skipDrcChannelExclusions(reader)
  if (reader.readBit() === 1) {
    const bandIncr = reader.readBits(4)
    reader.readBits(4) // interpolation_scheme
    bytes++
    drcBands += bandIncr
    for (let i = 0; i < drcBands; i++) {
      reader.readBits(8) // band_top
      bytes++
    }
  }
  if (reader.readBit() === 1) {
    reader.readBits(7) // prog_ref_level
    reader.readBit() // reserved
    bytes++
  }
  for (let i = 0; i < drcBands; i++) {
    reader.readBit() // dyn_rng_sgn
    reader.readBits(7) // dyn_rng_ctl
    bytes++
  }
  return bytes
}

const ELEMENT_NAMES = ['SCE', 'CPE', 'CCE', 'LFE', 'DSE', 'PCE', 'FIL', 'END']

/** Decode one raw_data_block, including its trailing byte alignment. */
export function decodeRawDataBlock(
  bytes: Uint8Array,
  byteStart: number,
  byteEnd: number,
  config: AacConfig,
  state: AacDecodeState,
  frameIndex: number,
  steps: DecodeStep[],
  overlapTrace?: AacOverlapTrace[],
): AacRawBlockResult {
  const reader = new AacBitReader(bytes, byteStart, byteEnd, 'AAC raw_data_block')
  state.frameLength = config.frameLength
  state.sampleRateIndex = config.sampleRateIndex
  // A channel element absent from THIS raw_data_block must not be
  // replaced by the previous frame's state: clear the per-frame ICS
  // presence (the coded layout lookup below requires it).
  for (const ch of state.channels.values()) ch.ics = null

  const layout = AAC_CODED_LAYOUTS[config.channelConfiguration]
  if (!layout) {
    throw new Error(`AAC channel configuration ${config.channelConfiguration} is not decoded`)
  }
  const codedIndex = new Map<string, number>()
  layout.forEach((slot, index) => {
    codedIndex.set(channelKey(slot.type, slot.id, slot.channel), index)
  })
  const codedChannel = (type: number, id: number, channel: number): number => {
    const index = codedIndex.get(channelKey(type, id, channel))
    if (index === undefined) {
      throw new Error(`AAC channel configuration ${config.channelConfiguration} has no coded slot for element ${type} #${id} channel ${channel}`)
    }
    return index
  }

  let elementIndex = 0
  for (;;) {
    if (reader.bitsRemaining < 3) throw new Error('AAC raw_data_block ended without ID_END')
    const elemStart = reader.pos
    const elementType = reader.readBits(3)
    if (elementType === 7) {
      reader.alignToByte()
      steps.push({
        type: 'aac:element',
        category: 'aacContainer',
        bitStart: elemStart,
        bitEnd: reader.pos,
        frameIndex,
        elementIndex,
        elementType: 7,
        elementId: 0,
        channels: 0,
        commonWindow: false,
        description: 'END — the raw_data_block ends and pads to a byte boundary',
      })
      break
    }
    const elementId = reader.readBits(4)
    const elementStep: AacElementStep = {
      type: 'aac:element',
      category: 'aacContainer',
      bitStart: elemStart,
      bitEnd: reader.pos,
      frameIndex,
      elementIndex,
      elementType,
      elementId,
      channels: elementType === 1 ? 2 : 1,
      commonWindow: false,
      description: `Element: ${ELEMENT_NAMES[elementType] ?? elementType} #${elementId}`,
    }
    steps.push(elementStep)

    if (elementType === 0 || elementType === 3) {
      const ch = channelState(state, elementType, elementId, 0)
      resetForFrame(ch)
      decodeIcsBody(reader, ch, null, state, frameIndex, elementIndex, codedChannel(elementType, elementId, 0), steps, true)
      elementStep.bitEnd = reader.pos
      elementStep.description = `${ELEMENT_NAMES[elementType]} #${elementId} — ${elementType === 3 ? 'LFE' : 'one channel'}, ${ch.ics!.maxSfb} scalefactor bands, ${ch.ics!.windowSequence === 2 ? 'eight short' : 'long'} windows`
    } else if (elementType === 1) {
      const commonWindow = reader.readBit() === 1
      elementStep.commonWindow = commonWindow
      let shared: AacIcsInfo | null = null
      let msPresent = 0
      let mask: number[] = []
      if (commonWindow) {
        shared = readIcsInfo(reader, config.frameLength, config.sampleRateIndex)
        msPresent = reader.readBits(2)
        if (msPresent === 3) throw new Error('AAC ms_mask_present = 3 is reserved')
        const maskBits = shared.numWindowGroups * shared.maxSfb
        if (msPresent === 1) {
          for (let i = 0; i < maskBits; i++) mask.push(reader.readBit())
        } else if (msPresent === 2) {
          mask = new Array(maskBits).fill(1)
        } else {
          mask = new Array(maskBits).fill(0)
        }
      }
      const left = channelState(state, elementType, elementId, 0)
      const right = channelState(state, elementType, elementId, 1)
      resetForFrame(left)
      resetForFrame(right)
      decodeIcsBody(reader, left, shared, state, frameIndex, elementIndex, codedChannel(1, elementId, 0), steps, true)
      decodeIcsBody(reader, right, shared, state, frameIndex, elementIndex, codedChannel(1, elementId, 1), steps, false)
      if (commonWindow) {
        applyMidSide(left, right, mask, msPresent)
        applyIntensity(left, right, mask, msPresent)
        steps.push({
          type: 'aac:stereo',
          category: 'aac',
          bitStart: elemStart,
          bitEnd: reader.pos,
          frameIndex,
          elementIndex,
          mode: 'mid/side',
          msMaskPresent: msPresent,
          flags: mask,
          description: `CPE #${elementId}: common window, ${msPresent === 2 ? 'M/S on all bands' : msPresent === 1 ? 'per-band M/S mask' : 'no M/S'}; intensity bands ${right.bandType.some((b) => b === 14 || b === 15) ? 'present' : 'none'}`,
        })
      }
      elementStep.bitEnd = reader.pos
      elementStep.description = `CPE #${elementId} — two channels${commonWindow ? ', common window' : ''}, ${left.ics!.maxSfb} scalefactor bands`
    } else if (elementType === 2) {
      throw new Error('AAC coupling channel elements (CCE) are not supported')
    } else if (elementType === 4) {
      const byteAlign = reader.readBit() === 1
      let count = reader.readBits(8)
      if (count === 255) count += reader.readBits(8)
      if (byteAlign) reader.alignToByte()
      reader.skipBits(count * 8)
      elementStep.bitEnd = reader.pos
      elementStep.description = `DSE #${elementId} — ${count} ancillary data bytes (skipped)`
    } else if (elementType === 5) {
      skipPce(reader)
      elementStep.bitEnd = reader.pos
      elementStep.description = `PCE #${elementId} — program configuration (parsed for framing; channel config ${config.channelConfiguration} remains authoritative)`
    } else if (elementType === 6) {
      // FIL's 4-bit tag field IS the payload count (the reference reads
      // it as elem_id); 15 escapes to a following 8-bit count.
      let count = elementId
      if (count === 15) count += reader.readBits(8) - 1
      let remaining = count
      while (remaining > 0) {
        const type = reader.readBits(4)
        if (type === 0xd || type === 0xe) {
          throw new Error('AAC SBR extension data is present — this is HE-AAC, not plain AAC-LC')
        }
        if (type === 0xb) {
          // Dynamic-range info has a self-delimiting length; another
          // extension payload (possibly SBR) can follow it.
          const consumed = skipDynamicRange(reader)
          if (consumed <= 0 || consumed > remaining) {
            throw new Error('AAC dynamic-range extension length is invalid')
          }
          remaining -= consumed
          continue
        }
        // FILL, data elements and unknown extensions consume the rest
        // of the FIL payload (the reference's default branch).
        reader.skipBits(remaining * 8 - 4)
        remaining = 0
      }
      elementStep.bitEnd = reader.pos
      elementStep.description = `FIL — ${count} fill/extension byte${count === 1 ? '' : 's'}`
    } else {
      throw new Error(`AAC element type ${elementType} is not supported`)
    }
    elementIndex++
  }

  const coded = layout.map((slot) => {
    const ch = state.channels.get(channelKey(slot.type, slot.id, slot.channel))
    if (!ch || !ch.ics) {
      throw new Error(`AAC channel configuration ${config.channelConfiguration} expects ${slot.type === 1 ? 'CPE' : slot.type === 3 ? 'LFE' : 'SCE'} #${slot.id} channel ${slot.channel}, but the bitstream did not carry it`)
    }
    return ch
  })

  // TNS is applied per channel after stereo reconstruction and before
  // the filterbank (the reference's spectral_to_sample order).
  for (const ch of coded) applyTns(ch)

  const previousWindowSequences = coded.map((ch) => ch.window.prevWindowSequence)
  const synthesized = coded.map((ch, index) => {
    if (!overlapTrace) return synthesizeFrame(ch.coeffs, ch.ics!, config.frameLength, ch.window)
    const trace: AacOverlapTrace = {
      channel: index,
      frameIndex,
      windowSequence: ch.ics!.windowSequence,
      previousWindowSequence: ch.window.prevWindowSequence,
      windowShape: ch.ics!.windowShape,
      previousWindowShape: ch.window.prevWindowShape,
      leftContextStart: 0,
      leftContextEnd: 0,
      overlapStart: 0,
      overlapEnd: 0,
      previous: new Float64Array(),
      current: new Float64Array(),
      mixed: new Float64Array(),
    }
    const out = synthesizeFrame(ch.coeffs, ch.ics!, config.frameLength, ch.window, trace)
    overlapTrace.push(trace)
    return out
  })
  const outputOrder = AAC_OUTPUT_ORDERS[config.channelConfiguration]
  if (!outputOrder) {
    throw new Error(`AAC channel configuration ${config.channelConfiguration} has no output order`)
  }
  const outputChannels = outputOrder.map((index) => synthesized[index]!)
  return {
    bitEnd: reader.bytePosition,
    codedChannels: coded,
    outputChannels,
    windowSequences: coded.map((ch) => ch.ics!.windowSequence),
    previousWindowSequences,
    ...(overlapTrace ? { overlaps: overlapTrace } : {}),
  }
}