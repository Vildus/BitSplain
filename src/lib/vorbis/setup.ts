/** Vorbis setup header: codebooks, floors, residues, mappings, modes
 *  (Vorbis I §4.2.4 / §6 / §7). */
import type { DecodeStep } from '../steps'
import { ilog, VorbisBitReader } from './bit-reader'
import { parseCodebook, type VorbisCodebook } from './codebook'
import type { VorbisPacketSource } from './source'

export interface VorbisFloor0Config {
  type: 0
  order: number
  rate: number
  barkMapSize: number
  amplitudeBits: number
  amplitudeOffset: number
  books: number[]
}

export interface VorbisFloor1Class {
  dimensions: number
  subclasses: number
  masterbook: number
  /** Subclass index → codebook number, or -1 for "no book". */
  subbooks: number[]
}

export interface VorbisFloor1Config {
  type: 1
  partitionCount: number
  partitionClass: number[]
  classes: VorbisFloor1Class[]
  multiplier: number
  rangebits: number
  /** The floor's X coordinates: 0, 2^rangebits, then the per-partition values. */
  xList: number[]
}

export type VorbisFloorConfig = VorbisFloor0Config | VorbisFloor1Config

export interface VorbisResidueConfig {
  type: number
  begin: number
  end: number
  partitionSize: number
  classifications: number
  classbook: number
  /** Per classification, the cascade bitmask (3 low + optional high bits). */
  cascade: number[]
  /** Per classification, codebook index for each of the 8 passes (-1 = none). */
  books: number[][]
}

export interface VorbisMappingSubmap {
  timeConfig: number
  floorNumber: number
  residueNumber: number
}

export interface VorbisMappingConfig {
  type: number
  submaps: number
  coupling: { magnitude: number; angle: number }[]
  mux: number[]
  submapConfigs: VorbisMappingSubmap[]
}

export interface VorbisModeConfig {
  index: number
  blockFlag: boolean
  windowType: number
  transformType: number
  mapping: number
}

export interface VorbisSetup {
  codebooks: VorbisCodebook[]
  timeDomains: number[]
  floors: VorbisFloorConfig[]
  residues: VorbisResidueConfig[]
  mappings: VorbisMappingConfig[]
  modes: VorbisModeConfig[]
  modeBits: number
}

export interface VorbisIdentification {
  version: number
  channels: number
  sampleRate: number
  bitrateMaximum: number
  bitrateNominal: number
  bitrateMinimum: number
  blocksize0: number
  blocksize1: number
}

export interface VorbisComments {
  vendor: string
  comments: string[]
}

export function parseIdentification(
  reader: VorbisBitReader,
  bitBase: number,
): { info: VorbisIdentification; steps: DecodeStep[] } {
  const steps: DecodeStep[] = []
  const field = (
    field: Extract<DecodeStep, { type: 'vorbis:identification' }>['field'],
    raw: number[],
    value: number | string,
    meaning: string,
    start: number,
    end: number,
  ) => {
    steps.push({
      type: 'vorbis:identification',
      category: 'vorbisContainer',
      bitStart: reader.fileBit(start),
      bitEnd: reader.fileBitEnd(end),
      field,
      value,
      raw,
      meaning,
      description: `Vorbis identification: ${meaning}`,
    })
  }
  const magic = reader.readBits(8)
  const magicText = String.fromCharCode(
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
  )
  if (magic !== 1 || magicText !== 'vorbis') {
    throw new Error('the first packet is not a Vorbis identification header')
  }
  field('magic', [1, ...new TextEncoder().encode('vorbis')], 'vorbis', 'packet type 1 + "vorbis" magic', bitBase, reader.pos)
  const version = reader.readBits(32)
  field('version', [version & 0xff], version, `Vorbis version ${version} (only 0 is defined)`, reader.pos - 32, reader.pos)
  if (version !== 0) throw new Error(`unsupported Vorbis version ${version}`)
  const channels = reader.readBits(8)
  field('channels', [channels], channels, `${channels} channel${channels === 1 ? '' : 's'}`, reader.pos - 8, reader.pos)
  if (channels === 0) throw new Error('Vorbis identification declares zero channels')
  const sampleRate = reader.readBits(32)
  field('sample-rate', [sampleRate & 0xff, (sampleRate >>> 8) & 0xff, (sampleRate >>> 16) & 0xff, (sampleRate >>> 24) & 0xff], sampleRate, `${sampleRate.toLocaleString()} Hz`, reader.pos - 32, reader.pos)
  if (sampleRate === 0) throw new Error('Vorbis identification declares a zero sample rate')
  const bitrateMaximum = reader.readSigned(32)
  field('bitrate-max', [], bitrateMaximum, `bitrate maximum ${bitrateMaximum.toLocaleString()} bit/s`, reader.pos - 32, reader.pos)
  const bitrateNominal = reader.readSigned(32)
  field('bitrate-nominal', [], bitrateNominal, `bitrate nominal ${bitrateNominal.toLocaleString()} bit/s`, reader.pos - 32, reader.pos)
  const bitrateMinimum = reader.readSigned(32)
  field('bitrate-min', [], bitrateMinimum, `bitrate minimum ${bitrateMinimum.toLocaleString()} bit/s`, reader.pos - 32, reader.pos)
  const blocksizeByte = reader.readBits(8)
  const bs0exp = blocksizeByte & 0x0f
  const bs1exp = blocksizeByte >> 4
  const blocksize0 = 2 ** bs0exp
  const blocksize1 = 2 ** bs1exp
  field('blocksize-0', [blocksizeByte], blocksize0, `short block ${blocksize0} samples`, reader.pos - 8, reader.pos)
  field('blocksize-1', [blocksizeByte], blocksize1, `long block ${blocksize1} samples`, reader.pos - 8, reader.pos)
  if (bs0exp < 6 || bs0exp > 13 || bs1exp < 6 || bs1exp > 13 || bs0exp > bs1exp) {
    throw new Error(`invalid Vorbis block sizes ${blocksize0}/${blocksize1}`)
  }
  const framing = reader.readBit()
  field('framing', [framing], framing, framing ? 'framing bit set' : 'FRAMING BIT CLEAR — invalid stream', reader.pos - 1, reader.pos)
  if (framing !== 1) throw new Error('the Vorbis identification header framing bit is clear')
  if (reader.overran) throw new Error('truncated Vorbis identification header')
  return {
    info: {
      version,
      channels,
      sampleRate,
      bitrateMaximum,
      bitrateNominal,
      bitrateMinimum,
      blocksize0,
      blocksize1,
    },
    steps,
  }
}

export function parseComments(
  reader: VorbisBitReader,
  bitBase: number,
): { comments: VorbisComments; steps: DecodeStep[] } {
  const steps: DecodeStep[] = []
  const packetType = reader.readBits(8)
  const magic = String.fromCharCode(
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
  )
  if (packetType !== 3 || magic !== 'vorbis') throw new Error('the second packet is not a Vorbis comment header')
  const decoder = new TextDecoder()
  const vendorLength = reader.readBits(32)
  if (vendorLength * 8 > reader.remaining) throw new Error('Vorbis vendor string is truncated')
  const vendorStart = reader.pos
  const vendor = decoder.decode(reader.bytes.subarray(vendorStart >>> 3, (vendorStart + vendorLength * 8) >>> 3))
  reader.skip(vendorLength * 8)
  steps.push({
    type: 'vorbis:comment',
    category: 'vorbisContainer',
    bitStart: reader.fileBit(bitBase),
    bitEnd: reader.fileBitEnd(reader.pos),
    field: 'vendor',
    value: vendor,
    description: `Vorbis vendor: "${vendor.length > 80 ? vendor.slice(0, 80) + '…' : vendor}"`,
  })
  const count = reader.readBits(32)
  if (count > Math.floor(reader.remaining / 32)) {
    throw new Error(`Vorbis comment count ${count.toLocaleString()} exceeds the remaining packet`)
  }
  const comments: string[] = []
  for (let i = 0; i < count; i++) {
    const length = reader.readBits(32)
    if (length * 8 > reader.remaining) throw new Error(`Vorbis comment ${i} is truncated`)
    const start = reader.pos
    const text = decoder.decode(reader.bytes.subarray(start >>> 3, (start + length * 8) >>> 3))
    reader.skip(length * 8)
    comments.push(text)
    steps.push({
      type: 'vorbis:comment',
      category: 'vorbisContainer',
      bitStart: reader.fileBit(start),
      bitEnd: reader.fileBitEnd(reader.pos),
      field: 'comment',
      commentIndex: i,
      value: text,
      description: `Vorbis comment ${i}: "${text.length > 60 ? text.slice(0, 60) + '…' : text}"`,
    })
  }
  const framing = reader.readBit()
  if (framing !== 1) throw new Error('the Vorbis comment header framing bit is clear')
  if (reader.overran) throw new Error('truncated Vorbis comment header')
  return { comments: { vendor, comments }, steps }
}

function parseFloor0(reader: VorbisBitReader): VorbisFloor0Config {
  const order = reader.readBits(8)
  const rate = reader.readBits(16)
  const barkMapSize = reader.readBits(16)
  const amplitudeBits = reader.readBits(6)
  const amplitudeOffset = reader.readBits(8)
  const bookCount = reader.readBits(4) + 1
  const books: number[] = []
  for (let i = 0; i < bookCount; i++) books.push(reader.readBits(8))
  return { type: 0, order, rate, barkMapSize, amplitudeBits, amplitudeOffset, books }
}

function parseFloor1(reader: VorbisBitReader): VorbisFloor1Config {
  const partitionCount = reader.readBits(5)
  const partitionClass: number[] = []
  let classCount = 0
  for (let i = 0; i < partitionCount; i++) {
    const c = reader.readBits(4)
    partitionClass.push(c)
    classCount = Math.max(classCount, c + 1)
  }
  const classes: VorbisFloor1Class[] = []
  for (let i = 0; i < classCount; i++) {
    const dimensions = reader.readBits(3) + 1
    const subclasses = reader.readBits(2)
    let masterbook = 0
    if (subclasses > 0) masterbook = reader.readBits(8)
    const subbooks: number[] = []
    for (let j = 0; j < 2 ** subclasses; j++) {
      const raw = reader.readBits(8)
      subbooks.push(raw === 0 ? -1 : raw - 1)
    }
    classes.push({ dimensions, subclasses, masterbook, subbooks })
  }
  const multiplier = reader.readBits(2) + 1
  const rangebits = reader.readBits(4)
  const xList: number[] = [0, 2 ** rangebits]
  for (let p = 0; p < partitionCount; p++) {
    const dimensions = classes[partitionClass[p]!]!.dimensions
    for (let j = 0; j < dimensions; j++) xList.push(reader.readBits(rangebits))
  }
  if (xList.length > 65) {
    throw new Error(`floor1 X list has ${xList.length} entries (the spec maximum is 65)`)
  }
  const unique = new Set(xList)
  if (unique.size !== xList.length) throw new Error('floor1 X list contains duplicate values')
  return { type: 1, partitionCount, partitionClass, classes, multiplier, rangebits, xList }
}

function parseResidue(reader: VorbisBitReader): Omit<VorbisResidueConfig, 'type'> {
  const begin = reader.readBits(24)
  const end = reader.readBits(24)
  const partitionSize = reader.readBits(24) + 1
  const classifications = reader.readBits(6) + 1
  const classbook = reader.readBits(8)
  const cascade: number[] = []
  for (let i = 0; i < classifications; i++) {
    const low = reader.readBits(3)
    const flag = reader.readBit()
    const high = flag ? reader.readBits(5) : 0
    cascade.push((high << 3) | low)
  }
  const books: number[][] = []
  for (let i = 0; i < classifications; i++) {
    const row: number[] = []
    for (let j = 0; j < 8; j++) {
      row.push((cascade[i]! & (1 << j)) !== 0 ? reader.readBits(8) : -1)
    }
    books.push(row)
  }
  return { begin, end, partitionSize, classifications, classbook, cascade, books }
}

function parseMapping(reader: VorbisBitReader, channels: number): Omit<VorbisMappingConfig, 'type'> {
  const submapsFlag = reader.readBit()
  const submaps = submapsFlag ? reader.readBits(4) + 1 : 1
  const couplingFlag = reader.readBit()
  const couplingSteps = couplingFlag ? reader.readBits(8) + 1 : 0
  const channelBits = ilog(channels - 1)
  const coupling: { magnitude: number; angle: number }[] = []
  for (let i = 0; i < couplingSteps; i++) {
    const magnitude = reader.readBits(channelBits)
    const angle = reader.readBits(channelBits)
    if (magnitude >= channels || angle >= channels || magnitude === angle) {
      throw new Error(`mapping coupling step ${i} names invalid channels ${magnitude}/${angle}`)
    }
    coupling.push({ magnitude, angle })
  }
  const reserved = reader.readBits(2)
  if (reserved !== 0) throw new Error('mapping reserved field is nonzero')
  const mux: number[] = []
  if (submaps > 1) {
    for (let c = 0; c < channels; c++) {
      const m = reader.readBits(4)
      if (m >= submaps) throw new Error(`channel ${c} mux ${m} exceeds ${submaps} submaps`)
      mux.push(m)
    }
  } else {
    for (let c = 0; c < channels; c++) mux.push(0)
  }
  const submapConfigs: VorbisMappingSubmap[] = []
  for (let s = 0; s < submaps; s++) {
    const timeConfig = reader.readBits(8)
    const floorNumber = reader.readBits(8)
    const residueNumber = reader.readBits(8)
    submapConfigs.push({ timeConfig, floorNumber, residueNumber })
  }
  return { submaps, coupling, mux, submapConfigs }
}

export function parseSetup(
  source: VorbisPacketSource,
  channels: number,
): { setup: VorbisSetup; steps: DecodeStep[] } {
  const reader = new VorbisBitReader(source.data, source.bitAt)
  const packetType = reader.readBits(8)
  const magic = String.fromCharCode(
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
    reader.readBits(8),
  )
  if (packetType !== 5 || magic !== 'vorbis') throw new Error('the third packet is not a Vorbis setup header')
  const steps: DecodeStep[] = []

  const codebookCount = reader.readBits(8) + 1
  const codebooks: VorbisCodebook[] = []
  for (let i = 0; i < codebookCount; i++) {
    const { codebook, bitStart, bitEnd } = parseCodebook(reader, i)
    codebooks.push(codebook)
    steps.push({
      type: 'vorbis:codebook',
      category: 'vorbisContainer',
      bitStart: reader.fileBit(bitStart),
      bitEnd: reader.fileBit(bitEnd),
      codebookIndex: i,
      dimensions: codebook.dimensions,
      entries: codebook.entries,
      ordered: codebook.ordered,
      sparse: codebook.sparse,
      usedEntries: codebook.usedEntries,
      lookupType: codebook.lookupType,
      minLength: codebook.minLength,
      maxLength: codebook.maxLength,
      description: `Vorbis codebook ${i}: ${codebook.entries} entries × ${codebook.dimensions} dimensions, ${codebook.ordered ? 'ordered' : codebook.sparse ? 'sparse' : 'flat'} lengths ${codebook.minLength}–${codebook.maxLength}, lookup type ${codebook.lookupType}`,
    })
    if (reader.overran) throw new Error(`truncated Vorbis codebook ${i}`)
  }

  const timeCount = reader.readBits(6) + 1
  const timeDomains: number[] = []
  for (let i = 0; i < timeCount; i++) {
    const start = reader.pos
    const transform = reader.readBits(16)
    timeDomains.push(transform)
    steps.push({
      type: 'vorbis:time-domain-transform',
      category: 'vorbisContainer',
      bitStart: reader.fileBit(start),
      bitEnd: reader.fileBitEnd(reader.pos),
      transformIndex: i,
      transformType: transform,
      description: `Vorbis time-domain transform ${i}: ${transform} (must be zero)`,
    })
    if (transform !== 0) {
      throw new Error(`time-domain transform ${i} has type ${transform} (Vorbis I requires zero)`)
    }
  }

  // Floors: each type word is immediately followed by that floor's
  // configuration (the spec's per-floor loop), NOT a type array first.
  const floorCount = reader.readBits(6) + 1
  const floors: VorbisFloorConfig[] = []
  for (let i = 0; i < floorCount; i++) {
    const start = reader.pos
    const type = reader.readBits(16)
    let config: VorbisFloorConfig
    if (type === 0) config = parseFloor0(reader)
    else if (type === 1) config = parseFloor1(reader)
    else throw new Error(`floor ${i} has unsupported type ${type}`)
    if (reader.overran) throw new Error(`truncated Vorbis floor ${i} configuration`)
    floors.push(config)
    steps.push({
      type: 'vorbis:floor-config',
      category: 'vorbisContainer',
      bitStart: reader.fileBit(start),
      bitEnd: reader.fileBitEnd(reader.pos),
      floorIndex: i,
      floorType: type,
      details:
        config.type === 1
          ? `${config.partitionCount} partitions, ${config.classes.length} classes, multiplier ${config.multiplier}, ${config.xList.length} X values`
          : `order ${config.order}, rate ${config.rate}, bark map ${config.barkMapSize}`,
      description: `Vorbis floor ${i}: type ${type} (${config.type === 1 ? `${config.partitionCount} partitions` : `order ${config.order}`})`,
    })
  }

  // Residues follow the same type-then-config loop.
  const residueCount = reader.readBits(6) + 1
  const residues: VorbisResidueConfig[] = []
  for (let i = 0; i < residueCount; i++) {
    const start = reader.pos
    const type = reader.readBits(16)
    if (type > 2) throw new Error(`residue ${i} has unsupported type ${type}`)
    const config = parseResidue(reader)
    if (reader.overran) throw new Error(`truncated Vorbis residue ${i} configuration`)
    residues.push({ type, ...config })
    steps.push({
      type: 'vorbis:residue-config',
      category: 'vorbisContainer',
      bitStart: reader.fileBit(start),
      bitEnd: reader.fileBitEnd(reader.pos),
      residueIndex: i,
      residueType: type,
      begin: config.begin,
      end: config.end,
      partitionSize: config.partitionSize,
      classifications: config.classifications,
      classbook: config.classbook,
      description: `Vorbis residue ${i}: type ${type}, range ${config.begin}–${config.end}, partition ${config.partitionSize}, ${config.classifications} classes`,
    })
  }

  // Mappings too: type word, then the type-0 configuration.
  const mappingCount = reader.readBits(6) + 1
  const mappings: VorbisMappingConfig[] = []
  for (let i = 0; i < mappingCount; i++) {
    const start = reader.pos
    const type = reader.readBits(16)
    if (type !== 0) throw new Error(`mapping ${i} has unsupported type ${type}`)
    const config = parseMapping(reader, channels)
    if (reader.overran) throw new Error(`truncated Vorbis mapping ${i} configuration`)
    for (const submap of config.submapConfigs) {
      if (submap.timeConfig >= timeDomains.length) {
        throw new Error(`mapping ${i} time transform ${submap.timeConfig} exceeds ${timeDomains.length} time-domain transforms`)
      }
      if (submap.floorNumber >= floors.length) {
        throw new Error(`mapping ${i} floor ${submap.floorNumber} exceeds ${floors.length} floors`)
      }
      if (submap.residueNumber >= residues.length) {
        throw new Error(`mapping ${i} residue ${submap.residueNumber} exceeds ${residues.length} residues`)
      }
    }
    mappings.push({ type, ...config })
    steps.push({
      type: 'vorbis:mapping',
      category: 'vorbisContainer',
      bitStart: reader.fileBit(start),
      bitEnd: reader.fileBitEnd(reader.pos),
      mappingIndex: i,
      mappingType: type,
      submaps: config.submaps,
      couplingSteps: config.coupling.length,
      details: config.coupling.length
        ? config.coupling.map((c) => `${c.magnitude}↔${c.angle}`).join(', ')
        : `${config.submaps} submap${config.submaps === 1 ? '' : 's'}`,
      description: `Vorbis mapping ${i}: ${config.submaps} submap${config.submaps === 1 ? '' : 's'}, ${config.coupling.length} coupling step${config.coupling.length === 1 ? '' : 's'}`,
    })
  }

  const modeCount = reader.readBits(6) + 1
  const modes: VorbisModeConfig[] = []
  for (let i = 0; i < modeCount; i++) {
    const start = reader.pos
    const blockFlag = reader.readBit() === 1
    const windowType = reader.readBits(16)
    const transformType = reader.readBits(16)
    const mapping = reader.readBits(8)
    if (windowType !== 0) throw new Error(`mode ${i} has unsupported window type ${windowType}`)
    if (transformType !== 0) throw new Error(`mode ${i} has unsupported transform type ${transformType}`)
    if (mapping >= mappings.length) throw new Error(`mode ${i} mapping ${mapping} exceeds ${mappings.length} mappings`)
    modes.push({ index: i, blockFlag, windowType, transformType, mapping })
    steps.push({
      type: 'vorbis:mode-config',
      category: 'vorbisContainer',
      bitStart: reader.fileBit(start),
      bitEnd: reader.fileBitEnd(reader.pos),
      modeIndex: i,
      blockFlag,
      windowType,
      transformType,
      mapping,
      description: `Vorbis mode ${i}: ${blockFlag ? 'long' : 'short'} block, mapping ${mapping}`,
    })
  }
  // Cross-references between the setup tables (the per-component
  // parsers only know their own local numbers).
  for (let f = 0; f < floors.length; f++) {
    const floor = floors[f]!
    if (floor.type !== 1) continue
    for (let c = 0; c < floor.classes.length; c++) {
      const cls = floor.classes[c]!
      if (cls.subclasses > 0 && cls.masterbook >= codebooks.length) {
        throw new Error(`floor ${f} class ${c} masterbook ${cls.masterbook} exceeds ${codebooks.length} codebooks`)
      }
      for (const book of cls.subbooks) {
        if (book >= codebooks.length) {
          throw new Error(`floor ${f} class ${c} subbook ${book} exceeds ${codebooks.length} codebooks`)
        }
      }
    }
  }
  for (let r = 0; r < residues.length; r++) {
    const residue = residues[r]!
    const classbook = codebooks[residue.classbook]
    if (!classbook) throw new Error(`residue ${r} classbook ${residue.classbook} exceeds ${codebooks.length} codebooks`)
    if (classbook.dimensions < 1) throw new Error(`residue ${r} classbook has zero dimensions`)
    if (classbook.dimensions > 64) {
      throw new Error(`residue ${r} classbook has ${classbook.dimensions} dimensions (browser limit 64)`)
    }
    let partitionsPerWord = 1
    for (let d = 0; d < classbook.dimensions; d++) {
      partitionsPerWord *= residue.classifications
      if (partitionsPerWord > classbook.entries) break
    }
    if (partitionsPerWord > classbook.entries) {
      throw new Error(`residue ${r}: ${residue.classifications}^${classbook.dimensions} classes exceeds classbook entries`)
    }
    for (let c = 0; c < residue.classifications; c++) {
      for (let pass = 0; pass < 8; pass++) {
        const book = residue.books[c]![pass]!
        if (book < 0) continue
        const codebook = codebooks[book]
        if (!codebook) throw new Error(`residue ${r} class ${c} pass ${pass} book ${book} exceeds ${codebooks.length} codebooks`)
        if (codebook.lookupType === 0) {
          throw new Error(`residue ${r} class ${c} pass ${pass} book ${book} has no VQ value mapping`)
        }
      }
    }
  }
  const framing = reader.readBit()
  if (framing !== 1) throw new Error('the Vorbis setup header framing bit is clear')
  if (reader.overran) throw new Error('truncated Vorbis setup header')
  steps.push({
    type: 'vorbis:setup',
    category: 'vorbisContainer',
    bitStart: source.bitAt(0),
    bitEnd: source.bitEndAt(reader.pos),
    codebooks: codebooks.length,
    timeDomains: timeDomains.length,
    floors: floors.length,
    residues: residues.length,
    mappings: mappings.length,
    modes: modes.length,
    description: `Vorbis setup: ${codebooks.length} codebooks, ${floors.length} floors, ${residues.length} residues, ${mappings.length} mappings, ${modes.length} modes`,
  })

  return {
    setup: {
      codebooks,
      timeDomains,
      floors,
      residues,
      mappings,
      modes,
      modeBits: ilog(modeCount - 1),
    },
    steps,
  }
}
