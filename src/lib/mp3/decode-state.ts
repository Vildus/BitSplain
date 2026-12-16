/**
 * The live decode state of the granule the timeline is inside: which
 * spectrum lines the Huffman stages have written so far, which band is
 * current, and where the granule's scalefactor bands lie. Both the
 * Blocks & Codes stage view and the Spectrum tab render from this, so
 * the two always agree.
 */
import type { Mp3SegmentModel } from './mp3-model'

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

  let frameIndex: number
  let granule: number
  let channel: number
  let complete = false
  if (STEPS_WITH_GRANULE.has(step.type) && 'granule' in step && 'channel' in step) {
    frameIndex = step.frameIndex
    granule = step.granule
    channel = step.channel
    complete = step.type === 'mp3:granule'
  } else if (step.type === 'mp3:stereo' || step.type === 'mp3:synthesis') {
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
    frameIndex = step.frameIndex
    granule = found.granule
    channel = found.channel
    complete = true
  } else {
    return null
  }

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
