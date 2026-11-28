/**
 * XzFileModel: the structural model aggregated from the step log —
 * streams → blocks → LZMA2 chunks, mirroring the gzip member → block tree.
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { decodeXzSteps } from './decode-xz'
import type { XzCheckType } from './decode-xz'

export interface XzChunkStats {
  literals: number
  matches: number
  matchBytes: number
  outputBytes: number
}

export interface XzChunkModel {
  /** Global block index — the view layer keys blocks by their stream. */
  memberIndex: number
  index: number
  kind: 'uncompressed' | 'lzma'
  control: number
  resetLevel: number
  uncompressedSize: number
  compressedSize: number
  bitStart: number
  bitEnd: number
  outputStart: number
  outputEnd: number
  stepStart: number
  stepEnd: number
  stats: XzChunkStats
}

export interface XzBlockModel {
  streamIndex: number
  /** Global block index across all streams. */
  index: number
  byteStart: number
  headerSize: number
  unpaddedSize: number
  check?: { type: XzCheckType; expected: number | string; actual: number | string; ok: boolean }
  chunks: XzChunkModel[]
  outputStart: number
  outputEnd: number
  stepStart: number
  stepEnd: number
  error?: string
}

export interface XzStreamModel {
  index: number
  byteStart: number
  byteEnd: number
  checkType: XzCheckType
  blocks: XzBlockModel[]
  outputStart: number
  outputEnd: number
  stepStart: number
  stepEnd: number
  error?: string
}

export interface XzFileModel {
  kind: 'xz'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  streams: XzStreamModel[]
  output: Uint8Array
  error?: string
}

/** Decode a whole .xz file: drain the generator, aggregate the model. */
export function decodeXz(bytes: Uint8Array, fileName: string): XzFileModel {
  const steps: DecodeStep[] = []
  let globalError: string | undefined
  try {
    for (const step of decodeXzSteps(bytes)) {
      steps.push(step)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    globalError = message
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'xz decode',
      message,
      description: `xz decode error: ${message}`,
    })
  }
  return buildXzModel(steps, fileName, bytes.length, replayOutput(bytes, steps), globalError)
}

/**
 * Aggregate an XzFileModel from an existing step log — the same log the
 * timeline shows, so it works equally for a whole .xz file and for an
 * xz-compressed zip entry (whose steps carry absolute file positions).
 */
export function buildXzModel(
  steps: DecodeStep[],
  fileName: string,
  fileSize: number,
  output: Uint8Array,
  globalError?: string,
): XzFileModel {

  const streams: XzStreamModel[] = []
  let currentStream: XzStreamModel | null = null
  let currentBlock: XzBlockModel | null = null
  let currentChunk: XzChunkModel | null = null
  let outputLen = 0

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    switch (step.type) {
      case 'xz:stream-start': {
        currentStream = {
          index: step.streamIndex,
          byteStart: step.byteOffset,
          byteEnd: step.byteOffset,
          checkType: 'crc32',
          blocks: [],
          outputStart: outputLen,
          outputEnd: outputLen,
          stepStart: i,
          stepEnd: i + 1,
        }
        streams.push(currentStream)
        break
      }
      case 'xz:field': {
        const stream = currentStream
        if (stream && step.field === 'stream-flags' && typeof step.value === 'string') {
          stream.checkType = step.value as XzCheckType
        }
        break
      }
      case 'xz:block-start': {
        const stream = currentStream
        if (!stream) break
        currentBlock = {
          streamIndex: step.streamIndex,
          index: step.blockIndex,
          byteStart: step.byteOffset,
          headerSize: step.headerSize,
          unpaddedSize: 0,
          chunks: [],
          outputStart: outputLen,
          outputEnd: outputLen,
          stepStart: i,
          stepEnd: i + 1,
        }
        stream.blocks.push(currentBlock)
        break
      }
      case 'lzma2:chunk-header': {
        const block = currentBlock
        if (!block) break
        currentChunk = {
          memberIndex: block.index,
          index: step.chunkIndex,
          kind: step.kind,
          control: step.control,
          resetLevel: step.resetLevel,
          uncompressedSize: step.uncompressedSize,
          compressedSize: step.compressedSize,
          bitStart: step.bitStart,
          bitEnd: step.bitEnd,
          outputStart: outputLen,
          outputEnd: outputLen,
          stepStart: i,
          stepEnd: i + 1,
          stats: { literals: 0, matches: 0, matchBytes: 0, outputBytes: 0 },
        }
        block.chunks.push(currentChunk)
        break
      }
      case 'lzma:literal': {
        const chunk = currentChunk
        if (!chunk) break
        chunk.stats.literals++
        chunk.stats.outputBytes++
        outputLen = Math.max(outputLen, step.outputStart + 1)
        break
      }
      case 'lzma:match': {
        const chunk = currentChunk
        if (!chunk) break
        chunk.stats.matches++
        chunk.stats.matchBytes += step.length
        chunk.stats.outputBytes += step.length
        outputLen = Math.max(outputLen, step.outputStart + step.length)
        break
      }
      case 'lzma2:uncompressed-chunk': {
        const chunk = currentChunk
        if (!chunk) break
        chunk.stats.outputBytes = step.length
        outputLen = Math.max(outputLen, step.outputStart + step.length)
        break
      }
      case 'xz:check': {
        const block = currentBlock
        if (block) {
          block.check = {
            type: step.checkType,
            expected: step.expected,
            actual: step.actual,
            ok: step.ok,
          }
        }
        break
      }
      case 'xz:block-end': {
        const block = currentBlock
        const stream = currentStream
        if (block) {
          block.unpaddedSize = step.unpaddedSize
          block.outputEnd = step.outputEnd
          block.stepEnd = i + 1
          for (const chunk of block.chunks) {
            if (chunk === currentChunk) chunk.stepEnd = i + 1
          }
        }
        if (stream) stream.stepEnd = i + 1
        currentBlock = null
        currentChunk = null
        outputLen = Math.max(outputLen, step.outputEnd)
        break
      }
      case 'xz:stream-end': {
        const stream = currentStream
        if (stream) {
          stream.byteEnd = step.byteEnd
          stream.outputEnd = step.outputEnd
          stream.stepEnd = i + 1
        }
        outputLen = Math.max(outputLen, step.outputEnd)
        currentStream = null
        currentBlock = null
        currentChunk = null
        break
      }
      case 'decode:error': {
        if (currentStream && step.stage === 'xz decode') {
          currentStream.error = step.message
          currentStream.stepEnd = i + 1
          if (currentBlock) {
            currentBlock.error = step.message
            currentBlock.stepEnd = i + 1
          }
          if (currentChunk) currentChunk.stepEnd = i + 1
        } else {
          globalError = step.message
        }
        break
      }
    }
    if (currentChunk) currentChunk.stepEnd = i + 1
    if (currentBlock) currentBlock.stepEnd = i + 1
    if (currentStream) currentStream.stepEnd = i + 1
  }

  // Finalize per-chunk output ranges.
  for (const stream of streams) {
    for (const block of stream.blocks) {
      for (let c = 0; c < block.chunks.length; c++) {
        const chunk = block.chunks[c]!
        chunk.outputEnd = c + 1 < block.chunks.length ? block.chunks[c + 1]!.outputStart : block.outputEnd
        if (chunk.outputEnd < chunk.outputStart) chunk.outputEnd = chunk.outputStart
        if (chunk.stats.outputBytes === 0) chunk.stats.outputBytes = chunk.outputEnd - chunk.outputStart
      }
      if (block.chunks.length === 0) {
        block.outputEnd = block.outputEnd || block.outputStart
      }
    }
  }

  return {
    kind: 'xz',
    fileName,
    fileSize,
    steps,
    streams,
    output,
    error: globalError,
  }
}
