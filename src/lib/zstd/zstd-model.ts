/**
 * ZstdFileModel: the structural model aggregated from the step log —
 * frames → blocks, mirroring the gzip member → block tree.
 */
import { replayOutput } from '../model'
import { LITERALS_COMPRESSED, LITERALS_TREELESS } from './constants'
import type { FseTableInfo } from './fse'
import type { ZstdHuffmanTableInfo } from './huffman-zstd'
import type { DecodeStep, ZstdFseWhich } from '../steps'
import { decodeZstdSteps } from './decode-zstd'

export interface ZstdBlockStats {
  sequences: number
  literalBytes: number
  matchBytes: number
  outputBytes: number
}

export interface ZstdBlockTables {
  literalsType?: number
  huffman?: ZstdHuffmanTableInfo
  /** The FSE table used to compress the Huffman weights (FSE mode only). */
  huffmanWeightsFse?: FseTableInfo
  fse?: Partial<Record<ZstdFseWhich, { mode: number; table?: FseTableInfo; rleSymbol?: number }>>
}

export interface ZstdBlockModel {
  frameIndex: number
  /** Alias of frameIndex — the view layer keys blocks by their stream. */
  memberIndex: number
  index: number
  type: 'raw' | 'rle' | 'compressed'
  last: boolean
  bitStart: number
  bitEnd: number
  outputStart: number
  outputEnd: number
  stepStart: number
  stepEnd: number
  stats: ZstdBlockStats
  tables: ZstdBlockTables
}

export interface ZstdFrameModel {
  index: number
  byteStart: number
  byteEnd: number
  windowSize?: number
  contentSize?: number
  checksum?: { expected: number; actual: number; ok: boolean }
  blocks: ZstdBlockModel[]
  outputStart: number
  outputEnd: number
  stepStart: number
  stepEnd: number
  error?: string
}

export interface ZstdFileModel {
  kind: 'zstd'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  frames: ZstdFrameModel[]
  output: Uint8Array
  error?: string
}

/** Decode a whole zstd file: drain the generator, aggregate the model. */
export function decodeZstd(bytes: Uint8Array, fileName: string): ZstdFileModel {
  const steps: DecodeStep[] = []
  for (const step of decodeZstdSteps(bytes)) {
    steps.push(step)
  }
  return buildZstdModel(steps, fileName, bytes.length, replayOutput(bytes, steps))
}

/**
 * Aggregate a ZstdFileModel from an existing step log — the same log the
 * timeline shows, so it works equally for a whole .zstd file and for a
 * zstd-compressed zip entry (whose steps carry absolute file positions).
 */
export function buildZstdModel(
  steps: DecodeStep[],
  fileName: string,
  fileSize: number,
  output: Uint8Array,
): ZstdFileModel {

  const frames: ZstdFrameModel[] = []
  let currentFrame: ZstdFrameModel | null = null
  let currentBlock: ZstdBlockModel | null = null
  let outputLen = 0
  let globalError: string | undefined

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    switch (step.type) {
      case 'zstd:frame-start': {
        currentFrame = {
          index: step.frameIndex,
          byteStart: step.byteOffset,
          byteEnd: step.byteOffset,
          blocks: [],
          outputStart: outputLen,
          outputEnd: outputLen,
          stepStart: i,
          stepEnd: i + 1,
        }
        frames.push(currentFrame)
        break
      }
      case 'zstd:frame-header-field': {
        const frame = currentFrame
        if (!frame) break
        if (step.field === 'window' && typeof step.value === 'number') {
          frame.windowSize = step.value
        }
        if (step.field === 'content-size' && typeof step.value === 'number') {
          frame.contentSize = step.value
        }
        frame.stepEnd = i + 1
        break
      }
      case 'zstd:block-header': {
        const frame = currentFrame
        if (!frame) break
        currentBlock = {
          frameIndex: step.frameIndex,
          memberIndex: step.frameIndex,
          index: step.blockIndex,
          type:
            step.blockType === 0 ? 'raw' : step.blockType === 1 ? 'rle' : 'compressed',
          last: step.last,
          bitStart: step.bitStart,
          bitEnd: step.bitEnd,
          outputStart: outputLen,
          outputEnd: outputLen,
          stepStart: i,
          stepEnd: i + 1,
          stats: { sequences: 0, literalBytes: 0, matchBytes: 0, outputBytes: 0 },
          tables: {},
        }
        frame.blocks.push(currentBlock)
        break
      }
      case 'zstd:literals-section': {
        const block = currentBlock
        if (!block) break
        block.tables.literalsType = step.literalsType
        block.stats.literalBytes = step.regeneratedSize
        break
      }
      case 'zstd:huffman-header': {
        // A fresh tree description: the header byte anchors the walk,
        // and the built tables ride here (the aggregate huffman-table
        // step only exists for reused tables).
        const block = currentBlock
        if (!block) break
        block.tables.literalsType = LITERALS_COMPRESSED
        block.tables.huffman = step.table
        block.tables.huffmanWeightsFse = step.weightsTable
        break
      }
      case 'zstd:literal': {
        // Huffman literals decode symbol by symbol — the per-literal
        // steps ARE the decode (no aggregate literals-section step).
        const block = currentBlock
        if (block) block.stats.literalBytes++
        break
      }
      case 'zstd:huffman-table': {
        // Only reused (treeless) tables emit this step.
        if (currentBlock) {
          currentBlock.tables.literalsType = LITERALS_TREELESS
          currentBlock.tables.huffman = step.table
          currentBlock.tables.huffmanWeightsFse = step.weightsTable
        }
        break
      }
      case 'zstd:fse-table': {
        const block = currentBlock
        if (!block) break
        block.tables.fse ??= {}
        block.tables.fse[step.which] = {
          mode: step.mode,
          table: step.table,
          rleSymbol: step.rleSymbol,
        }
        break
      }
      case 'zstd:sequence': {
        const block = currentBlock
        if (!block) break
        block.stats.sequences++
        block.stats.matchBytes += step.matchLength
        block.stats.literalBytes += step.literalsLength
        outputLen = Math.max(outputLen, step.outputStart + step.literalsLength + step.matchLength)
        block.stepEnd = i + 1
        break
      }
      case 'zstd:raw-block':
        outputLen = Math.max(outputLen, step.outputStart + step.length)
        if (currentBlock) {
          currentBlock.stats.outputBytes = step.length
          currentBlock.stepEnd = i + 1
        }
        break
      case 'zstd:rle-block':
        outputLen = Math.max(outputLen, step.outputStart + step.count)
        if (currentBlock) {
          currentBlock.stats.outputBytes = step.count
          currentBlock.stepEnd = i + 1
        }
        break
      case 'zstd:trailing-literals':
        outputLen = Math.max(outputLen, step.outputStart + step.length)
        if (currentBlock) currentBlock.stepEnd = i + 1
        break
      case 'zstd:checksum': {
        const frame = currentFrame
        if (frame) {
          frame.checksum = { expected: step.expected, actual: step.actual, ok: step.ok }
          frame.stepEnd = i + 1
        }
        break
      }
      case 'zstd:frame-end': {
        const frame = currentFrame
        if (frame) {
          frame.byteEnd = step.byteEnd
          frame.outputEnd = step.outputEnd
          frame.stepEnd = i + 1
        }
        outputLen = Math.max(outputLen, step.outputEnd)
        currentBlock = null
        currentFrame = null
        break
      }
      case 'decode:error': {
        if (currentFrame && step.stage === 'zstd decode') {
          currentFrame.error = step.message
          currentFrame.outputEnd = outputLen
          currentFrame.stepEnd = i + 1
          if (currentBlock) {
            currentBlock.stepEnd = i + 1
            currentBlock.outputEnd = outputLen
          }
        } else {
          globalError = step.message
        }
        break
      }
    }
    // Literal / FSE-count / weight / init steps all live inside the
    // current block and extend its step range.
    if (currentBlock) currentBlock.stepEnd = i + 1
    if (currentFrame) currentFrame.stepEnd = i + 1
    if (currentBlock) currentBlock.stepEnd = i + 1
  }

  // Finalize per-block output ranges from the following structures.
  for (const frame of frames) {
    for (let b = 0; b < frame.blocks.length; b++) {
      const block = frame.blocks[b]!
      block.outputEnd = b + 1 < frame.blocks.length ? frame.blocks[b + 1]!.outputStart : block.outputEnd
      if (block.outputEnd < block.outputStart) {
        block.outputEnd = frame.outputEnd !== undefined ? frame.outputEnd : block.outputStart
      }
      if (block.stats.outputBytes === 0) {
        block.stats.outputBytes = block.outputEnd - block.outputStart
      }
    }
  }

  return {
    kind: 'zstd',
    fileName,
    fileSize,
    steps,
    frames,
    output,
    error: globalError,
  }
}
