/**
 * LzmaFileModel: the .lzma (LZMA-alone) file aggregated from the step log.
 * A single header + one range-coded stream; no block structure.
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { decodeLzmaSteps } from './decode-lzma'
import type { LzmaHeaderInfo } from './decode-lzma'

export interface LzmaFileModel {
  kind: 'lzma'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  output: Uint8Array
  header: LzmaHeaderInfo & { endedWithMarker: boolean }
  error?: string
}

/** Decode a whole .lzma file: drain the generator, aggregate the model. */
export function decodeLzma(bytes: Uint8Array, fileName: string): LzmaFileModel {
  const steps: DecodeStep[] = []
  let header: LzmaHeaderInfo & { endedWithMarker: boolean } = {
    lc: 3,
    lp: 0,
    pb: 2,
    dictSize: 1 << 24,
    uncompressedSize: null,
    endedWithMarker: false,
  }
  let globalError: string | undefined

  try {
    const gen = decodeLzmaSteps(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    header = { ...next.value.header, endedWithMarker: next.value.endedWithMarker }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    globalError = message
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'lzma decode',
      message,
      description: `LZMA decode error: ${message}`,
    })
  }

  return {
    kind: 'lzma',
    fileName,
    fileSize: bytes.length,
    steps,
    output: replayOutput(bytes, steps),
    header,
    error: globalError,
  }
}
