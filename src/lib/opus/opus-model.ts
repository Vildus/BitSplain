/**
 * OpusFileModel: the eager container pass (Ogg pages, OpusHead/Tags,
 * packet index). Audio packets decode lazily, packet by packet (the CELT
 * machinery), like FLAC's segments.
 */
import type { DecodeStep } from '../steps'
import { parseOpusContainer, type OpusContainer } from './decode-opus'
import { parseOpusPacket, decodeCeltFrameOpening, type OpusPacketToc } from './decode-packet'

export interface OpusFileModel {
  kind: 'opus'
  fileName: string
  fileSize: number
  /** Container steps — the timeline's top-level scope. */
  steps: DecodeStep[]
  container: OpusContainer
  error?: string
}

/** One lazily decoded audio packet (the TOC + frame packing). */
export interface OpusPacketModel {
  /** Audio packet index (0 = first audio packet). */
  index: number
  steps: DecodeStep[]
  toc: OpusPacketToc | null
  error?: string
}

/** Bounded cache of decoded packets (steps are heavy on big files). */
const PACKET_CACHE_LIMIT = 8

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

/**
 * Decode one audio packet on demand (idempotent — cached, bounded).
 * Even failed parses keep their steps for inspection.
 */
export function openOpusPacket(
  bytes: Uint8Array,
  model: OpusFileModel,
  packetIndex: number,
): OpusPacketModel | null {
  const packets = model.container.audioPackets
  if (packets.length === 0) return null
  const index = Math.max(0, Math.min(packetIndex, packets.length - 1))
  const cached = packetCache.get(model)
  if (cached) {
    const hit = cached.get(index)
    if (hit) return hit
  }

  const steps: DecodeStep[] = []
  let result: { toc: OpusPacketToc | null } = { toc: null }
  let error: string | undefined
  try {
    const gen = parseOpusPacket(bytes, packets[index]!)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    result = next.value
    // The CELT opening (energy envelope) of the first frame, when the
    // packet is a CELT packet — its steps join the packet's scope.
    if (result.toc) {
      const openingGen = decodeCeltFrameOpening(bytes, packets[index]!, result.toc)
      let onext = openingGen.next()
      while (!onext.done) {
        steps.push(onext.value)
        onext = openingGen.next()
      }
    }
    const errorStep = steps.find((s) => s.type === 'decode:error')
    if (errorStep && errorStep.type === 'decode:error') error = errorStep.message
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: packets[index]!.start * 8,
      bitEnd: packets[index]!.end * 8,
      stage: 'opus packet',
      message: error,
      description: `Opus packet error: ${error}`,
    })
  }

  const entry: OpusPacketModel = { index, steps, toc: result.toc, error }
  let map = packetCache.get(model)
  if (!map) {
    map = new Map()
    packetCache.set(model, map)
  }
  if (map.size >= PACKET_CACHE_LIMIT && !map.has(index)) {
    // Drop the oldest entry (Map preserves insertion order).
    map.delete(map.keys().next().value as number)
  }
  map.set(index, entry)
  return entry
}

/** One cache per model — a WeakMap keeps it garbage-collected with the model. */
const packetCache = new WeakMap<OpusFileModel, Map<number, OpusPacketModel>>()
