/**
 * BzFileModel: the .bz2 file aggregated from the step log.
 *
 * Streams are the concatenated "BZh…" units; blocks are numbered globally
 * across streams. Each block's step range spans its first field step (the
 * π magic) through its block-end step, so selecting a block jumps the
 * timeline to exactly its decode window.
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { decodeBzip2Steps, type BzBlockResult, type BzStreamResult } from './decode-bzip2'

export interface BzBlockModel extends BzBlockResult {
  /** Block index in scopeBlocks-key terms (same as blockIndex). */
  index: number
  /** The owning stream — scopeBlocks keys are "memberIndex:index". */
  memberIndex: number
  /** Step log range [stepStart, stepEnd). */
  stepStart: number
  stepEnd: number
}

export interface BzStreamModel extends BzStreamResult {
  /** Step log range [stepStart, stepEnd). */
  stepStart: number
  stepEnd: number
}

export interface BzFileModel {
  kind: 'bzip2'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  output: Uint8Array
  streams: BzStreamModel[]
  blocks: BzBlockModel[]
  error?: string
}

/** Decode a whole .bz2 file: drain the generator, aggregate the model. */
export function decodeBzip2(bytes: Uint8Array, fileName: string): BzFileModel {
  const steps: DecodeStep[] = []
  let result: { streams: BzStreamResult[]; blocks: BzBlockResult[] } | null = null
  let globalError: string | undefined

  try {
    const gen = decodeBzip2Steps(bytes)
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
      stage: 'bzip2 decode',
      message: globalError,
      description: `bzip2 decode error: ${globalError}`,
    })
  }

  return buildBzip2Model(steps, result, fileName, bytes.length, replayOutput(bytes, steps), globalError)
}

/**
 * Aggregate a BzFileModel from an existing step log — the same log the
 * timeline shows, so it works equally for a whole .bz2 file and for a
 * bzip2-compressed zip entry (whose steps carry absolute file positions).
 */
export function buildBzip2Model(
  steps: DecodeStep[],
  result: { streams: BzStreamResult[]; blocks: BzBlockResult[] } | null,
  fileName: string,
  fileSize: number,
  output: Uint8Array,
  globalError?: string,
): BzFileModel {

  // Assign step ranges by scanning the log: a stream's steps run from its
  // signature step to its footer step; a block's from its first step
  // carrying that blockIndex to the last one.
  const streamStarts: number[] = []
  const streamEnds: number[] = []
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    if (step.type === 'bz:signature') {
      if (streamStarts.length > 0) streamEnds[streamStarts.length - 1] = i
      streamStarts.push(i)
    } else if (step.type === 'bz:footer') {
      streamEnds[step.streamIndex] = i + 1
    }
  }
  if (streamStarts.length > 0 && streamEnds[streamStarts.length - 1] === undefined) {
    streamEnds[streamStarts.length - 1] = steps.length
  }

  const blockStarts = new Map<number, number>()
  const blockEnds = new Map<number, number>()
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    if (step.type === 'decode:error') break
    const blockIndex = (step as { blockIndex?: number }).blockIndex
    if (typeof blockIndex !== 'number') continue
    if (!blockStarts.has(blockIndex)) blockStarts.set(blockIndex, i)
    blockEnds.set(blockIndex, i + 1)
  }

  const streams: BzStreamModel[] = (result?.streams ?? []).map((stream, i) => ({
    ...stream,
    stepStart: streamStarts[i] ?? 0,
    stepEnd: streamEnds[i] ?? steps.length,
  }))

  const blocks: BzBlockModel[] = (result?.blocks ?? []).map((block) => ({
    ...block,
    index: block.blockIndex,
    memberIndex: block.streamIndex,
    stepStart: blockStarts.get(block.blockIndex) ?? 0,
    stepEnd: blockEnds.get(block.blockIndex) ?? 0,
  }))

  return {
    kind: 'bzip2',
    fileName,
    fileSize,
    steps,
    output,
    streams,
    blocks,
    error: globalError,
  }
}
