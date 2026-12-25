/**
 * The AAC spectrum view's data: the dequantized MDCT lines a frame's
 * spectral Huffman steps have written at a timeline position, and — once
 * the frame's synthesis step is reached — the exact per-coded-channel
 * coefficient buffer the filterbank read (after PNS, M/S/intensity,
 * pulse and TNS). The live fill is therefore honest at both ends: while
 * the frame is being read it shows the Huffman-decoded lines that exist
 * so far; at synthesis it shows the real filterbank input.
 *
 * Long windows fill `frameLength` lines; eight-short windows fill eight
 * 128-slot rows (960-sample frames use the first 120 of each row, the
 * reference's 128-stride layout), with scalefactor bands repeating
 * inside every row. Only steps at or before the timeline cursor
 * contribute: future coefficients are not shown as if decoded.
 */
import type { DecodeStep } from '../steps'
import {
  AAC_SWB_OFFSET_1024,
  AAC_SWB_OFFSET_120,
  AAC_SWB_OFFSET_128,
  AAC_SWB_OFFSET_960,
} from './tables'
import type { AacFrameModel, AacSegmentModel } from './aac-model'

type AacSpectralStep = Extract<DecodeStep, { type: 'aac:spectral' }>
type AacIcsStep = Extract<DecodeStep, { type: 'aac:ics' }>
type AacSynthesisStep = Extract<DecodeStep, { type: 'aac:synthesis' }>

export interface AacSpectrumView {
  /** Dequantized MDCT coefficients by coefficient-slot index. */
  values: Float64Array
  /** How many slots the display axis has (long: frameLength, short: 1024). */
  slotCount: number
  /** Slots written by spectral steps (or present in the final buffer). */
  decodedLines: number
  /** The current spectral tuple's first slot and width (for the marker). */
  currentLine: number
  currentWidth: number
  /** Scalefactor-band edges, in the same slot coordinates as `values`. */
  bands: number[]
  /** The ICS the band geometry came from (null before it is decoded). */
  ics: AacIcsStep | null
  /** The step that wrote each slot (hover readout; absent for PNS). */
  lineSteps: (AacSpectralStep | undefined)[]
  /** True once the frame's synthesis step is reached: `values` is then
   *  the exact post-PNS/stereo/pulse/TNS filterbank input. */
  final: boolean
  /** Which slots are real coefficients (short rows have 120 of 128). */
  validSlots: Uint8Array
}

function swbOffsets(ics: AacIcsStep, frameLength: 960 | 1024, sampleRateIndex: number): readonly number[] {
  if (ics.windowSequence === 2) {
    return (frameLength === 960 ? AAC_SWB_OFFSET_120 : AAC_SWB_OFFSET_128)[sampleRateIndex] ?? []
  }
  return (frameLength === 960 ? AAC_SWB_OFFSET_960 : AAC_SWB_OFFSET_1024)[sampleRateIndex] ?? []
}

/** The band edges repeated into the window rows (eight-short) or the
 *  single long window. Used for shading only — the exact bands stay
 *  the decoder's scalefactor-band table. */
export function aacSpectrumBands(
  ics: AacIcsStep,
  frameLength: 960 | 1024,
  sampleRateIndex: number,
): number[] {
  const offsets = swbOffsets(ics, frameLength, sampleRateIndex)
  const maxSfb = Math.min(ics.maxSfb, Math.max(0, offsets.length - 1))
  if (ics.windowSequence !== 2) return offsets.slice(0, maxSfb + 1)
  const bands: number[] = []
  for (let w = 0; w < 8; w++) {
    for (let sfb = 0; sfb <= maxSfb; sfb++) bands.push(w * 128 + offsets[sfb]!)
  }
  return bands
}

/** Find the frame step at a timeline index (frames have global step
 *  ranges; the segment stores the steps those ranges index). */
function stepAt(segment: AacSegmentModel, globalIndex: number): DecodeStep | undefined {
  return segment.steps[globalIndex - segment.stepStart]
}

export function aacSpectrumAt(
  segment: AacSegmentModel,
  frame: AacFrameModel,
  channel: number,
  timelineIndex: number,
): AacSpectrumView {
  const end = Math.min(frame.stepEnd, timelineIndex + 1)

  // First pass: the selected channel's own ICS (its window sequence
  // decides the slot geometry) and its synthesis step (the final
  // post-processing coefficient buffer).
  let channelIcs: AacIcsStep | null = null
  let fallbackIcs: AacIcsStep | null = null
  let synthesis: AacSynthesisStep | null = null
  for (let i = frame.stepStart; i < end; i++) {
    const step = stepAt(segment, i)
    if (!step) continue
    if (step.type === 'aac:ics') {
      if (fallbackIcs === null) fallbackIcs = step
      if (step.channel === channel && channelIcs === null) channelIcs = step
    } else if (step.type === 'aac:synthesis') {
      synthesis = step
    }
  }

  const sequence = channelIcs?.windowSequence ?? frame.windowSequences[channel] ?? 0
  const short = sequence === 2
  const shortN = frame.config.frameLength === 960 ? 120 : 128
  const slotCount = short ? 1024 : frame.config.frameLength
  const validSlots = new Uint8Array(slotCount)
  if (short) {
    for (let w = 0; w < 8; w++) {
      for (let i = 0; i < shortN; i++) validSlots[w * 128 + i] = 1
    }
  } else {
    validSlots.fill(1)
  }

  const values = new Float64Array(slotCount)
  const lineSteps: (AacSpectralStep | undefined)[] = new Array(slotCount)
  let currentLine = -1
  let currentWidth = 0
  // Second pass: the live Huffman-decoded lines.
  for (let i = frame.stepStart; i < end; i++) {
    const step = stepAt(segment, i)
    if (!step || step.type !== 'aac:spectral' || step.channel !== channel) continue
    for (let k = 0; k < step.lineCount; k++) {
      const at = step.lineStart + k
      if (at < 0 || at >= slotCount) continue
      values[at] = step.values[k] ?? 0
      lineSteps[at] = step
    }
    if (i === timelineIndex) {
      currentLine = step.lineStart
      currentWidth = step.lineCount
    }
  }

  // At (or after) the synthesis step the exact filterbank input is
  // known — PNS noise bands, pulse adjustments, M/S/intensity and TNS
  // are all folded into these coefficients.
  const finalCoefficients = synthesis?.spectra?.[channel]
  const final = finalCoefficients !== undefined
  if (finalCoefficients) {
    for (let i = 0; i < slotCount; i++) values[i] = finalCoefficients[i] ?? 0
  }

  let decodedLines = 0
  for (let i = 0; i < slotCount; i++) {
    if (validSlots[i] && (final || lineSteps[i])) decodedLines++
  }
  const ics = channelIcs ?? fallbackIcs
  const bands = ics ? aacSpectrumBands(ics, frame.config.frameLength, frame.config.sampleRateIndex) : []
  return {
    values,
    slotCount,
    decodedLines,
    currentLine,
    currentWidth,
    bands,
    ics,
    lineSteps,
    final,
    validSlots,
  }
}
