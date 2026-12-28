/** Vorbis residue decode (types 0, 1 and 2) — Vorbis I §8. */
import type { DecodeStep } from '../steps'
import type { VorbisResidueConfig, VorbisSetup } from './setup'
import { VorbisBitReader } from './bit-reader'
import { codebookValues, readCodebookEntry } from './codebook'

export interface VorbisResidueResult {
  /** One vector per channel in the submap's channel order. */
  vectors: Float64Array[]
  steps: DecodeStep[]
}

function decodeVector(
  reader: VorbisBitReader,
  setup: VorbisSetup,
  bookNumber: number,
  packetIndex: number,
  submap: number,
  partition: number,
  pass: number,
  channel: number,
  offset: number,
  steps: DecodeStep[],
  collectSteps: boolean,
): number[] | null {
  const book = setup.codebooks[bookNumber]
  if (!book) throw new Error(`residue codebook ${bookNumber} does not exist`)
  const start = reader.pos
  const read = readCodebookEntry(reader, book)
  if (!read) {
    if (reader.overran) return null // nominal end-of-packet
    throw new Error(`residue partition ${partition} pass ${pass}: invalid codeword in book ${bookNumber}`)
  }
  if (book.lookupType === 0) {
    throw new Error(`residue book ${bookNumber} has no VQ value mapping (lookup type 0)`)
  }
  const values = codebookValues(book, read.entry)
  if (collectSteps) {
    steps.push({
      type: 'vorbis:residue',
      category: 'vorbis',
      bitStart: reader.fileBit(start),
      bitEnd: reader.fileBitEnd(reader.pos),
      packetIndex,
      submap,
      stage: 'vector',
      partition,
      pass,
      book: bookNumber,
      entry: read.entry,
      code: read.code,
      codeLen: read.codeLen,
      channel,
      offset,
      valueCount: values.length,
    })
  }
  return values
}

function decodeResidue1(
  reader: VorbisBitReader,
  setup: VorbisSetup,
  config: VorbisResidueConfig,
  active: boolean[],
  channelIndices: number[],
  blockSize: number,
  packetIndex: number,
  submap: number,
  steps: DecodeStep[],
  type2Channels: number | null,
  collectSteps: boolean,
): Float64Array[] {
  const channelCount = type2Channels ?? channelIndices.length
  const n = blockSize / 2
  const actualSize = type2Channels !== null ? n * channelCount : n
  const begin = Math.min(config.begin, actualSize)
  const end = Math.min(config.end, actualSize)
  const nToRead = Math.max(0, end - begin)
  const partitionsToRead = Math.floor(nToRead / config.partitionSize)
  const vectors: Float64Array[] = []
  if (type2Channels !== null) {
    vectors.push(new Float64Array(actualSize))
  } else {
    for (let c = 0; c < channelIndices.length; c++) vectors.push(new Float64Array(n))
  }
  if (nToRead === 0 || partitionsToRead === 0) return vectors

  const classbook = setup.codebooks[config.classbook]
  if (!classbook) throw new Error(`residue classbook ${config.classbook} does not exist`)
  if (classbook.dimensions < 1) throw new Error(`residue classbook ${config.classbook} has zero dimensions`)
  const classwordsPerCodeword = classbook.dimensions
  const classifications: number[][] = []
  for (let c = 0; c < channelCount; c++) classifications.push(new Array(partitionsToRead).fill(0))
  const activeChannels = type2Channels !== null ? [0] : active.map((a, i) => (a ? i : -1)).filter((i) => i >= 0)
  if (activeChannels.length === 0) return vectors
  const channelLabel = (local: number): number =>
    type2Channels !== null ? -1 : channelIndices[local] ?? local

  for (let pass = 0; pass < 8; pass++) {
    let partitionCount = 0
    while (partitionCount < partitionsToRead) {
      if (pass === 0) {
        for (const c of activeChannels) {
          const start = reader.pos
          const read = readCodebookEntry(reader, classbook)
          if (!read) {
            if (reader.overran) return vectors
            throw new Error(`residue classbook ${config.classbook}: invalid class codeword`)
          }
          let temp = read.entry
          for (let i = classwordsPerCodeword - 1; i >= 0; i--) {
            const at = i + partitionCount
            if (at < partitionsToRead) {
              classifications[c]![at] = temp % config.classifications
            }
            temp = Math.floor(temp / config.classifications)
          }
          if (collectSteps) {
            steps.push({
              type: 'vorbis:residue',
              category: 'vorbis',
              bitStart: reader.fileBit(start),
              bitEnd: reader.fileBitEnd(reader.pos),
              packetIndex,
              submap,
              stage: 'class',
              partition: partitionCount,
              classification: classifications[c]![partitionCount],
              channel: channelLabel(c),
              book: config.classbook,
              entry: read.entry,
              code: read.code,
              codeLen: read.codeLen,
              valueCount: classwordsPerCodeword,
            })
          }
        }
      }
      for (
        let k = 0;
        k < classwordsPerCodeword && partitionCount < partitionsToRead;
        k++, partitionCount++
      ) {
        for (const c of activeChannels) {
          const vqclass = classifications[c]![partitionCount]!
          if ((config.cascade[vqclass]! & (1 << pass)) === 0) continue
          const bookNumber = config.books[vqclass]![pass]!
          if (bookNumber < 0) continue
          const offset = begin + partitionCount * config.partitionSize
          const book = setup.codebooks[bookNumber]!
          if (book.dimensions < 1) {
            throw new Error(`residue book ${bookNumber} has zero dimensions`)
          }
          if (type2Channels !== null || config.type === 1) {
            // Format 1/2: a partition is `partitionSize / dimensions`
            // consecutive VQ vectors (the last may be partial when the
            // partition size is not a multiple of the dimension).
            const count = Math.ceil(config.partitionSize / book.dimensions)
            for (let v = 0; v < count; v++) {
              const values = decodeVector(
                reader,
                setup,
                bookNumber,
                packetIndex,
                submap,
                partitionCount,
                pass,
                type2Channels !== null ? -1 : channelLabel(c),
                offset + v * book.dimensions,
                steps,
                collectSteps,
              )
              if (!values) return vectors
              const target = type2Channels !== null ? vectors[0]! : vectors[c]!
              const limit = type2Channels !== null ? actualSize : n
              // libvorbis's decodev_add stops at the partition boundary
              // even when the last VQ vector is only partially used.
              const partitionEnd = Math.min(offset + config.partitionSize, limit)
              for (let j = 0; j < values.length && offset + v * book.dimensions + j < partitionEnd; j++) {
                const at = offset + v * book.dimensions + j
                target[at] = target[at]! + values[j]!
              }
            }
          } else {
            // Format 0: `step` VQ vectors, each spread by dimension
            // stride across the partition (libvorbis decodevs_add).
            const step = Math.floor(config.partitionSize / book.dimensions)
            for (let i = 0; i < step; i++) {
              const values = decodeVector(
                reader,
                setup,
                bookNumber,
                packetIndex,
                submap,
                partitionCount,
                pass,
                channelLabel(c),
                offset + i,
                steps,
                collectSteps,
              )
              if (!values) return vectors
              for (let j = 0; j < book.dimensions; j++) {
                const at = offset + i + j * step
                if (at < n) vectors[c]![at] = vectors[c]![at]! + values[j]!
              }
            }
          }
        }
      }
    }
  }
  return vectors
}

export function decodeResidue(
  reader: VorbisBitReader,
  setup: VorbisSetup,
  residueNumber: number,
  channelIndices: number[],
  nonzero: boolean[],
  blockSize: number,
  packetIndex: number,
  submap: number,
  collectSteps = true,
): VorbisResidueResult {
  const config = setup.residues[residueNumber]
  if (!config) throw new Error(`residue ${residueNumber} does not exist`)
  if (config.partitionSize < 1) throw new Error(`residue ${residueNumber} has zero partition size`)
  if (config.classifications < 1) throw new Error(`residue ${residueNumber} has no classifications`)
  const steps: DecodeStep[] = []
  const active = channelIndices.map((c) => nonzero[c] === true)
  if (config.type === 2) {
    const any = active.some(Boolean)
    if (!any) {
      return {
        vectors: channelIndices.map(() => new Float64Array(blockSize / 2)),
        steps,
      }
    }
    // Format 2: one interleaved vector, decoded with format-1 rules,
    // then deinterleaved into the submap's channels.
    const combined = decodeResidue1(
      reader,
      setup,
      config,
      active,
      channelIndices,
      blockSize,
      packetIndex,
      submap,
      steps,
      channelIndices.length,
      collectSteps,
    )[0]!
    const n = blockSize / 2
    const vectors = channelIndices.map(() => new Float64Array(n))
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < channelIndices.length; j++) {
        vectors[j]![i] = combined[i * channelIndices.length + j]!
      }
    }
    return { vectors, steps }
  }
  const vectors = decodeResidue1(
    reader,
    setup,
    config,
    active,
    channelIndices,
    blockSize,
    packetIndex,
    submap,
    steps,
    null,
    collectSteps,
  )
  return { vectors, steps }
}
