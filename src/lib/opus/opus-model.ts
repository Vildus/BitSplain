/**
 * OpusFileModel: the eager container pass (Ogg pages, OpusHead/Tags,
 * packet index). Audio packets decode lazily, packet by packet (the CELT
 * machinery), like FLAC's segments.
 */
import type { DecodeStep } from '../steps'
import { parseOpusContainer, type OpusContainer } from './decode-opus'

export interface OpusFileModel {
  kind: 'opus'
  fileName: string
  fileSize: number
  /** Container steps — the timeline's top-level scope. */
  steps: DecodeStep[]
  container: OpusContainer
  error?: string
}

/** Decode the container (cheap — no audio decoding). */
export function decodeOpus(bytes: Uint8Array, fileName: string): OpusFileModel {
  const steps: DecodeStep[] = []
  let container: OpusContainer | null = null
  let globalError: string | undefined

  try {
    const gen = parseOpusContainer(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    container = next.value.container
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'opus container',
      message: globalError,
      description: `Opus container error: ${globalError}`,
    })
  }

  const errorStep = steps.find((s) => s.type === 'decode:error')
  return {
    kind: 'opus',
    fileName,
    fileSize: bytes.length,
    steps,
    container: container ?? {
      pages: [],
      head: { version: 0, channels: 0, preSkip: 0, inputSampleRate: 0, outputGain: 0, mappingFamily: 0 },
      vendor: '',
      comments: [],
      packets: [],
      audioPackets: [],
      totalSamples: 0,
      headPacketSize: 0,
      tagsPacketSize: 0,
    },
    error: globalError ?? (errorStep && errorStep.type === 'decode:error' ? errorStep.message : undefined),
  }
}
