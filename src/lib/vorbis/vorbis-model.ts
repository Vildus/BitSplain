/**
 * Ogg Vorbis container: Ogg pages + the three header packets. Audio
 * packets are indexed here and decoded lazily (packet.ts / decode-pcm.ts).
 */
import type { DecodeStep } from '../steps'
import { walkOggPackets, type OggPacketInfo } from '../ogg/packets'
import type { OggPageInfo } from '../ogg/decode-ogg'
import { parseComments, parseIdentification, parseSetup, type VorbisComments, type VorbisIdentification, type VorbisSetup } from './setup'
import { sourceFromOggPacket, type VorbisPacketSource } from './source'
import { VorbisBitReader } from './bit-reader'
import {
  rawVorbisSampleCount,
  vorbisInitialSampleOffset,
  warmVorbisTiming,
} from './decode-pcm'

export interface VorbisPacketInfo {
  /** Transport packet index (0..2 are the headers in native Ogg). */
  index: number
  /** Audio-packet position (0-based), or -1 for the three headers. */
  audioIndex: number
  source: VorbisPacketSource
}

export interface VorbisFileModel {
  kind: 'vorbis'
  fileName: string
  fileSize: number
  /** Which container delivered the packets (Ogg pages or Matroska). */
  transport: 'ogg' | 'mkv'
  /** PCM offset of the first sample (from the first audio page's
   *  granule). Zero for Matroska, which has no Ogg granule. */
  initialSampleOffset: number
  /** Container/header/setup steps (the top-level timeline scope). */
  steps: DecodeStep[]
  pages: OggPageInfo[]
  packets: VorbisPacketInfo[]
  audioPackets: VorbisPacketInfo[]
  identification: VorbisIdentification
  comments: VorbisComments
  setup: VorbisSetup
  sampleRateHz: number
  totalSamples: number
  error?: string
}

export interface VorbisHeaderBundle {
  identification: VorbisIdentification
  comments: VorbisComments
  setup: VorbisSetup
  steps: DecodeStep[]
}

/** Parse the three header packets from logical packet sources. Shared by
 *  native Ogg and Matroska CodecPrivate adapters. */
export function parseVorbisHeaders(
  sources: readonly VorbisPacketSource[],
): VorbisHeaderBundle {
  if (sources.length < 3) throw new Error('Vorbis needs three header packets (identification, comment, setup)')
  const idReader = new VorbisBitReader(sources[0]!.data, sources[0]!.bitAt)
  const id = parseIdentification(idReader, 0)
  const commentReader = new VorbisBitReader(sources[1]!.data, sources[1]!.bitAt)
  const comments = parseComments(commentReader, 0)
  const setup = parseSetup(sources[2]!, id.info.channels)
  return {
    identification: id.info,
    comments: comments.comments,
    setup: setup.setup,
    steps: [...id.steps, ...comments.steps, ...setup.steps],
  }
}

export function decodeVorbis(bytes: Uint8Array, fileName: string): VorbisFileModel {
  const steps: DecodeStep[] = []
  let pages: OggPageInfo[] = []
  let packets: OggPacketInfo[] = []
  let error: string | undefined
  try {
    const gen = walkOggPackets(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    pages = next.value.pages
    packets = next.value.packets
    const framingError = steps.find((step) => step.type === 'decode:error')
    if (framingError && framingError.type === 'decode:error') error = framingError.message
    if (next.value.serials.length > 1) {
      throw new Error(
        `multiplexed Ogg (${next.value.serials.length} logical streams) is not supported — only single-stream Ogg is decoded`,
      )
    }
    const sources = packets.map((packet) => sourceFromOggPacket(bytes, packet))
    const headers = parseVorbisHeaders(sources)
    steps.push(...headers.steps)
    let audioOrdinal = 0
    const infos: VorbisPacketInfo[] = sources.map((source, index) => {
      const isAudio = index >= 3 && source.data.length > 0 && (source.data[0]! & 1) === 0
      return { index, audioIndex: isAudio ? audioOrdinal++ : -1, source }
    })
    // Reserved packet types (packet-type bit 1) are not audio and must
    // not advance the PCM clock or appear in the packet browser.
    const audioInfos = infos.filter((info) => info.audioIndex >= 0)
    let lastGranule = -1
    for (let i = pages.length - 1; i >= 0; i--) {
      const page = pages[i]!
      if (page.serial === next.value.selectedSerial && page.granulepos !== -1) {
        lastGranule = page.granulepos
        break
      }
    }
    const model: VorbisFileModel = {
      kind: 'vorbis',
      fileName,
      fileSize: bytes.length,
      transport: 'ogg',
      initialSampleOffset: 0,
      steps,
      pages,
      packets: infos,
      audioPackets: audioInfos,
      identification: headers.identification,
      comments: headers.comments,
      setup: headers.setup,
      sampleRateHz: headers.identification.sampleRate,
      totalSamples: 0,
      error,
    }
    warmVorbisTiming(model)
    const initial = vorbisInitialSampleOffset(model)
    model.initialSampleOffset = initial
    model.totalSamples =
      lastGranule !== -1 ? Math.max(0, lastGranule - initial) : rawVorbisSampleCount(model)
    return model
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: bytes.length * 8,
      stage: 'vorbis container',
      message: error,
      description: `Vorbis container error: ${error}`,
    })
    return {
      kind: 'vorbis',
      fileName,
      fileSize: bytes.length,
      transport: 'ogg',
      initialSampleOffset: 0,
      steps,
      pages,
      packets: [],
      audioPackets: [],
      identification: {
        version: 0,
        channels: 0,
        sampleRate: 0,
        bitrateMaximum: 0,
        bitrateNominal: 0,
        bitrateMinimum: 0,
        blocksize0: 0,
        blocksize1: 0,
      },
      comments: { vendor: '', comments: [] },
      setup: { codebooks: [], timeDomains: [], floors: [], residues: [], mappings: [], modes: [], modeBits: 0 },
      sampleRateHz: 0,
      totalSamples: 0,
      error,
    }
  }
}