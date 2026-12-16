/**
 * The live decode state of the granule the timeline is inside: which
 * spectrum lines the Huffman stages have written so far, which band is
 * current, and where the granule's scalefactor bands lie. Both the
 * Blocks & Codes stage view and the Spectrum tab render from this, so
 * the two always agree.
 */
import type { Mp3SegmentModel } from './mp3-model'
import { scfFromIscf } from './decode-mp3-core'

export interface GranuleProgress {
  frameIndex: number
  granule: number
  channel: number
  /** The spectrum lines written so far (576 entries, undecoded = 0). */
  values: Float32Array
  /** How many lines have been written (the highest written line + width). */
  lines: number
  /** The current step's first line (-1 when the current step writes none). */
  currentLine: number
  /** The current step's line width (2 for a pair, 4 for a quad, 0 otherwise). */
  currentWidth: number
  /** The current step's scalefactor band (-1 when none). */
  band: number
  /** The granule's scalefactor-band boundaries in line indices. */
  bands: number[]
  /** True once the granule's own step (and its result) is on the timeline. */
  complete: boolean
}

const STEPS_WITH_GRANULE = new Set([
  'mp3:side-info',
  'mp3:scf',
  'mp3:huffman',
  'mp3:count1',
  'mp3:granule',
])

/**
 * The granule decode state at timeline position `current` (a step index
 * in the segment's step array), or null when the position is not inside
 * a granule's decode.
 */
export function granuleProgressAt(segment: Mp3SegmentModel, current: number): GranuleProgress | null {
  const index = Math.max(0, Math.min(current, segment.steps.length - 1))
  const step = segment.steps[index]
  if (!step) return null

  const id = identifyGranule(segment, index)
  if (!id) return null
  const { frameIndex, granule, channel, complete } = id

  // The band edges come from the granule's own step (the scalefactor
  // band table is side-info data — known before any Huffman bit).
  const granuleStep = findGranuleStep(segment, index, frameIndex, granule)
  const bands = granuleStep?.bands ?? [0, 576]

  // Replay the granule-channel's Huffman steps up to and including the
  // current position.
  const values = new Float32Array(576)
  let lines = 0
  let currentLine = -1
  let currentWidth = 0
  let band = -1
  for (let i = 0; i <= index; i++) {
    const s = segment.steps[i]
    if (s.type === 'mp3:huffman' && s.frameIndex === frameIndex && s.granule === granule && s.channel === channel) {
      values[s.line] = s.xv
      values[s.line + 1] = s.yv
      lines = Math.max(lines, s.line + 2)
      band = s.band
      if (i === index) {
        currentLine = s.line
        currentWidth = 2
      }
    } else if (s.type === 'mp3:count1' && s.frameIndex === frameIndex && s.granule === granule && s.channel === channel) {
      values[s.line] = s.q0
      values[s.line + 1] = s.q1
      values[s.line + 2] = s.q2
      values[s.line + 3] = s.q3
      lines = Math.max(lines, s.line + 4)
      band = s.band
      if (i === index) {
        currentLine = s.line
        currentWidth = 4
      }
    }
  }
  if (complete) lines = 576

  return { frameIndex, granule, channel, values, lines, currentLine, currentWidth, band, bands, complete }
}

/**
 * The scalefactor state of the granule the timeline is inside: the four
 * groups' raw values (which have landed so far), and the per-band
 * multipliers rebuilt exactly as the decoder computes them (scfFromIscf
 * — verified against the granule step's own scalefactors by the corpus
 * tests). The Blocks & Codes scf chart and the Spectrum floor overlay
 * both render from this.
 */
export interface GranuleScf {
  frameIndex: number
  granule: number
  channel: number
  /** Scalefactor-band boundaries in line indices (from the granule step). */
  bands: number[]
  /** The groups in read order; `read` = landed at/before the position. */
  groups: { group: number; bandStart: number; values: number[]; reused: boolean; bits: number; read: boolean }[]
  /** The rebuilt per-band multipliers (40 entries; scf[b] = the
   *  smallest nonzero line magnitude band b can represent). */
  scf: Float32Array
  /** dB per band relative to the granule's loudest band (0 dB = max). */
  db: number[]
  /** The gains that shaped the staircase (from the side-info step). */
  gains: { globalGain: number; scalefacScale: boolean }
  /** True once every group has landed (or the granule is complete). */
  complete: boolean
}

export function granuleScfAt(
  segment: Mp3SegmentModel,
  current: number,
  /** Explicit granule-channel (the Spectrum tab's selection); defaults
   *  to whatever the timeline position is inside. */
  target?: { frameIndex: number; granule: number; channel: number; complete?: boolean },
): GranuleScf | null {
  const index = Math.max(0, Math.min(current, segment.steps.length - 1))
  const step = segment.steps[index]
  if (!step && !target) return null
  const id = target ?? identifyGranule(segment, index)
  if (!id) return null
  const { frameIndex, granule, channel } = id
  let complete = id.complete ?? false

  // Has the timeline already passed this granule entirely? (Its groups
  // are then "read" even for a selection behind the timeline.)
  let passed = complete
  if (!passed) {
    for (let i = 0; i <= index; i++) {
      const s = segment.steps[i]!
      if (s.type === 'mp3:granule' && s.frameIndex === frameIndex && s.granule === granule) {
        passed = true
        break
      }
    }
  }

  // The gains: the side-info step of this granule-channel, plus the
  // frame header for MS stereo (a 2-bit global-gain adjustment — the
  // header step precedes the side-info step, so it is collected
  // independently and applied after the scan).
  let gains: (import('./decode-mp3-core').ScfGains) | null = null
  let msStereo = false
  const groups: GranuleScf['groups'] = []
  for (let i = 0; i < segment.steps.length; i++) {
    const s = segment.steps[i]!
    if (s.type === 'mp3:side-info' && s.frameIndex === frameIndex && s.granule === granule && s.channel === channel) {
      gains = {
        globalGain: s.globalGain,
        scalefacScale: s.scalefacScale,
        preflag: s.preflag,
        subblockGain: s.subblockGain,
        nLongSfb: s.nLongSfb,
        nShortSfb: s.nShortSfb,
        msStereo: false,
      }
    } else if (s.type === 'mp3:scf' && s.frameIndex === frameIndex && s.granule === granule && s.channel === channel) {
      groups.push({
        group: s.group,
        bandStart: s.bandStart,
        values: s.values,
        reused: s.reused,
        bits: s.bits,
        read: i <= index || passed,
      })
    } else if (s.type === 'mp3:frame-header' && s.frameIndex === frameIndex) {
      msStereo = s.msStereo
    }
  }
  if (!gains) return null
  gains.msStereo = msStereo

  // Rebuild iscf from the groups exactly as the decoder filled it.
  const iscf: number[] = new Array(40).fill(0)
  for (const g of groups) {
    for (let k = 0; k < g.values.length; k++) iscf[g.bandStart + k] = g.values[k]!
  }
  const scf = scfFromIscf(gains, iscf)
  const nBands = gains.nLongSfb + gains.nShortSfb
  let max = 0
  for (let b = 0; b < nBands; b++) max = Math.max(max, scf[b]!)
  const db: number[] = []
  for (let b = 0; b < nBands; b++) {
    db.push(max > 0 && scf[b]! > 0 ? 20 * Math.log10(scf[b]! / max) : -Infinity)
  }

  // Band edges: static side-info data — the granule step carries them
  // even when it sits in the timeline's future.
  const bands = findGranuleStep(segment, segment.steps.length - 1, frameIndex, granule)?.bands ?? [0, 576]

  return {
    frameIndex,
    granule,
    channel,
    bands,
    groups,
    scf,
    db,
    gains,
    complete: complete || passed || groups.every((g) => g.read),
  }
}

/** Which granule-channel the timeline position is inside. */
function identifyGranule(
  segment: Mp3SegmentModel,
  index: number,
): { frameIndex: number; granule: number; channel: number; complete: boolean } | null {
  const step = segment.steps[index]
  if (!step) return null
  if (STEPS_WITH_GRANULE.has(step.type) && 'granule' in step && 'channel' in step) {
    return {
      frameIndex: step.frameIndex,
      granule: step.granule,
      channel: step.channel,
      complete: step.type === 'mp3:granule',
    }
  }
  if (step.type === 'mp3:stereo' || step.type === 'mp3:synthesis') {
    // Both granules are done by the time stereo/synthesis runs; show the
    // frame's last decoded granule, complete.
    let found: Extract<import('../steps').DecodeStep, { type: 'mp3:granule' }> | undefined
    for (let i = index; i >= 0; i--) {
      const s = segment.steps[i]!
      if (s.type === 'mp3:granule' && s.frameIndex === step.frameIndex) {
        found = s
        break
      }
    }
    if (!found) return null
    return { frameIndex: step.frameIndex, granule: found.granule, channel: found.channel, complete: true }
  }
  return null
}

function findGranuleStep(
  segment: Mp3SegmentModel,
  limit: number,
  frameIndex: number,
  granule: number,
): Extract<import('../steps').DecodeStep, { type: 'mp3:granule' }> | undefined {
  for (let i = 0; i < Math.min(limit + 1, segment.steps.length); i++) {
    const s = segment.steps[i]
    if (s.type === 'mp3:granule' && s.frameIndex === frameIndex && s.granule === granule) return s
  }
  return undefined
}
