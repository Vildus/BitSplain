/**
 * BrotliFileModel: the container + all meta-blocks decode eagerly
 * (brotli meta-blocks are typically small and interleaved with data —
 * unlike FLAC/GIF, one step log is the natural unit). The output is
 * replayed purely from the step log (single source of truth).
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { decodeBrotliSteps, type BrotliDecodeResult } from './decode-brotli'

export interface BrotliFileModel {
  kind: 'brotli'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  result: BrotliDecodeResult
  output: Uint8Array
  error?: string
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
