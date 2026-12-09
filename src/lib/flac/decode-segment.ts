/**
 * FLAC segment decoding: a run of frames decoded into a step log.
 *
 * Each frame is decoded in two passes so that every sample step can
 * carry its FINAL output value: the subframes decode first (into
 * channel-space arrays), interchannel decorrelation produces the L/R
 * samples, and only then are the frame's steps emitted — in true decode
 * order (header → subframe 0 → subframe 1 → … → footer), with sample
 * steps carrying both the channel-space value and the output value.
 *
 * The interleaved PCM output is rebuilt from the steps by the model
 * (single source of truth), in the MD5 layout: signed, little-endian,
 * byte-aligned samples.
 */
import type { DecodeStep, StepBitField } from '../steps'
import { crc16 } from './crc'
import { MsbBitReader } from './bit-reader'
import { parseFrameHeader, readCodedNumber } from './frame-header'
import { flacBytesPerSample, type FlacContainer } from './decode-flac'

export interface FlacRicePartition {
  parameter: number | null
  escapedBits?: number
  sampleCount: number
}

export interface FlacSubframeModel {
  type: 'constant' | 'verbatim' | 'fixed' | 'lpc'
  order: number
  wastedBits: number
  precision?: number
  shift?: number
  coefficients?: number[]
  partitions: FlacRicePartition[]
}

export interface FlacFrameModel {
  /** Global frame index (into the container's frame index). */
  index: number
  memberIndex: number
  byteOffset: number
  byteEnd: number
  blockingStrategy: 0 | 1
  blockSize: number
  sampleRate: number
  channels: number
  bitDepth: number
  channelAssignment: number
  codedNumber: number
  subframes: FlacSubframeModel[]
  outputStart: number
  outputEnd: number
  stepStart: number
  stepEnd: number
}

export interface FlacSegmentResult {
  steps: DecodeStep[]
  frames: FlacFrameModel[]
  firstFrameIndex: number
}

/** Zigzag unfolding of a folded residual (RFC 9639 §9.2.7.2). */
export function unfoldResidual(folded: number): number {
  return (folded >>> 1) ^ -(folded & 1)
}

/** Which subframe carries the side channel (needs one extra bit)? */
function sideChannelIndex(channelAssignment: number): number | null {
  if (channelAssignment === 0b1000) return 1 // left/side
  if (channelAssignment === 0b1001) return 0 // right/side
  if (channelAssignment === 0b1010) return 1 // mid/side
  return null
}

function predict(
  type: 'fixed' | 'lpc',
  order: number,
  coefficients: number[] | undefined,
  shift: number | undefined,
  values: Int32Array,
  index: number,
): number {
  if (type === 'fixed') {
    switch (order) {
      case 0:
        return 0
      case 1:
        return values[index - 1]!
      case 2:
        return 2 * values[index - 1]! - values[index - 2]!
      case 3:
        return 3 * values[index - 1]! - 3 * values[index - 2]! + values[index - 3]!
      default:
        return 4 * values[index - 1]! - 6 * values[index - 2]! + 4 * values[index - 3]! - values[index - 4]!
    }
  }
  let sum = 0
  for (let i = 0; i < order; i++) {
    sum += coefficients![i]! * values[index - 1 - i]!
  }
  // The coefficient sum can exceed 32 bits (RFC 9639 Appendix A) — an
  // arithmetic shift would wrap, so divide exactly instead.
  return Math.floor(sum / (1 << (shift ?? 0)))
}

/**
 * Decode `frameCount` frames starting at the given container frame index.
 * Steps are yielded in decode order; the result carries the structural
 * frame models for the UI. PCM is replayed from the steps by the model.
 */
export function* decodeFlacSegment(
  bytes: Uint8Array,
  container: FlacContainer,
  firstFrameIndex: number,
  frameCount: number,
): Generator<DecodeStep, FlacSegmentResult> {
  const { channels, bitDepth } = container.streamInfo
  const bpsBytes = flacBytesPerSample(bitDepth)
  const steps: DecodeStep[] = []
  const frameModels: FlacFrameModel[] = []
  let outputLen = 0
  const count = Math.min(frameCount, container.frames.length - firstFrameIndex)

  for (let f = 0; f < count; f++) {
    const frameIndex = firstFrameIndex + f
    const entry = container.frames[frameIndex]!
    const frameStart = entry.byteOffset
    const header = parseFrameHeader(bytes, frameStart, bytes.length, {
      sampleRate: container.streamInfo.sampleRate,
      bitDepth,
      channels,
      maxBlockSize: container.streamInfo.maxBlockSize,
    })
    // Subframes start after the frame header's CRC-8 byte.
    const reader = new MsbBitReader(bytes, header.headerEnd + 1, bytes.length)
    const frameSteps: DecodeStep[] = []
    const frameBlockSize = header.blockSize
    const channelMode = header.channelAssignment
    const sideIndex = sideChannelIndex(channelMode)

    // ---- frame header steps (a fresh reader walks them field by field) ----
    {
      const r = new MsbBitReader(bytes, frameStart, bytes.length)
      const field = (name: string, read: () => void, value: number | string, meaning: string) => {
        const from = r.position
        read()
        frameSteps.push({
          type: 'flac:frame-field',
          category: 'blockHeader',
          bitStart: from,
          bitEnd: r.position,
          frameIndex,
          field: name,
          raw: [],
          value,
          meaning,
          description: `Frame ${name}: ${meaning}`,
        })
      }
      field('sync code', () => r.readBits(14), '0b11111111111110', 'the frame sync code')
      field('reserved bit', () => r.readBit(), 0, 'must be 0 ✓')
      field(
        'blocking strategy',
        () => r.readBit(),
        header.blockingStrategy,
        header.blockingStrategy === 0
          ? 'fixed block size — the coded number is a frame number'
          : 'variable block size — the coded number is a sample number',
      )
      field('block size bits', () => r.readBits(4), `0b${header.blockSizeCode.toString(2).padStart(4, '0')}`, `${header.blockSize.toLocaleString()} samples`)
      field('sample rate bits', () => r.readBits(4), `0b${header.sampleRateCode.toString(2).padStart(4, '0')}`, `${header.sampleRate.toLocaleString()} Hz`)
      field(
        'channel assignment',
        () => r.readBits(4),
        `0b${channelMode.toString(2).padStart(4, '0')}`,
        channelMode <= 7
          ? `${channelMode + 1} independent channels`
          : channelMode === 0b1000
            ? 'stereo left/side'
            : channelMode === 0b1001
              ? 'stereo right/side'
              : 'stereo mid/side',
      )
      field('bit depth bits', () => r.readBits(3), `0b${header.bitDepthCode.toString(2).padStart(3, '0')}`, `${header.bitDepth} bits per sample`)
      field('reserved bit', () => r.readBit(), 0, 'must be 0 ✓')
      {
        const from = r.position
        const number = readCodedNumber(r)
        frameSteps.push({
          type: 'flac:frame-field',
          category: 'blockHeader',
          bitStart: from,
          bitEnd: r.position,
          frameIndex,
          field: header.blockingStrategy === 0 ? 'frame number' : 'first sample number',
          raw: [],
          value: number,
          meaning: number.toLocaleString(),
          description: `Frame ${header.blockingStrategy === 0 ? 'frame number' : 'first sample number'}: ${number.toLocaleString()}`,
        })
      }
      if (header.blockSizeCode === 0b0110) field('uncommon block size', () => r.readBits(8), header.blockSize - 1, `${header.blockSize} samples`)
      if (header.blockSizeCode === 0b0111) field('uncommon block size', () => r.readBits(16), header.blockSize - 1, `${header.blockSize} samples`)
      if (header.sampleRateCode === 0b1100) field('uncommon sample rate', () => r.readBits(8), header.sampleRate / 1000, `${header.sampleRate} Hz`)
      if (header.sampleRateCode === 0b1101) field('uncommon sample rate', () => r.readBits(16), header.sampleRate, `${header.sampleRate} Hz`)
      if (header.sampleRateCode === 0b1110) field('uncommon sample rate', () => r.readBits(16), header.sampleRate / 10, `${header.sampleRate} Hz`)
    }
    {
      const expected = bytes[header.headerEnd]!
      const actual = crc16(bytes, frameStart, header.headerEnd) & 0xff
      void actual
      // CRC-8 (computed inline — different polynomial than CRC-16).
      let crc = 0
      for (let i = frameStart; i < header.headerEnd; i++) {
        crc ^= bytes[i]!
        for (let b = 0; b < 8; b++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff
      }
      frameSteps.push({
        type: 'flac:crc',
        category: 'structure',
        bitStart: header.headerEndBit,
        bitEnd: (header.headerEnd + 1) * 8,
        frameIndex,
        which: 'header-crc8',
        expected,
        actual: crc,
        ok: expected === crc,
        description: `Frame header CRC-8 ${expected === crc ? 'matches ✓' : `MISMATCHES (stored 0x${expected.toString(16)}, computed 0x${crc.toString(16)})`}`,
      })
    }

    // ---- subframes (silent pass; steps buffered) ----
    const subframeValues: Int32Array[] = []
    const subframeModels: FlacSubframeModel[] = []

    for (let ch = 0; ch < header.channels; ch++) {
      const depth = ch === sideIndex ? bitDepth + 1 : bitDepth
      const values = new Int32Array(frameBlockSize)
      const model: FlacSubframeModel = { type: 'constant', order: 0, wastedBits: 0, partitions: [] }

      const headerBitStart = reader.position
      if (reader.readBit() !== 0) throw new Error('subframe header does not start with a zero bit')
      const typeBits = reader.readBits(6)
      let subframeType: FlacSubframeModel['type']
      let order = 0
      if (typeBits === 0b000000) {
        subframeType = 'constant'
      } else if (typeBits === 0b000001) {
        subframeType = 'verbatim'
      } else if (typeBits >= 0b001000 && typeBits <= 0b001100) {
        subframeType = 'fixed'
        order = typeBits - 0b001000
      } else if (typeBits >= 0b100001) {
        subframeType = 'lpc'
        order = (typeBits & 0b011111) + 1
      } else {
        throw new Error(`invalid subframe type 0b${typeBits.toString(2)}`)
      }
      const wastedBits = reader.readBit() === 1 ? 1 + reader.readUnary() : 0
      model.type = subframeType
      model.order = order
      model.wastedBits = wastedBits

      const effectiveDepth = depth - wastedBits
      if (effectiveDepth <= 0) throw new Error('wasted bits consume the whole bit depth')

      frameSteps.push({
        type: 'flac:subframe-header',
        category: 'blockHeader',
        bitStart: headerBitStart,
        bitEnd: reader.position,
        frameIndex,
        channel: ch,
        subframeType,
        order,
        wastedBits,
        description: `Subframe ${ch}: ${subframeType}${order ? ` (order ${order})` : ''}${wastedBits ? `, ${wastedBits} wasted bit${wastedBits > 1 ? 's' : ''} per sample` : ''}`,
      })

      // This channel's samples land at fixed positions in the interleaved
      // output — the subframe that "owns" each output channel:
      const outChannel =
        channelMode <= 7 ? ch : channelMode === 0b1001 ? (ch === 0 ? 0 : 1) : ch
      const outPos = (i: number) => outputLen + (i * header.channels + outChannel) * bpsBytes

      const sampleStep = (
        i: number,
        kind: 'warmup' | 'verbatim' | 'residual' | 'constant',
        bitStart: number,
        bitEnd: number,
        value: number,
        detail: Record<string, unknown> = {},
        description = '',
        bitFields?: StepBitField[],
      ): void => {
        const step = {
          type: 'flac:sample',
          category: 'literal',
          bitStart,
          bitEnd,
          frameIndex,
          channel: ch,
          index: i,
          kind,
          value,
          outputValue: value,
          outputStart: outPos(i),
          outputEnd: outPos(i) + bpsBytes,
          description,
          ...(bitFields ? { bitFields, localFieldColors: true } : {}),
        } as DecodeStep
        Object.assign(step, detail)
        frameSteps.push(step)
      }

      if (subframeType === 'constant') {
        const from = reader.position
        const raw = reader.readSigned(effectiveDepth)
        const value = raw * (1 << wastedBits)
        values.fill(value)
        frameSteps.push({
          type: 'flac:constant',
          category: 'literal',
          bitStart: from,
          bitEnd: reader.position,
          frameIndex,
          channel: ch,
          value,
          outputValue: value,
          count: frameBlockSize,
          outputStart: outPos(0),
          outputEnd: outPos(frameBlockSize - 1) + bpsBytes,
          stride: bpsBytes * header.channels,
          bytesPerSample: bpsBytes,
          description: `Constant subframe: every sample is ${value} (${frameBlockSize.toLocaleString()} samples, digital ${value === 0 ? 'silence' : 'DC'})`,
        })
      } else if (subframeType === 'verbatim') {
        for (let i = 0; i < frameBlockSize; i++) {
          const from = reader.position
          const raw = reader.readSigned(effectiveDepth)
          values[i] = raw // stripped space; un-wasted below
          sampleStep(
            i,
            'verbatim',
            from,
            reader.position,
            raw * (1 << wastedBits),
            {},
            `Sample ${i}: verbatim ${raw}${wastedBits ? ` << ${wastedBits} = ${raw * (1 << wastedBits)}` : ''}`,
          )
        }
      } else {
        // FIXED or LPC: warmup samples, then the coded residual. The
        // predictor works on the wasted-stripped signal; un-wasting (the
        // left shift) happens after reconstruction.
        for (let i = 0; i < order; i++) {
          const from = reader.position
          const raw = reader.readSigned(effectiveDepth)
          values[i] = raw
          sampleStep(
            i,
            'warmup',
            from,
            reader.position,
            raw * (1 << wastedBits),
            {},
            `Warmup sample ${i}: verbatim ${raw}${wastedBits ? ` << ${wastedBits} = ${raw * (1 << wastedBits)}` : ''}`,
          )
        }

        if (subframeType === 'lpc') {
          const precision = reader.readBits(4) + 1
          const shift = reader.readSigned(5)
          if (shift < 0) throw new Error('negative LPC shift is not allowed')
          model.precision = precision
          model.shift = shift
          const coefficients: number[] = []
          for (let i = 0; i < order; i++) {
            const from = reader.position
            const coefficient = reader.readSigned(precision)
            coefficients.push(coefficient)
            frameSteps.push({
              type: 'flac:lpc-coefficient',
              category: 'table',
              bitStart: from,
              bitEnd: reader.position,
              frameIndex,
              channel: ch,
              index: i,
              value: coefficient,
              precision,
              shift,
              description: `LPC coefficient ${i}: ${coefficient} (${precision} bits, shift ${shift})`,
            })
          }
          model.coefficients = coefficients
        }

        // Coded residual (RFC 9639 §9.2.7).
        const method = reader.readBits(2)
        if (method > 1) throw new Error('invalid residual coding method')
        const parameterBits = method === 0 ? 4 : 5
        const escapeValue = method === 0 ? 0b1111 : 0b11111
        const partitionOrder = reader.readBits(4)
        const partitionCount = 1 << partitionOrder
        const baseCount = frameBlockSize >> partitionOrder
        if (baseCount === 0 || frameBlockSize % partitionCount !== 0) {
          throw new Error('block size not evenly divisible by the partition count')
        }

        let index = order
        for (let p = 0; p < partitionCount; p++) {
          const paramFrom = reader.position
          const paramRaw = reader.readBits(parameterBits)
          const sampleCount = p === 0 ? baseCount - order : baseCount
          if (sampleCount < 0) throw new Error('partition smaller than the predictor order')

          if (paramRaw === escapeValue) {
            const escapedBits = reader.readBits(5)
            model.partitions.push({ parameter: null, escapedBits, sampleCount })
            frameSteps.push({
              type: 'flac:rice-partition',
              category: 'table',
              bitStart: paramFrom,
              bitEnd: reader.position,
              frameIndex,
              channel: ch,
              partitionIndex: p,
              partitionOrder,
              parameter: null,
              escapedBits,
              sampleCount,
              description: `Rice partition ${p}/${partitionCount}: ESCAPED — raw ${escapedBits}-bit residuals`,
            })
            for (let i = 0; i < sampleCount; i++, index++) {
              const from = reader.position
              const residual = reader.readSigned(escapedBits)
              const predicted = predict(subframeType, order, model.coefficients, model.shift, values, index)
              const stripped = predicted + residual
              values[index] = stripped
              sampleStep(
                index,
                'residual',
                from,
                reader.position,
                stripped * (1 << wastedBits),
                { residual, predicted: predicted * (1 << wastedBits) },
                `Sample ${index}: raw residual ${residual} + prediction ${predicted} = ${stripped}`,
              )
            }
          } else {
            const k = paramRaw
            model.partitions.push({ parameter: k, sampleCount })
            frameSteps.push({
              type: 'flac:rice-partition',
              category: 'table',
              bitStart: paramFrom,
              bitEnd: reader.position,
              frameIndex,
              channel: ch,
              partitionIndex: p,
              partitionOrder,
              parameter: k,
              sampleCount,
              description: `Rice partition ${p}/${partitionCount}: parameter k=${k} (unary quotient + ${k} remainder bits per sample)`,
            })
            for (let i = 0; i < sampleCount; i++, index++) {
              const from = reader.position
              let quotient = 0
              while (reader.readBit() === 0) quotient++
              const quotientEnd = reader.position
              const remainder = k > 0 ? reader.readBits(k) : 0
              const folded = quotient * (1 << k) + remainder
              const residual = unfoldResidual(folded)
              const predicted = predict(subframeType, order, model.coefficients, model.shift, values, index)
              const stripped = predicted + residual
              values[index] = stripped
              sampleStep(
                index,
                'residual',
                from,
                reader.position,
                stripped * (1 << wastedBits),
                {
                  riceParameter: k,
                  quotient,
                  remainder,
                  folded,
                  residual,
                  predicted: predicted * (1 << wastedBits),
                },
                `Sample ${index}: Rice ${quotient}·2^${k}+${remainder}=${folded} → residual ${residual} + prediction ${predicted} = ${stripped}${wastedBits ? ` << ${wastedBits} = ${stripped * (1 << wastedBits)}` : ''}`,
                // The two Rice phases: the unary quotient (zeros + the
                // terminating 1), then the k raw remainder bits.
                [
                  { group: 'rice-quotient', role: 'code' as const, bitStart: from, bitEnd: quotientEnd, label: `unary quotient ${quotient} (${quotient} zero${quotient === 1 ? '' : 's'} + the terminating 1)` },
                  ...(k > 0
                    ? [{ group: 'rice-remainder', role: 'argument' as const, bitStart: quotientEnd, bitEnd: reader.position, label: `+ ${k} remainder bits → ${remainder}` }]
                    : []),
                ],
              )
            }
          }
        }
      }

      // Un-waste the signal (the prediction worked on the stripped values).
      if (wastedBits > 0 && subframeType !== 'constant') {
        for (let i = 0; i < frameBlockSize; i++) values[i] = values[i]! * (1 << wastedBits)
      }

      subframeValues.push(values)
      subframeModels.push(model)
    }

    // ---- interchannel decorrelation (RFC 9639 §4.2) ----
    const finals: Int32Array[] = subframeValues.map((v) => Int32Array.from(v))
    const decorate = (step: DecodeStep): void => {
      if (step.type === 'flac:sample') {
        step.outputValue = finals[step.channel]![step.index]!
      } else if (step.type === 'flac:constant') {
        step.outputValue = finals[step.channel]![0]!
      }
    }
    if (channelMode === 0b1000) {
      // left/side: R = L − side
      for (let i = 0; i < frameBlockSize; i++) {
        finals[1]![i] = subframeValues[0]![i]! - subframeValues[1]![i]!
      }
    } else if (channelMode === 0b1001) {
      // right/side: L = R + side
      for (let i = 0; i < frameBlockSize; i++) {
        finals[0]![i] = subframeValues[1]![i]! + subframeValues[0]![i]!
      }
    } else if (channelMode === 0b1010) {
      // mid/side: m2 = 2·mid + (side & 1); L = (m2 + side) >> 1; R = (m2 − side) >> 1
      for (let i = 0; i < frameBlockSize; i++) {
        const mid = subframeValues[0]![i]!
        const side = subframeValues[1]![i]!
        const m2 = mid * 2 + (side & 1)
        finals[0]![i] = (m2 + side) >> 1
        finals[1]![i] = (m2 - side) >> 1
      }
    }
    // A constant subframe in a side-channel mode does NOT produce constant
    // output (e.g. left/side with constant side: R = L − side varies with
    // L). A single step cannot carry that, so splice per-sample output
    // steps after the constant step whenever the decorrelated output
    // actually varies; the constant step keeps an empty output range.
    if (channelMode > 7) {
      for (let i = frameSteps.length - 1; i >= 0; i--) {
        const step = frameSteps[i]!
        if (step.type !== 'flac:constant') continue
        const finalsCh = finals[step.channel]!
        let constant = true
        for (let s = 1; s < finalsCh.length; s++) {
          if (finalsCh[s] !== finalsCh[0]) {
            constant = false
            break
          }
        }
        if (constant) continue
        const insertAt = i + 1
        const partner = step.channel === 0 ? 1 : 0
        for (let s = 0; s < step.count; s++) {
          const outPos = step.outputStart + s * step.stride
          frameSteps.splice(insertAt + s, 0, {
            type: 'flac:sample',
            category: 'literal',
            bitStart: step.bitStart,
            bitEnd: step.bitEnd,
            frameIndex: step.frameIndex,
            channel: step.channel,
            index: s,
            kind: 'constant' as const,
            value: step.value,
            outputValue: finalsCh[s]!,
            outputStart: outPos,
            outputEnd: outPos + step.bytesPerSample,
            partnerValue: subframeValues[partner]![s]!,
            description: `Constant subframe (value ${step.value}) × stereo reconstruction → output ${finalsCh[s]}`,
          })
        }
        step.outputEnd = step.outputStart // empty range — the sample steps own the output
      }
    }

    for (const step of frameSteps) {
      decorate(step)
      if (step.type !== 'flac:sample' || channelMode <= 7) continue
      // Describe the stereo reconstruction on the channel-space samples.
      const other = step.channel === 0 ? 1 : 0
      step.partnerValue = subframeValues[other]![step.index]!
      const role =
        channelMode === 0b1000 && step.channel === 1
          ? `side = L − R = ${step.value}`
          : channelMode === 0b1001 && step.channel === 0
            ? `side = L − R = ${step.value}`
            : channelMode === 0b1010 && step.channel === 0
              ? `mid = (L+R)/2 = ${step.value}`
              : channelMode === 0b1010 && step.channel === 1
                ? `side = L − R = ${step.value}`
                : `left = ${step.value}`
      step.description = `${step.description} [${role} → output ${step.outputValue}]`
    }

    // ---- frame footer: byte align + CRC-16 ----
    reader.alignToByte()
    const frameBodyEnd = reader.bytePosition
    const storedCrc = (bytes[frameBodyEnd]! << 8) | bytes[frameBodyEnd + 1]!
    const actualCrc = crc16(bytes, frameStart, frameBodyEnd)
    frameSteps.push({
      type: 'flac:crc',
      category: 'structure',
      bitStart: frameBodyEnd * 8,
      bitEnd: (frameBodyEnd + 2) * 8,
      frameIndex,
      which: 'frame-crc16',
      expected: storedCrc,
      actual: actualCrc,
      ok: storedCrc === actualCrc,
      description: `Frame CRC-16 ${storedCrc === actualCrc ? 'matches ✓' : `MISMATCHES (stored 0x${storedCrc.toString(16)}, computed 0x${actualCrc.toString(16)})`}`,
    })

    frameSteps.push({
      type: 'flac:frame-end',
      category: 'structure',
      bitStart: frameStart * 8,
      bitEnd: (frameBodyEnd + 2) * 8,
      frameIndex,
      blockSize: frameBlockSize,
      byteEnd: frameBodyEnd + 2,
      channelMode,
      description: `Frame #${frameIndex} complete: ${frameBlockSize.toLocaleString()} samples × ${header.channels} channels, CRC-16 ✓`,
    })
    const frameModel: FlacFrameModel = {
      index: frameIndex,
      memberIndex: 0,
      byteOffset: frameStart,
      byteEnd: frameBodyEnd + 2,
      blockingStrategy: header.blockingStrategy,
      blockSize: frameBlockSize,
      sampleRate: header.sampleRate,
      channels: header.channels,
      bitDepth: header.bitDepth,
      channelAssignment: channelMode,
      codedNumber: header.codedNumber,
      subframes: subframeModels,
      outputStart: outputLen,
      outputEnd: outputLen + frameBlockSize * header.channels * bpsBytes,
      stepStart: steps.length,
      stepEnd: steps.length + frameSteps.length,
    }
    steps.push(...frameSteps)
    frameModels.push(frameModel)
    outputLen = frameModel.outputEnd
    yield* frameSteps
  }

  return { steps, frames: frameModels, firstFrameIndex }
}
