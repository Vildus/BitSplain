/**
 * Lz4FileModel: the whole file decodes eagerly (frames of a few large
 * blocks). The output is replayed purely from the step log (single
 * source of truth). Blocks are selectable navigation models.
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { decodeLz4Steps, type Lz4DecodeResult } from './decode-lz4'

/** A block as a selectable scopeBlocks entry (zstd-style keys). */
export interface Lz4BlockModel {
  kind: 'lz4Block'
  frameIndex: number
  /** scopeBlocks keys are "memberIndex:index" — member = frame. */
  memberIndex: number
  index: number
  type: 'raw' | 'compressed'
  stored: boolean
  byteStart: number
  byteEnd: number
  compressedSize: number
  checksumOk: boolean | null
  stepStart: number
  stepEnd: number
  outputStart: number
  outputEnd: number
}

export interface Lz4FrameModel {
  kind: 'lz4Frame'
  index: number
  byteStart: number
  byteEnd: number
  blockIndependence: boolean
  blockMaxSize: number
  contentSize?: bigint
  contentChecksum?: { expected: number; actual: number; ok: boolean }
  headerChecksumOk: boolean
  blocks: Lz4BlockModel[]
  stepStart: number
  stepEnd: number
}

export interface Lz4FileModel {
  kind: 'lz4'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  frames: Lz4FrameModel[]
  blocks: Lz4BlockModel[]
  output: Uint8Array
  error?: string
}

/** Output-producing lz4 step types (used for block output ranges). */
function outputRange(steps: DecodeStep[], from: number, to: number): { start: number; end: number } {
  let start = -1
  let end = 0
  for (let i = from; i < to && i < steps.length; i++) {
    const step = steps[i]!
    if (step.type === 'lz4:literals' || step.type === 'lz4:match' || step.type === 'lz4:raw-block') {
      const outputEnd = step.outputStart + step.length
      if (outputEnd > step.outputStart) {
        if (start === -1 || step.outputStart < start) start = step.outputStart
        end = Math.max(end, outputEnd)
      }
    }
  }
  return { start: start === -1 ? 0 : start, end }
}

export function decodeLz4(bytes: Uint8Array, fileName: string): Lz4FileModel {
  const steps: DecodeStep[] = []
  let result: Lz4DecodeResult | null = null
  let globalError: string | undefined
  try {
    const gen = decodeLz4Steps(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    result = next.value
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'lz4 decode',
      message: globalError,
      description: `lz4 decode error: ${globalError}`,
    })
  }

  const frames: Lz4FrameModel[] = []
  const blocks: Lz4BlockModel[] = []
  if (result) {
    // Step index where each frame's log starts (its magic step).
    const frameStarts: number[] = []
    // Step index where each block's log starts (its header step).
    const blockStarts = new Map<string, number>()
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!
      if (step.type === 'lz4:magic') frameStarts.push(i)
      else if (step.type === 'lz4:block-header' && !step.endMark) {
        blockStarts.set(`${step.frameIndex}:${step.blockIndex}`, i)
      }
    }

    for (const frame of result.frames) {
      const stepStart = frameStarts[frame.index] ?? 0
      const stepEnd =
        frame.index + 1 < result.frames.length ? frameStarts[frame.index + 1] ?? steps.length : steps.length
      const frameBlocks: Lz4BlockModel[] = []
      for (const block of frame.blocks) {
        const bStart = blockStarts.get(`${frame.index}:${block.index}`) ?? stepStart
        // The block's steps run to the next block header / frame end.
        let bEnd = stepEnd
        for (let i = bStart + 1; i < stepEnd; i++) {
          const step = steps[i]!
          if (step.type === 'lz4:block-header' && step.frameIndex === frame.index) {
            bEnd = i
            break
          }
        }
        const range = outputRange(steps, bStart, bEnd)
        frameBlocks.push({
          kind: 'lz4Block',
          frameIndex: frame.index,
          memberIndex: frame.index,
          index: block.index,
          type: block.stored ? 'raw' : 'compressed',
          stored: block.stored,
          byteStart: block.byteStart,
          byteEnd: block.byteEnd,
          compressedSize: block.compressedSize,
          checksumOk: block.checksum ? block.checksum.ok : null,
          stepStart: bStart,
          stepEnd: bEnd,
          outputStart: range.start,
          outputEnd: range.end,
        })
      }
      blocks.push(...frameBlocks)
      frames.push({
        kind: 'lz4Frame',
        index: frame.index,
        byteStart: frame.byteStart,
        byteEnd: frame.byteEnd,
        blockIndependence: frame.blockIndependence,
        blockMaxSize: frame.blockMaxSize,
        contentSize: frame.contentSize,
        contentChecksum: frame.contentChecksum,
        headerChecksumOk: frame.headerChecksumOk,
        blocks: frameBlocks,
        stepStart,
        stepEnd,
      })
    }
  }

  return {
    kind: 'lz4',
    fileName,
    fileSize: bytes.length,
    steps,
    frames,
    blocks,
    output: replayOutput(bytes, steps),
    error: globalError,
  }
}
