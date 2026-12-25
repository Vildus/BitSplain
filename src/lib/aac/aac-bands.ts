/**
 * AAC scalefactor-band geometry and timeline-derived band state.
 *
 * The Codes and Spectrum tabs share this module so a band's codebook,
 * scalefactor value, window-group label and read state are the same in
 * both. A long window has ONE window group (the raw index 0 the UI must
 * not present as a mystery); eight-short windows have one group per
 * run of windows, and the group's scalefactors apply to every window
 * in that run.
 */
import type { DecodeStep } from '../steps'
import { AAC_CODED_LAYOUTS, AAC_OUTPUT_ORDERS, AAC_SWB_OFFSET_1024, AAC_SWB_OFFSET_120, AAC_SWB_OFFSET_128, AAC_SWB_OFFSET_960 } from './tables'
import type { AacConfig } from './config'
import type { AacFrameModel, AacSegmentModel } from './aac-model'

export type AacIcsStep = Extract<DecodeStep, { type: 'aac:ics' }>
export type AacSectionStep = Extract<DecodeStep, { type: 'aac:section' }>
export type AacScalefactorStep = Extract<DecodeStep, { type: 'aac:scalefactor' }>

export interface AacBandLayout {
  ics: AacIcsStep
  frameLength: 960 | 1024
  sampleRateIndex: number
  short: boolean
  shortN: number
  /** Coefficient slots in the display axis (long: frameLength, short: 1024). */
  slotCount: number
  /** Scalefactor-band offsets within one window. */
  offsets: readonly number[]
  maxSfb: number
  numWindowGroups: number
  groupLengths: number[]
  /** Group index per window (short: 0..7; long: [0]). */
  windowGroup: number[]
  /** First window index of each group. */
  groupStartWindow: number[]
  /** Coefficient-slot base of each window (short: w*128; long: 0). */
  windowSlotStart: number[]
}

export interface AacBandState {
  group: number
  sfb: number
  /** Band edges within one window. */
  start: number
  end: number
  codebook: number | null
  value: number | null
  delta: number | null
  symbol: number | null
  code: number | null
  codeLen: number
  /** Timeline step index of the section/scalefactor that set them. */
  sectionStep: number
  scalefactorStep: number
  read: boolean
}

export interface AacScalefactorView {
  layout: AacBandLayout | null
  ics: AacIcsStep | null
  /** Every band of every window group, in group/sfb order. */
  bands: AacBandState[]
  /** The current step when it is a scalefactor/section of this channel. */
  current: AacScalefactorStep | null
  currentSection: AacSectionStep | null
  /** The band the timeline is on — a scalefactor read or a spectral
   *  tuple in that band. */
  currentBand: { group: number; sfb: number } | null
}

function offsetsFor(ics: AacIcsStep, frameLength: 960 | 1024, sampleRateIndex: number): readonly number[] {
  if (ics.windowSequence === 2) {
    return (frameLength === 960 ? AAC_SWB_OFFSET_120 : AAC_SWB_OFFSET_128)[sampleRateIndex] ?? []
  }
  return (frameLength === 960 ? AAC_SWB_OFFSET_960 : AAC_SWB_OFFSET_1024)[sampleRateIndex] ?? []
}

/** The geometry of one channel's scalefactor bands. Returns null when
 *  the ICS (or its sample-rate table row) is not available yet. */
export function aacBandLayout(
  ics: AacIcsStep | null,
  frameLength: 960 | 1024,
  sampleRateIndex: number,
): AacBandLayout | null {
  if (!ics) return null
  const offsets = offsetsFor(ics, frameLength, sampleRateIndex)
  if (offsets.length === 0) return null
  const short = ics.windowSequence === 2
  const shortN = frameLength === 960 ? 120 : 128
  const maxSfb = Math.min(ics.maxSfb, offsets.length - 1)
  const numWindowGroups = short ? Math.max(1, ics.numWindowGroups) : 1
  const groupLengths = short
    ? Array.from({ length: numWindowGroups }, (_, g) => Math.max(1, ics.groupLengths[g] ?? 1))
    : [1]
  const windowGroup: number[] = []
  const groupStartWindow: number[] = []
  let window = 0
  for (let g = 0; g < numWindowGroups; g++) {
    groupStartWindow.push(window)
    for (let i = 0; i < groupLengths[g]!; i++) windowGroup.push(g)
    window += groupLengths[g]!
  }
  const windowSlotStart = short ? Array.from({ length: 8 }, (_, w) => w * 128) : [0]
  return {
    ics,
    frameLength,
    sampleRateIndex,
    short,
    shortN,
    slotCount: short ? 1024 : frameLength,
    offsets,
    maxSfb,
    numWindowGroups,
    groupLengths,
    windowGroup,
    groupStartWindow,
    windowSlotStart,
  }
}

/** The windows a scalefactor group applies to. */
export function aacGroupWindows(layout: AacBandLayout, group: number): number[] {
  if (!layout.short) return [0]
  const start = layout.groupStartWindow[group] ?? 0
  const length = layout.groupLengths[group] ?? 1
  return Array.from({ length }, (_, i) => start + i)
}

/** Human label for the raw group index — never a bare "0" for long
 *  windows, which is what made the old scalefactor table unreadable. */
export function aacWindowGroupLabel(layout: AacBandLayout | null, group: number): string {
  if (!layout || !layout.short) return 'long window'
  const windows = aacGroupWindows(layout, group)
  const first = windows[0] ?? 0
  const last = windows[windows.length - 1] ?? first
  return first === last ? `g${group} · window ${first}` : `g${group} · windows ${first}–${last}`
}

/** Output-channel index for a coded channel, for labels. */
export function aacOutputChannel(coded: number, config: AacConfig): number {
  return AAC_OUTPUT_ORDERS[config.channelConfiguration]?.indexOf(coded) ?? -1
}

export function aacChannelLabel(coded: number, config: AacConfig): string {
  const output = aacOutputChannel(coded, config)
  return output >= 0 ? `out ${output} · coded ${coded}` : `coded ${coded}`
}

function stepAt(segment: AacSegmentModel, globalIndex: number): DecodeStep | undefined {
  return segment.steps[globalIndex - segment.stepStart]
}


/** Find the ICS that describes `channel` at a timeline position.
 *  A common-window CPE emits one ICS (for its left channel) that also
 *  describes the right; a non-common CPE emits one per channel, so a
 *  different channel's ICS must never be borrowed. */
export function aacChannelIcsAt(
  segment: AacSegmentModel,
  frame: AacFrameModel,
  channel: number,
  timelineIndex: number,
): { channelIcs: AacIcsStep | null; fallbackIcs: AacIcsStep | null } {
  const end = Math.min(frame.stepEnd, timelineIndex + 1)
  let channelIcs: AacIcsStep | null = null
  const commonElements = new Set<number>()
  const slots = AAC_CODED_LAYOUTS[frame.config.channelConfiguration] ?? []
  for (let i = frame.stepStart; i < end; i++) {
    const step = stepAt(segment, i)
    if (step?.type !== 'aac:element' || step.elementType !== 1 || !step.commonWindow) continue
    const carriesChannel = slots.some(
      (slot, codedIndex) => slot.type === 1 && slot.id === step.elementId && codedIndex === channel,
    )
    if (carriesChannel) commonElements.add(step.elementIndex)
  }
  let fallbackIcs: AacIcsStep | null = null
  for (let i = frame.stepStart; i < end; i++) {
    const step = stepAt(segment, i)
    if (step?.type !== 'aac:ics') continue
    if (step.channel === channel && channelIcs === null) channelIcs = step
    if (
      fallbackIcs === null &&
      step.commonWindow &&
      commonElements.has(step.elementIndex)
    ) {
      fallbackIcs = step
    }
  }
  return { channelIcs, fallbackIcs }
}

/** The channel's scalefactor bands and their values at a timeline
 *  position. Bands exist as soon as their section is read; their value
 *  appears when the scalefactor step is reached. Future values stay
 *  null — the UI must not show them as decoded. */
export function aacScalefactorsAt(
  segment: AacSegmentModel,
  frame: AacFrameModel,
  channel: number,
  timelineIndex: number,
): AacScalefactorView {
  const end = Math.min(frame.stepEnd, timelineIndex + 1)
  const { channelIcs, fallbackIcs } = aacChannelIcsAt(segment, frame, channel, timelineIndex)
  const ics = channelIcs ?? fallbackIcs
  const layout = aacBandLayout(ics, frame.config.frameLength, frame.config.sampleRateIndex)
  if (!layout) {
    return { layout: null, ics, bands: [], current: null, currentSection: null, currentBand: null }
  }

  const bands: AacBandState[] = []
  const byKey = new Map<string, AacBandState>()
  for (let g = 0; g < layout.numWindowGroups; g++) {
    for (let sfb = 0; sfb < layout.maxSfb; sfb++) {
      const band: AacBandState = {
        group: g,
        sfb,
        start: layout.offsets[sfb]!,
        end: layout.offsets[sfb + 1]!,
        codebook: null,
        value: null,
        delta: null,
        symbol: null,
        code: null,
        codeLen: 0,
        sectionStep: -1,
        scalefactorStep: -1,
        read: false,
      }
      bands.push(band)
      byKey.set(`${g}:${sfb}`, band)
    }
  }

  let current: AacScalefactorStep | null = null
  let currentSection: AacSectionStep | null = null
  let currentBand: { group: number; sfb: number } | null = null
  for (let i = frame.stepStart; i < end; i++) {
    const step = stepAt(segment, i)
    if (!step || !('channel' in step) || step.channel !== channel) continue
    if (step.type === 'aac:section') {
      for (let sfb = step.sfbStart; sfb < step.sfbEnd; sfb++) {
        const band = byKey.get(`${step.group}:${sfb}`)
        if (band) {
          band.codebook = step.codebook
          band.sectionStep = i
        }
      }
      if (i === timelineIndex) {
        currentSection = step
        currentBand = { group: step.group, sfb: step.sfbStart }
      }
    } else if (step.type === 'aac:scalefactor') {
      const band = byKey.get(`${step.group}:${step.sfb}`)
      if (band) {
        band.value = step.value
        band.delta = step.delta
        band.symbol = step.symbol
        band.code = step.code
        band.codeLen = step.codeLen
        band.scalefactorStep = i
        band.read = true
      }
      if (i === timelineIndex) {
        current = step
        currentBand = { group: step.group, sfb: step.sfb }
      }
    } else if (step.type === 'aac:spectral' && i === timelineIndex) {
      currentBand = { group: step.group, sfb: step.sfb }
    }
  }

  return { layout, ics, bands, current, currentSection, currentBand }
}

/** The band a coefficient slot belongs to, within one window row. */
export function aacBandAtSlot(
  layout: AacBandLayout,
  slotInWindow: number,
): number {
  for (let sfb = 0; sfb < layout.maxSfb; sfb++) {
    if (slotInWindow >= layout.offsets[sfb]! && slotInWindow < layout.offsets[sfb + 1]!) {
      return sfb
    }
  }
  return -1
}

/** Scalefactor gain in dB for ordinary/noise bands (the magnitude of
 *  the decoder's 2^(value/4) factor). Intensity positions use a
 *  different formula and are labelled as positions, not gains. */
export function aacScalefactorDb(value: number): number {
  return value * ((20 * Math.log10(2)) / 4)
}