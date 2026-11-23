/**
 * BrotliFileModel: the container + all meta-blocks decode eagerly
 * (brotli meta-blocks are typically small and interleaved with data —
 * unlike FLAC/GIF, one step log is the natural unit). The output is
 * replayed purely from the step log (single source of truth).
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { decodeBrotliSteps, type BrotliDecodeResult, type BrotliMetablockInfo } from './decode-brotli'

/** A meta-block in scopeBlocks-key terms (member 0, index = block index). */
export interface BrMetablockModel extends BrotliMetablockInfo {
  kind: 'brMetablock'
  /** Block index — same as the metablock index. */
  index: number
  /** The owning stream — always 0 (brotli has one stream). */
  memberIndex: number
  /** Step log range [stepStart, stepEnd). */
  stepStart: number
  stepEnd: number
  /** Output range covered by this meta-block. */
  outputStart: number
  outputEnd: number
}

export interface BrotliFileModel {
  kind: 'brotli'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  result: BrotliDecodeResult
  /** Meta-blocks as selectable blocks (step ranges resolved). */
  blocks: BrMetablockModel[]
  output: Uint8Array
  error?: string
}

/** Attach step/output ranges to the meta-blocks by scanning the log. */
function buildBlocks(steps: DecodeStep[], metablocks: BrotliMetablockInfo[]): BrMetablockModel[] {
  // Step index where each meta-block's log starts (its br:metablock step).
  const starts: number[] = []
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.type === 'br:metablock') starts.push(i)
  }
  let outputStart = 0
  return metablocks.map((mb, blockIndex) => {
    const stepStart = starts[blockIndex] ?? 0
    const stepEnd = starts[blockIndex + 1] ?? steps.length
    const length = mb.isMetadata || mb.isEmpty ? 0 : mb.dataLength
    const model: BrMetablockModel = {
      ...mb,
      kind: 'brMetablock',
      index: blockIndex,
      memberIndex: 0,
      stepStart,
      stepEnd,
      outputStart,
      outputEnd: outputStart + length,
    }
    outputStart += length
    return model
  })
}

export function decodeBrotli(bytes: Uint8Array, fileName: string): BrotliFileModel {
  const steps: DecodeStep[] = []
  let result: BrotliDecodeResult | null = null
  let globalError: string | undefined
  try {
    const gen = decodeBrotliSteps(bytes)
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
      stage: 'brotli decode',
      message: globalError,
      description: `brotli decode error: ${globalError}`,
    })
  }

  return {
    kind: 'brotli',
    fileName,
    fileSize: bytes.length,
    steps,
    result:
      result ?? {
        windowBits: 16,
        metablocks: [],
        output: new Uint8Array(0),
      },
    blocks: buildBlocks(steps, (result ?? { metablocks: [] as BrotliMetablockInfo[] }).metablocks),
    // Replayed from the steps alone — the generator's own output is
    // only used as a cross-check in tests.
    output: replayOutput(bytes, steps),
    error: globalError,
  }
}

/** Single-source-of-truth check (unused in the model wiring; the test oracle). */
export function brotliReplayOutput(bytes: Uint8Array, steps: DecodeStep[]): Uint8Array {
  return replayOutput(bytes, steps)
}
