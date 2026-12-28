/** Step-derived Vorbis spectrum views.
 *
 *  The packet model keeps the FINAL floor/residue/spectrum arrays, but the
 *  Spectrum tab must show only what the decoder has produced at the
 *  timeline cursor. This module replays the packet's own step records up
 *  to that cursor: residue vectors are reconstructed from the codebook
 *  entry the step read (the values are not duplicated into the step log),
 *  coupling is applied only when its step is reached, and the exact final
 *  spectrum is taken from the synthesis step.
 *
 *  An unknown bin is not a decoded zero: `known` distinguishes the two.
 */
import type { DecodeStep } from '../steps'
import { codebookValues, type VorbisCodebook } from './codebook'
import type { VorbisPcmPacket } from './decode-pcm'
import type { VorbisFileModel } from './vorbis-model'

export type VorbisSpectrumMode = 'floor' | 'residue' | 'final'
export type VorbisSpectrumStage =
  | 'idle'
  | 'packet'
  | 'floor'
  | 'residue'
  | 'coupling'
  | 'synthesis'

export interface VorbisFloorPost {
  x: number
  y: number
  master: boolean
}

export interface VorbisSpectrumView {
  mode: VorbisSpectrumMode
  stage: VorbisSpectrumStage
  /** Display values for the selected mode (unknown bins are zero). */
  values: Float64Array
  /** 1 where the selected mode's value has actually been decoded. */
  known: Uint8Array
  /** Bins written/read by the current step (amber in the panel). */
  current: Uint8Array
  decodedBins: number
  totalBins: number
  floorKnown: boolean
  /** Raw floor posts read so far (only used before the floor completes). */
  floorPosts: VorbisFloorPost[]
  /** The floor curve once the channel's floor step has been reached. */
  floorCurve: Float64Array | null
  /** Short description of what the current step contributes. */
  currentLabel: string
}

const vectorCache = new WeakMap<VorbisCodebook, Map<number, number[]>>()
function vectorValues(book: VorbisCodebook, entry: number): number[] {
  let byEntry = vectorCache.get(book)
  if (!byEntry) {
    byEntry = new Map()
    vectorCache.set(book, byEntry)
  }
  const cached = byEntry.get(entry)
  if (cached) return cached
  const values = codebookValues(book, entry)
  byEntry.set(entry, values)
  return values
}

function applyCoupling(
  magnitude: Float64Array,
  angle: Float64Array,
): void {
  // Vorbis I §4.3.5 inverse coupling, exactly as packet.ts applies it.
  for (let j = 0; j < magnitude.length; j++) {
    const mag = magnitude[j]!
    const ang = angle[j]!
    if (mag > 0) {
      if (ang > 0) {
        magnitude[j] = mag
        angle[j] = mag - ang
      } else {
        angle[j] = mag
        magnitude[j] = mag + ang
      }
    } else if (ang > 0) {
      magnitude[j] = mag
      angle[j] = mag + ang
    } else {
      angle[j] = mag
      magnitude[j] = mag - ang
    }
  }
}

/** Replay one packet's decode up to `localStep` (an index into
 *  `packet.steps`) and return the selected channel/mode's honest state. */
export function vorbisSpectrumAt(
  model: VorbisFileModel,
  packet: VorbisPcmPacket,
  channel: number,
  localStep: number,
  mode: VorbisSpectrumMode,
): VorbisSpectrumView {
  const n = Math.max(0, packet.blockSize >> 1)
  const channelCount = Math.max(
    1,
    packet.spectra.length || packet.floors.length || model.identification.channels,
  )
  const ch = Math.max(0, Math.min(channelCount - 1, channel))
  const steps = packet.steps as DecodeStep[]
  const end = Math.min(localStep, steps.length - 1)

  let lastResidueStep = -1
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.type === 'vorbis:residue') lastResidueStep = i
  }

  const mapping = model.setup.mappings[packet.mapping]
  const submapOf = (c: number): number => mapping?.mux[c] ?? 0
  const residueConfigFor = (submap: number) => {
    const sm = mapping?.submapConfigs[submap]
    return sm ? model.setup.residues[sm.residueNumber] : undefined
  }
  const channelsInSubmap = (submap: number): number[] => {
    const list: number[] = []
    for (let c = 0; c < channelCount; c++) {
      if (submapOf(c) === submap) list.push(c)
    }
    return list
  }

  const floorPosts: VorbisFloorPost[] = []
  let floorKnown = false
  const floorCurve = new Float64Array(n)
  const residues = Array.from({ length: channelCount }, () => new Float64Array(n))
  const residueKnown = Array.from({ length: channelCount }, () => new Uint8Array(n))
  const current = new Uint8Array(n)
  let stage: VorbisSpectrumStage = 'idle'
  let currentLabel = 'before this packet'
  let synthesisSpectra: Float64Array[] | null = null

  for (let i = 0; i <= end; i++) {
    const step = steps[i]!
    const isCurrent = i === end
    switch (step.type) {
      case 'vorbis:packet':
        stage = 'packet'
        currentLabel = 'packet header — no spectral values yet'
        break
      case 'vorbis:floor-read':
        stage = 'floor'
        if (step.channel === ch && step.x >= 0) {
          floorPosts.push({ x: step.x, y: step.y, master: step.master === true })
          if (isCurrent) {
            current[step.x] = 1
            currentLabel = step.master
              ? `floor master class at partition ${step.partition}`
              : `floor post X ${step.x} = ${step.y}`
          }
        }
        break
      case 'vorbis:floor':
        stage = 'floor'
        if (step.channel === ch) {
          floorKnown = true
          const curve = packet.floors[ch]?.curve
          if (curve) floorCurve.set(curve)
          if (isCurrent) {
            currentLabel = step.nonzero
              ? `floor curve · ${step.yValues.length} posts`
              : 'floor is silent'
          }
        }
        break
      case 'vorbis:residue': {
        stage = 'residue'
        if (step.stage === 'class') {
          if (isCurrent) {
            currentLabel = `residue class word · partition ${step.partition ?? 0}`
          }
          break
        }
        const config = residueConfigFor(step.submap)
        const bookNumber = step.book
        const entry = step.entry
        if (
          !config ||
          bookNumber === undefined ||
          entry === undefined ||
          step.offset === undefined ||
          step.partition === undefined
        ) {
          break
        }
        const book = model.setup.codebooks[bookNumber]
        if (!book || book.dimensions < 1) break
        const values = vectorValues(book, entry)
        const dims = book.dimensions
        if (config.type === 2) {
          const channelIndices = channelsInSubmap(step.submap)
          const count = channelIndices.length
          if (count === 0) break
          const actualSize = n * count
          const base = Math.min(config.begin, actualSize) + step.partition * config.partitionSize
          const partitionEnd = Math.min(base + config.partitionSize, actualSize)
          for (let j = 0; j < values.length && step.offset + j < partitionEnd; j++) {
            const at = step.offset + j
            const localChannel = at % count
            const bin = Math.floor(at / count)
            const targetChannel = channelIndices[localChannel]
            if (targetChannel === undefined || bin < 0 || bin >= n) continue
            residues[targetChannel]![bin]! += values[j]!
            residueKnown[targetChannel]![bin] = 1
            if (isCurrent && targetChannel === ch) current[bin] = 1
          }
        } else if (config.type === 1) {
          const base = Math.min(config.begin, n) + step.partition * config.partitionSize
          const partitionEnd = Math.min(base + config.partitionSize, n)
          const targetChannel = step.channel
          if (targetChannel === undefined || targetChannel < 0 || targetChannel >= channelCount) break
          for (let j = 0; j < values.length && step.offset + j < partitionEnd; j++) {
            const at = step.offset + j
            if (at < 0 || at >= n) continue
            residues[targetChannel]![at]! += values[j]!
            residueKnown[targetChannel]![at] = 1
            if (isCurrent && targetChannel === ch) current[at] = 1
          }
        } else {
          // Format 0: `step` VQ vectors spread by dimension stride.
          const stride = Math.floor(config.partitionSize / dims)
          const targetChannel = step.channel
          if (stride <= 0 || targetChannel === undefined || targetChannel < 0 || targetChannel >= channelCount) break
          for (let j = 0; j < dims; j++) {
            const at = step.offset + j * stride
            if (at < 0 || at >= n) continue
            residues[targetChannel]![at]! += values[j]!
            residueKnown[targetChannel]![at] = 1
            if (isCurrent && targetChannel === ch) current[at] = 1
          }
        }
        if (isCurrent) {
          currentLabel = `residue vector · partition ${step.partition} · pass ${step.pass ?? 0}`
        }
        break
      }
      case 'vorbis:coupling': {
        stage = 'coupling'
        const magnitude = residues[step.magnitudeChannel]
        const angle = residues[step.angleChannel]
        if (magnitude && angle) applyCoupling(magnitude, angle)
        if (isCurrent) {
          currentLabel = `inverse coupling · pair ${step.pairIndex}`
          if (step.magnitudeChannel === ch || step.angleChannel === ch) current.fill(1)
        }
        break
      }
      case 'vorbis:synthesis':
        stage = 'synthesis'
        synthesisSpectra = step.spectra
        floorKnown = true
        {
          const curve = packet.floors[ch]?.curve
          if (curve) floorCurve.set(curve)
        }
        if (isCurrent) currentLabel = 'synthesis · exact IMDCT input'
        break
      default:
        break
    }
  }

  // Once the packet's last residue step is reached, the residue stage is
  // complete: unwritten bins are known zeroes, not still-unknown values.
  if (end >= lastResidueStep && lastResidueStep >= 0) {
    for (let c = 0; c < channelCount; c++) residueKnown[c]!.fill(1)
  }
  if (synthesisSpectra) {
    for (let c = 0; c < channelCount; c++) residueKnown[c]!.fill(1)
  }

  const values = new Float64Array(n)
  const known = new Uint8Array(n)
  let decodedBins = 0
  if (mode === 'floor') {
    if (floorKnown) {
      values.set(floorCurve)
      known.fill(1)
      decodedBins = n
    } else {
      for (const post of floorPosts) {
        if (post.x < 0 || post.x >= n) continue
        values[post.x] = post.y
        known[post.x] = 1
      }
      for (let i = 0; i < n; i++) decodedBins += known[i]!
    }
  } else if (mode === 'residue') {
    values.set(residues[ch]!)
    known.set(residueKnown[ch]!)
    for (let i = 0; i < n; i++) decodedBins += known[i]!
  } else if (synthesisSpectra) {
    values.set(synthesisSpectra[ch] ?? new Float64Array(n))
    known.fill(1)
    decodedBins = n
  } else if (floorKnown) {
    const residue = residues[ch]!
    const knownResidue = residueKnown[ch]!
    for (let i = 0; i < n; i++) {
      if (!knownResidue[i]) continue
      values[i] = residue[i]! * floorCurve[i]!
      known[i] = 1
      decodedBins++
    }
  }

  return {
    mode,
    stage,
    values,
    known,
    current,
    decodedBins,
    totalBins: n,
    floorKnown,
    floorPosts,
    floorCurve: floorKnown ? floorCurve : null,
    currentLabel,
  }
}
