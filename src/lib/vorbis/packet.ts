/** Vorbis audio packet decode: mode/window, floors, residues, coupling
 *  and the final per-channel spectrum (Vorbis I §4.3.1–4.3.5). */
import type { DecodeStep } from '../steps'
import type { VorbisIdentification } from './setup'
import type { VorbisSetup } from './setup'
import { VorbisBitReader } from './bit-reader'
import { decodeFloor1, type VorbisFloorResult } from './floor'
import { decodeResidue } from './residue'
import { imdct, vorbisWindow } from './synthesis'
import type { VorbisPacketSource } from './source'

export interface VorbisChannelDecode {
  floor: VorbisFloorResult
  /** Fine spectral residue AFTER inverse coupling. */
  residue: Float64Array
  /** Final spectrum the IMDCT reads (residue × floor curve). */
  spectrum: Float64Array
  /** Windowed IMDCT output, retained for overlap-add with the next packet. */
  windowed: Float64Array
}

export interface VorbisDecodedPacket {
  packetIndex: number
  mode: number
  blockSize: number
  longBlock: boolean
  previousWindowFlag?: boolean
  nextWindowFlag?: boolean
  mapping: number
  window: Float64Array
  channels: VorbisChannelDecode[]
  steps: DecodeStep[]
  /** Reserved packet types are ignored without touching PCM state. */
  ignored?: boolean
  error?: string
}

export function decodeVorbisPacket(
  setup: VorbisSetup,
  identification: VorbisIdentification,
  source: VorbisPacketSource,
  withSteps = true,
): VorbisDecodedPacket {
  const reader = new VorbisBitReader(source.data, source.bitAt, source.bitEndAt)
  const steps: DecodeStep[] = []
  const packetType = reader.readBit()
  if (reader.overran) throw new Error(`packet ${source.index}: truncated packet type`)
  if (packetType !== 0) {
    // Vorbis I §1.3.2: reserved packet types are ignored.
    return {
      packetIndex: source.index,
      mode: -1,
      blockSize: 0,
      longBlock: false,
      mapping: -1,
      window: new Float64Array(0),
      channels: [],
      steps,
      ignored: true,
    }
  }
  const mode = reader.readBits(setup.modeBits)
  const modeConfig = setup.modes[mode]
  if (!modeConfig) throw new Error(`packet ${source.index}: mode ${mode} exceeds ${setup.modes.length} modes`)
  const longBlock = modeConfig.blockFlag
  const blockSize = longBlock ? identification.blocksize1 : identification.blocksize0
  let previousWindowFlag: boolean | undefined
  let nextWindowFlag: boolean | undefined
  if (longBlock) {
    previousWindowFlag = reader.readBit() === 1
    nextWindowFlag = reader.readBit() === 1
  }
  if (reader.overran) throw new Error(`packet ${source.index}: truncated mode/window header`)
  const mapping = setup.mappings[modeConfig.mapping]
  if (!mapping) throw new Error(`packet ${source.index}: mapping ${modeConfig.mapping} does not exist`)
  if (withSteps) {
    steps.push({
      type: 'vorbis:packet',
      category: 'vorbis',
      bitStart: source.bitAt(0),
      bitEnd: source.bitEndAt(reader.pos),
      modeBits: setup.modeBits,
      modeBitStart: source.bitAt(1),
      modeBitEnd: source.bitEndAt(1 + setup.modeBits),
      windowBitStart: longBlock ? source.bitAt(1 + setup.modeBits) : undefined,
      windowBitEnd: longBlock ? source.bitEndAt(reader.pos) : undefined,
      packetIndex: source.index,
      mode,
      blockSize,
      longBlock,
      previousWindowFlag,
      nextWindowFlag,
      mapping: modeConfig.mapping,
      description: `Packet ${source.index}: mode ${mode} (${longBlock ? 'long' : 'short'} block, ${blockSize} samples)${longBlock ? `, window flags ${previousWindowFlag ? 'long' : 'short'}/${nextWindowFlag ? 'long' : 'short'}` : ''}, mapping ${modeConfig.mapping}`,
    })
  }

  // Floor decode happens in channel order, using each channel's submap.
  const floors: VorbisFloorResult[] = []
  let floorEop = false
  for (let channel = 0; channel < identification.channels; channel++) {
    const submap = mapping.mux[channel] ?? 0
    const submapConfig = mapping.submapConfigs[submap]
    if (!submapConfig) throw new Error(`mapping ${modeConfig.mapping} has no submap ${submap}`)
    const floorConfig = setup.floors[submapConfig.floorNumber]
    if (!floorConfig) throw new Error(`submap ${submap} floor ${submapConfig.floorNumber} does not exist`)
    if (floorConfig.type !== 1) {
      throw new Error(`Vorbis floor type ${floorConfig.type} is not implemented yet`)
    }
    const floor = decodeFloor1(
      reader,
      setup,
      submapConfig.floorNumber,
      channel,
      source.index,
      blockSize,
      withSteps,
    )
    if (withSteps) appendSteps(steps, floor.steps)
    floors.push(floor)
    if (reader.overran) {
      floorEop = true
      break
    }
  }
  if (floorEop) {
    // §4.3.2: an EOP during floor decode zeroes every channel output
    // and skips residue/coupling to the overlap-add stage.
    for (let channel = floors.length; channel < identification.channels; channel++) {
      const submap = mapping.mux[channel] ?? 0
      const floorNumber = mapping.submapConfigs[submap]?.floorNumber ?? 0
      floors.push({
        nonzero: false,
        floorNumber,
        multiplier: 0,
        yValues: [],
        curve: new Float64Array(blockSize / 2),
        steps: [],
      })
    }
    for (let channel = 0; channel < floors.length; channel++) {
      floors[channel] = {
        nonzero: false,
        floorNumber: floors[channel]!.floorNumber,
        multiplier: 0,
        yValues: [],
        curve: new Float64Array(blockSize / 2),
        steps: floors[channel]!.steps,
      }
    }
  }

  // Coupling can make an otherwise empty channel's residue meaningful.
  const nonzero = floors.map((f) => f.nonzero)
  if (!floorEop) {
    for (const pair of mapping.coupling) {
      if (nonzero[pair.magnitude] || nonzero[pair.angle]) {
        nonzero[pair.magnitude] = true
        nonzero[pair.angle] = true
      }
    }
  }

  // Residue decode happens in submap order, over each submap's channels.
  const residues: Float64Array[] = Array.from(
    { length: identification.channels },
    () => new Float64Array(blockSize / 2),
  )
  if (!floorEop) {
    for (let submap = 0; submap < mapping.submaps; submap++) {
      const channels: number[] = []
      for (let channel = 0; channel < identification.channels; channel++) {
        if ((mapping.mux[channel] ?? 0) === submap) channels.push(channel)
      }
      const submapConfig = mapping.submapConfigs[submap]!
      const result = decodeResidue(
        reader,
        setup,
        submapConfig.residueNumber,
        channels,
        nonzero,
        blockSize,
        source.index,
        submap,
        withSteps,
      )
      if (withSteps) appendSteps(steps, result.steps)
      for (let i = 0; i < channels.length; i++) residues[channels[i]!] = result.vectors[i]!
    }
  }
  // EOP during residue decode is nominal: the vectors decoded so far
  // are the residue (Vorbis I §8.6.2).
  // Inverse channel coupling, in reverse coupling order.
  for (let i = floorEop ? -1 : mapping.coupling.length - 1; i >= 0; i--) {
    const pair = mapping.coupling[i]!
    const magnitude = residues[pair.magnitude]!
    const angle = residues[pair.angle]!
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
    if (withSteps) {
      steps.push({
        type: 'vorbis:coupling',
        category: 'vorbis',
        bitStart: reader.fileBitEnd(reader.pos),
        bitEnd: reader.fileBitEnd(reader.pos),
        packetIndex: source.index,
        pairIndex: i,
        magnitudeChannel: pair.magnitude,
        angleChannel: pair.angle,
        binStart: 0,
        binEnd: blockSize / 2,
        description: `Inverse coupling pair ${i}: magnitude ch ${pair.magnitude} ↔ angle ch ${pair.angle} (${blockSize / 2} bins, no bits read)`,
      })
    }
  }

  const window = vorbisWindow(
    blockSize,
    identification.blocksize0,
    longBlock,
    previousWindowFlag,
    nextWindowFlag,
  )
  const channels: VorbisChannelDecode[] = []
  for (let channel = 0; channel < identification.channels; channel++) {
    const floor = floors[channel]!
    const residue = residues[channel]!
    const spectrum = new Float64Array(blockSize / 2)
    for (let i = 0; i < spectrum.length; i++) spectrum[i] = residue[i]! * floor.curve[i]!
    const time = imdct(spectrum)
    const windowed = new Float64Array(blockSize)
    for (let i = 0; i < blockSize; i++) windowed[i] = time[i]! * window[i]!
    channels.push({ floor, residue, spectrum, windowed })
  }
  return {
    packetIndex: source.index,
    mode,
    blockSize,
    longBlock,
    previousWindowFlag,
    nextWindowFlag,
    mapping: modeConfig.mapping,
    window,
    channels,
    steps,
  }
}

/** Append a step array without spreading it into the call arguments —
 *  a many-channel packet can produce more steps than the engine's
 *  argument limit. */
function appendSteps(target: DecodeStep[], source: DecodeStep[]): void {
  for (const step of source) target.push(step)
}
