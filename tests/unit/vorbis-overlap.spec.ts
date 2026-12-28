import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  decodeVorbisPacketOverlaps,
  decodeVorbisSegment,
  vorbisOverlapRegion,
  type VorbisPcmPacket,
} from '@/lib/vorbis/decode-pcm'
import { decodeVorbis, type VorbisFileModel } from '@/lib/vorbis/vorbis-model'
import { vorbisWindow } from '@/lib/vorbis/synthesis'
import { decodeMkv, mkvVorbisModel } from '@/lib/mkv/mkv-model'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('vorbis-corpus', () => {
  runScript('make-vorbis-corpus.py')
})

/** libvorbisfile's float→int16 conversion (round-to-nearest-even,
 *  saturated), matching decode-pcm.ts. */
function toInt16(sample: number): number {
  const scaled = Math.max(-32768, Math.min(32767, sample * 32768))
  const floor = Math.floor(scaled)
  const fraction = scaled - floor
  const rounded =
    fraction > 0.5
      ? floor + 1
      : fraction < 0.5
        ? floor
        : floor % 2 === 0
          ? floor
          : floor + 1
  return Math.max(-32768, Math.min(32767, rounded))
}

/** Every lane is the exact decomposition of the PCM the segment
 *  decoder produced: A + B = mixed, and int16(mixed) = packet.pcm. */
function expectExactLanes(model: VorbisFileModel, packet: VorbisPcmPacket): void {
  const traces = decodeVorbisPacketOverlaps(model, packet)
  if (packet.samplesPerChannel === 0) {
    expect(traces).toEqual([])
    return
  }
  expect(traces).toHaveLength(model.identification.channels)
  for (const trace of traces) {
    expect(trace.audioIndex).toBe(packet.audioIndex)
    expect(trace.packetIndex).toBe(packet.index)
    expect(trace.samplesPerChannel).toBe(packet.samplesPerChannel)
    expect(trace.hop).toBe((trace.previousBlockSize + trace.blockSize) / 4)
    expect(trace.samplesPerChannel).toBeLessThanOrEqual(trace.hop)
    expect(trace.previous).toHaveLength(packet.samplesPerChannel)
    expect(trace.current).toHaveLength(packet.samplesPerChannel)
    expect(trace.mixed).toHaveLength(packet.samplesPerChannel)
    expect(trace.leftContextStart).toBeGreaterThanOrEqual(0)
    expect(trace.leftContextEnd).toBeLessThanOrEqual(packet.samplesPerChannel)
    expect(trace.overlapStart).toBeGreaterThanOrEqual(trace.leftContextStart)
    expect(trace.overlapEnd).toBeLessThanOrEqual(trace.leftContextEnd)
    for (let i = 0; i < packet.samplesPerChannel; i++) {
      expect(trace.previous[i]! + trace.current[i]!).toBe(trace.mixed[i]!)
      expect(toInt16(trace.mixed[i]!)).toBe(
        packet.pcm[i * model.identification.channels + trace.channel],
      )
    }
  }
}

describe('Vorbis overlap-add traces', () => {
  it('decomposes the exact packet PCM into previous and current windowed contributions', () => {
    const model = decodeVorbis(getSampleBytes('vorbis-tone')!, 'sample-tone.ogg')
    expect(model.error).toBeUndefined()
    const segment = decodeVorbisSegment(model, 0, 20)!
    expect(segment.packets.length).toBeGreaterThan(2)
    for (const packet of segment.packets) expectExactLanes(model, packet)
  })

  it('matches libvorbis-derived PCM across a middle-segment seek anchor', () => {
    const model = decodeVorbis(
      new Uint8Array(readFileSync(join(corpus, 'music-44k-stereo.ogg'))),
      'music.ogg',
    )
    const segment = decodeVorbisSegment(model, 5, 7)!
    expect(segment.packets.length).toBeGreaterThan(0)
    for (const packet of segment.packets) expectExactLanes(model, packet)
    // The first packet still sees the preceding packet's tail, even
    // though that packet is outside the open segment's waveform.
    const first = segment.packets[0]!
    const traces = decodeVorbisPacketOverlaps(model, first)
    if (first.samplesPerChannel > 0) {
      expect(traces[0]!.previousAudioIndex).toBe(first.audioIndex - 1)
    }
  })

  it('keeps every coupled 5.1 channel sample-exact', () => {
    const model = decodeVorbis(
      new Uint8Array(readFileSync(join(corpus, 'surround-51-48k.ogg'))),
      'surround.ogg',
    )
    expect(model.identification.channels).toBe(6)
    const segment = decodeVorbisSegment(model, 0, 4)!
    expect(segment.packets.length).toBeGreaterThan(0)
    for (const packet of segment.packets) expectExactLanes(model, packet)
  })

  it('works for a Matroska A_VORBIS track through the same packet model', () => {
    const bytes = new Uint8Array(readFileSync(join(corpus, 'video-vorbis.mkv')))
    const mkv = decodeMkv(bytes, 'video-vorbis.mkv')
    const track = mkv.tracks.find((t) => t.codecId === 'A_VORBIS')!
    const model = mkvVorbisModel(mkv, track, bytes)
    const segment = decodeVorbisSegment(model, 0, 5)!
    expect(segment.packets.length).toBeGreaterThan(0)
    for (const packet of segment.packets) expectExactLanes(model, packet)
  })

  it('derives regions from window support for every block-size transition', () => {
    const shortWindow = vorbisWindow(256, 256, false, undefined, undefined)
    const longAfterShort = vorbisWindow(2048, 256, true, false, true)
    const longAfterLong = vorbisWindow(2048, 256, true, true, true)
    const longBeforeShort = vorbisWindow(2048, 256, true, true, false)

    // Long → short: the previous long tail is present for the whole
    // 576-sample hop; the short current head starts at t = 448.
    const longToShort = vorbisOverlapRegion(
      longBeforeShort,
      2048,
      shortWindow,
      256,
      (2048 + 256) / 4,
      (2048 + 256) / 4,
    )
    expect(longToShort).toEqual({
      leftContextStart: 0,
      leftContextEnd: 576,
      overlapStart: 448,
      overlapEnd: 576,
    })

    // Short → long: the previous short tail only spans 128 samples;
    // the current long window's short-edge slope is already active at
    // t = 0, so the genuine overlap is exactly those 128 samples.
    const shortToLong = vorbisOverlapRegion(
      shortWindow,
      256,
      longAfterShort,
      2048,
      (256 + 2048) / 4,
      (256 + 2048) / 4,
    )
    expect(shortToLong).toEqual({
      leftContextStart: 0,
      leftContextEnd: 128,
      overlapStart: 0,
      overlapEnd: 128,
    })

    expect(
      vorbisOverlapRegion(longAfterLong, 2048, longAfterLong, 2048, 1024, 1024),
    ).toEqual({
      leftContextStart: 0,
      leftContextEnd: 1024,
      overlapStart: 0,
      overlapEnd: 1024,
    })
    expect(vorbisOverlapRegion(shortWindow, 256, shortWindow, 256, 128, 128)).toEqual({
      leftContextStart: 0,
      leftContextEnd: 128,
      overlapStart: 0,
      overlapEnd: 128,
    })
  })
})