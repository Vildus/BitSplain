/**
 * The MP3 segment decode: N frames decoded on demand (FLAC-segment
 * style, LRU-cached), threading the bit reservoir and the per-channel
 * IMDCT/QMF state forward from a snapshot. Steps cover each frame
 * header, side info, scalefactors, Huffman reads, stereo, and synthesis;
 * the PCM + per-granule spectra land on the segment model.
 */
import type { DecodeStep, StepBitField } from '../steps'
import { FrameReader, MainDataReader, type DataSegment, type GrInfo } from './decode-mp3-core'
import {
  decodeHuffman,
  decodeScalefactors,
  imdctGranule,
  intensityStereo,
  midsideStereoPublic as midsideStereo,
  reorderPublic as reorder,
  antialiasPublic as antialias,
  changeSignPublic as changeSign,
  synthGranule,
  type HuffmanStats,
} from './decode-mp3-core'
import { mp3Crc16 } from './decode-mp3-container'
import type { FrameIndexEntry, FrameHeader } from './decode-mp3-container'

export interface Mp3Spectrum {
  frameIndex: number
  granule: number
  channel: number
  values: Float32Array
}

/** The same overlap decomposition after the polyphase QMF, in PCM
 *  samples. The current-only path runs through the SAME QMF history, so
 *  `previous` is the exact difference the saved IMDCT tail makes to the
 *  output: previous + current = mixed, and mixed is the waveform. */
export interface Mp3PcmOverlap {
  previous: Float64Array
  current: Float64Array
  mixed: Float64Array
}

/** One granule-channel's overlap decomposition. `previous`/`current`/
 *  `mixed` are the exact IMDCT-domain lanes (32 subbands × 18 samples,
 *  before DCT-II/QMF); `pcm` is the same overlap after the QMF, in the
 *  PCM samples the Audio tab paints. */
export interface Mp3OverlapTrace {
  frameIndex: number
  granule: number
  channel: number
  blockType: number
  subbandSize: 18
  subbandCount: 32
  previous: Float64Array
  current: Float64Array
  mixed: Float64Array
  pcm: Mp3PcmOverlap
}

export interface Mp3OverlapRequest {
  frameIndex: number
  traces: Mp3OverlapTrace[]
}

/** The driver-level segment result (raw PCM as Int16Array). */
export interface Mp3DecodedSegment {
  kind: 'mp3Segment'
  /** Global frame indices [frameStart, frameEnd). */
  frameStart: number
  frameCount: number
  stepStart: number
  stepEnd: number
  steps: DecodeStep[]
  /** Interleaved PCM (the output stream payload). */
  pcm: Int16Array
  /** Per-granule-channel spectra (spectra[spectrumIndex]). */
  spectra: Mp3Spectrum[]
  sampleRateHz: number
  channels: number
}

/** The cross-frame decode state, threaded through segments. */
export interface Mp3DecodeState {
  /** The reservoir as file byte ranges (≤ 511 bytes). */
  reservoir: DataSegment[]
  /** Per-channel IMDCT overlap (9×32 floats) and the shared QMF state
   * (15×2×32 floats, one array covering both channels). */
  mdctOverlap: Float32Array[]
  qmfState: Float32Array
}

export function initialMp3State(channels: number): Mp3DecodeState {
  return {
    reservoir: [],
    mdctOverlap: Array.from({ length: channels }, () => new Float32Array(9 * 32)),
    qmfState: new Float32Array(15 * 2 * 32),
  }
}

/** Deep-copy the state for a segment snapshot. */
export function snapshotState(state: Mp3DecodeState): Mp3DecodeState {
  return {
    reservoir: state.reservoir.map((s) => ({ ...s })),
    mdctOverlap: state.mdctOverlap.map((o) => new Float32Array(o)),
    qmfState: new Float32Array(state.qmfState),
  }
}

interface GranuleDecode {
  gr: GrInfo
  stats: HuffmanStats
}

/**
 * Decode `frameCount` frames starting at global frame `frameStart`,
 * mutating `state` (callers pass a snapshot). Returns the segment model.
 */
export function decodeMp3Segment(
  bytes: Uint8Array,
  frames: FrameIndexEntry[],
  frameStart: number,
  frameCount: number,
  state: Mp3DecodeState,
  stepsPrefix: number,
  overlapRequest?: Mp3OverlapRequest,
): { model: Mp3DecodedSegment; steps: DecodeStep[]; output: Int16Array } {
  const steps: DecodeStep[] = []
  const granules: Mp3Spectrum[] = []
  const sampleRateHz = frames[frameStart]?.header.sampleRateHz ?? 44100
  const channels = frames[frameStart]?.header.channelMode === 'mono' ? 1 : 2
  const frameSamples = frames[frameStart]?.header.frameSamples ?? 1152
  const pcm = new Int16Array(frameCount * frameSamples * channels)
  const lins = new Float32Array(33 * 64) // (18+15)*64, minimp3.s syn scratch
  const istPos = [new Int8Array(40), new Int8Array(40)]

  let pcmOff = 0

  for (let fi = 0; fi < frameCount; fi++) {
    const entry = frames[frameStart + fi]
    if (!entry) break
    const header = entry.header
    const mono = header.channelMode === 'mono'
    const nch = mono ? 1 : 2
    const granuleCount = header.version === 'MPEG1' ? 2 : 1

    // --- frame header step (per-field bit coloring comes via step-fields) ---
    steps.push({
      type: 'mp3:frame-header',
      category: 'mp3Container',
      bitStart: entry.byteStart * 8,
      bitEnd: (entry.byteStart + 4) * 8,
      localFieldColors: true,
      frameIndex: entry.index,
      version: header.version,
      layer: header.layer,
      bitrateKbps: header.bitrateKbps,
      sampleRateHz: header.sampleRateHz,
      padding: header.padding,
      channelMode: header.channelMode,
      msStereo: header.msStereo,
      intensityStereo: header.intensityStereo,
      protectedByCrc: header.protectedByCrc,
      frameBytes: header.frameBytes,
      bitrateIndex: header.bitrateIndex,
      sampleRateIndex: header.sampleRateIndex,
      privateBit: header.privateBit,
      copyright: header.copyright,
      original: header.original,
      emphasis: header.emphasis,
      description: `Frame ${entry.index}: ${header.version} Layer III, ${header.bitrateKbps} kbps @ ${header.sampleRateHz} Hz, ${header.channelMode}${header.msStereo ? ' (MS)' : ''}${header.intensityStereo ? ' (intensity)' : ''}, ${header.frameBytes} B`,
    })

    // --- side info (from the frame's own bytes) ---
    let sideAt = entry.byteStart + 4 + (header.protectedByCrc ? 2 : 0)
    const sideInfoStart = sideAt
    const sideReader = new FrameReader(bytes, sideAt, entry.byteEnd)
    let grInfo: GrInfo[][]
    let mainDataBegin: number
    try {
      const side = readSideInfoSteps(sideReader, header, steps, entry.index)
      grInfo = side.gr
      mainDataBegin = side.mainDataBegin
    } catch (error) {
      steps.push(decodeErrorStep(entry, error, steps.length + stepsPrefix))
      continue
    }
    sideAt = sideReader.bytePosition

    // --- the CRC-16 verification (protected frames) ---
    if (header.protectedByCrc) {
      // The checksum covers header[2..4) + the side information; the
      // stored 16 bits sit right after the header.
      const sis = sideAt - sideInfoStart
      const computed = mp3Crc16(
        bytes,
        sideInfoStart,
        sideInfoStart + sis,
        mp3Crc16(bytes, entry.byteStart + 2, entry.byteStart + 4),
      )
      const stored = (bytes[entry.byteStart + 4]! << 8) | bytes[entry.byteStart + 5]!
      const ok = stored === computed
      steps.push({
        type: 'mp3:crc',
        category: 'mp3Container',
        bitStart: (entry.byteStart + 4) * 8,
        bitEnd: (entry.byteStart + 6) * 8,
        frameIndex: entry.index,
        stored,
        computed,
        ok,
        description: ok
          ? `Frame ${entry.index}: CRC-16 ok (0x${stored.toString(16).padStart(4, '0')}) — the header + side info check out`
          : `Frame ${entry.index}: CRC-16 MISMATCH (stored 0x${stored.toString(16).padStart(4, '0')}, the covered bytes hash to 0x${computed.toString(16).padStart(4, '0')}) — the frame is corrupt; the decode continues anyway`,
      })
    }

    /**
     * The reservoir step's bit anchor: the side-info bits that ARE the
     * reservoir decision — main_data_begin (how far back the main data
     * starts), and for MPEG-1 the scfsi block right behind it. Not the
     * frame header: those bytes say nothing about the reservoir.
     */
    const reservoirBits = (): { bitStart: number; bitEnd: number; bitFields: StepBitField[] } => {
      const at = sideInfoStart * 8
      const mdbBits = header.version === 'MPEG1' ? 9 : 8
      const fields: StepBitField[] = [
        {
          group: 'reservoir',
          role: 'structure',
          bitStart: at,
          bitEnd: at + mdbBits,
          label: `main_data_begin = ${mainDataBegin} → main data starts ${mainDataBegin} byte${mainDataBegin === 1 ? '' : 's'} back in the reservoir`,
        },
      ]
      let end = at + mdbBits
      if (header.version === 'MPEG1') {
        // 7 + grCount bits of private flags + scfsi (granule-1 scalefactor reuse).
        end += 7 + nch * granuleCount
        fields.push({
          group: 'scfsi',
          role: 'structure',
          bitStart: at + mdbBits,
          bitEnd: end,
          label: 'private + scfsi bits — which scalefactor groups granule 1 reuses from granule 0',
        })
      }
      return { bitStart: at, bitEnd: end, bitFields: fields }
    }

    // --- the bit reservoir: assemble this frame's main data ---
    const frameDataStart = sideAt
    const frameDataBytes = entry.byteEnd - frameDataStart
    const segments: DataSegment[] = []
    let bytesFromReservoir = 0
    let oldestFrame = entry.index
    if (mainDataBegin > 0) {
      for (const seg of state.reservoir) {
        segments.push({ ...seg })
        bytesFromReservoir += seg.length
        if (seg.frameIndex !== undefined) oldestFrame = Math.min(oldestFrame, seg.frameIndex)
      }
      // Trim to exactly mainDataBegin bytes from the reservoir tail.
      let excess = bytesFromReservoir - mainDataBegin
      while (excess > 0 && segments.length > 0) {
        const first = segments[0]!
        if (first.length <= excess) {
          excess -= first.length
          bytesFromReservoir -= first.length
          segments.shift()
        } else {
          first.fileStart += excess
          first.length -= excess
          bytesFromReservoir -= excess
          excess = 0
        }
      }
    } else {
      state.reservoir = []
    }
    if (bytesFromReservoir !== mainDataBegin) {
      // Reservoir underrun: the frame cannot decode (minimp3 zeroes it).
      steps.push({
        type: 'mp3:reservoir',
        category: 'mp3Container',
        localFieldColors: true,
        ...reservoirBits(),
        frameIndex: entry.index,
        mainDataBegin,
        bytesFromReservoir,
        bytesStoredAfter: 0,
        oldestReservoirFrame: oldestFrame,
        borrowed: segments.map((s) => ({ fileStart: s.fileStart, length: s.length, frameIndex: s.frameIndex })),
        description: `Frame ${entry.index}: main_data_begin ${mainDataBegin} but only ${bytesFromReservoir} B in the reservoir — the frame cannot decode (decoded as silence)`,
      })
      pcm.fill(0, pcmOff, pcmOff + header.frameSamples * nch)
      steps.push({
        type: 'mp3:synthesis',
        category: 'structure',
        bitStart: entry.byteStart * 8,
        bitEnd: (entry.byteStart + 4) * 8,
        frameIndex: entry.index,
        samplesPerChannel: header.frameSamples,
        channels: nch,
        pcm: pcm.subarray(pcmOff, pcmOff + header.frameSamples * nch),
        outputStart: pcmOff * 2,
        description: `Frame ${entry.index}: reservoir underrun — ${header.frameSamples} samples of silence`,
      })
      pcmOff += header.frameSamples * nch
      state.reservoir = []
      continue
    }
    // Snapshot the borrowed (reservoir) ranges before the frame's own
    // data joins the assembly — the reservoir step shows only the borrow.
    const borrowed = segments.map((s) => ({ fileStart: s.fileStart, length: s.length, frameIndex: s.frameIndex }))
    segments.push({ fileStart: frameDataStart, length: frameDataBytes, frameIndex: entry.index })
    const reader = new MainDataReader(bytes, segments)

    steps.push({
      type: 'mp3:reservoir',
      category: 'mp3Container',
      localFieldColors: true,
      ...reservoirBits(),
      frameIndex: entry.index,
      mainDataBegin,
      bytesFromReservoir,
      bytesStoredAfter: 0,
      oldestReservoirFrame: oldestFrame,
      borrowed,
      description:
        mainDataBegin > 0
          ? `Bit reservoir: main data begins ${mainDataBegin} B back — ${bytesFromReservoir} B from earlier frames${oldestFrame < entry.index ? ` (earliest: frame ${oldestFrame})` : ''} + ${frameDataBytes} B of this frame`
          : `Bit reservoir: empty — all ${frameDataBytes} B of main data live in this frame`,
    })

    // --- decode the granules ---
    const frameScratch = new Float32Array(576 * nch)
    const framePcmStart = pcmOff
    let success = true
    const grStats: GranuleDecode[] = []
    try {
      for (let g = 0; g < granuleCount; g++) {
        for (let ch = 0; ch < nch; ch++) {
          const gr = grInfo[g]![ch]!
          // NB: istPos is NOT cleared between granules — minimp3 uses it
          // as the scfsi backup store (granule 1 reuses granule 0's values).
          const granuleStartPos = reader.pos
          const scf = decodeScalefactors(header, reader, gr, ch, istPos[ch]!, steps, entry.index, g)
          const dst = frameScratch.subarray(ch * 576, ch * 576 + 576)
          dst.fill(0)
          const stats: HuffmanStats = { bigValuePairs: 0, count1Quads: 0, rzero: 0 }
          decodeHuffman(dst, reader, gr, scf, steps, entry.index, g, ch, header, stats, granuleStartPos)
          grStats.push({ gr, stats })
          const spectrumIndex = granules.length
          granules.push({
            frameIndex: entry.index,
            granule: g,
            channel: ch,
            values: new Float32Array(dst),
          })
          steps.push({
            type: 'mp3:granule',
            category: 'structure',
            bitStart: entry.byteStart * 8,
            bitEnd: entry.byteEnd * 8,
            frameIndex: entry.index,
            granule: g,
            channel: ch,
            spectrumIndex,
            bigValuePairs: stats.bigValuePairs,
            count1Quads: stats.count1Quads,
            rzero: stats.rzero,
            bands: bandEdges(gr.sfbtab),
            scalefactors: scf,
            description: `Granule ${g}, ch ${ch} decoded: ${stats.bigValuePairs} big-value pairs, ${stats.count1Quads} count1 quads, ${stats.rzero} zero lines`,
          })
        }
        // Stereo processing (per granule).
        if (header.intensityStereo && nch === 2) {
          const gr0 = grInfo[g]![0]!
          const top = intensityStereo(frameScratch, istPos[1]!, gr0, header, grInfo[g]![1]!.scalefacCompress)
          steps.push({
            type: 'mp3:stereo',
            category: 'structure',
            bitStart: entry.byteStart * 8,
            bitEnd: entry.byteEnd * 8,
            frameIndex: entry.index,
            granule: g,
            mode: 'intensity',
            topBand: top,
            description: `Granule ${g}: intensity stereo applied (top band ${top})`,
          })
        } else if (header.msStereo && nch === 2) {
          midsideStereo(frameScratch)
          steps.push({
            type: 'mp3:stereo',
            category: 'structure',
            bitStart: entry.byteStart * 8,
            bitEnd: entry.byteEnd * 8,
            frameIndex: entry.index,
            granule: g,
            mode: 'mid/side',
            description: `Granule ${g}: mid/side stereo unmatrixed`,
          })
        }
        // Reorder / antialias / IMDCT per channel.
        const collectOverlap = overlapRequest?.frameIndex === entry.index
        const preImdct = collectOverlap ? new Float32Array(576 * nch) : null
        const preOverlaps = collectOverlap
          ? state.mdctOverlap.map((o) => new Float32Array(o))
          : null
        const blockTypes: number[] = []
        const longBands: number[] = []
        const scratch2 = new Float32Array(576)
        for (let ch = 0; ch < nch; ch++) {
          const gr = grInfo[g]![ch]!
          // minimp3: n_long_bands <<= (HDR_GET_MY_SAMPLE_RATE == 2) —
          // that combined index is 2 exactly for MPEG 2.5 at 8 kHz
          // (sample-rate bits + 3×version bits), NOT 32 kHz.
          const nLongBands =
            (gr.mixedBlock ? 2 : 0) <<
            (header.version === 'MPEG2.5' && header.sampleRateHz === 8000 ? 1 : 0)
          let aaBands = 31
          if (gr.nShortSfb) {
            aaBands = nLongBands - 1
            const chOff = ch * 576
            reorder(frameScratch, chOff + nLongBands * 18, scratch2, gr.sfbtab, gr.nLongSfb)
          }
          antialias(frameScratch, ch * 576, aaBands)
          if (preImdct) {
            preImdct.set(frameScratch.subarray(ch * 576, ch * 576 + 576), ch * 576)
            blockTypes[ch] = gr.blockType
            longBands[ch] = nLongBands
          }
          imdctGranule(
            frameScratch,
            ch * 576,
            state.mdctOverlap[ch]!,
            0,
            gr.blockType,
            nLongBands,
          )
          changeSign(frameScratch, ch * 576)
        }
        const mixedImdct = collectOverlap ? new Float32Array(frameScratch) : null
        const qmfBefore = collectOverlap ? new Float32Array(state.qmfState) : null
        // Synthesis → PCM.
        synthGranule(state.qmfState, frameScratch, 18, nch, pcm, pcmOff, lins)
        if (collectOverlap && preImdct && preOverlaps && mixedImdct && qmfBefore) {
          // The current-only IMDCT: same spectra, no saved tail. The
          // difference is exactly the previous granule's overlap share
          // in the subband domain.
          const current = new Float32Array(preImdct)
          const zeroOverlaps = preOverlaps.map(() => new Float32Array(9 * 32))
          for (let ch = 0; ch < nch; ch++) {
            imdctGranule(
              current,
              ch * 576,
              zeroOverlaps[ch]!,
              0,
              blockTypes[ch]!,
              longBands[ch]!,
            )
            changeSign(current, ch * 576)
          }
          const currentImdct = new Float32Array(current)
          // The same current-only path through the SAME QMF history.
          // The integer PCM difference is the previous tail's exact
          // contribution to the samples the Audio tab paints.
          const currentPcm = new Int16Array(576 * nch)
          synthGranule(
            new Float32Array(qmfBefore),
            current,
            18,
            nch,
            currentPcm,
            0,
            new Float32Array(33 * 64),
          )
          for (let ch = 0; ch < nch; ch++) {
            const previous = new Float64Array(576)
            const pcmPrevious = new Float64Array(576)
            const pcmCurrent = new Float64Array(576)
            const pcmMixed = new Float64Array(576)
            for (let i = 0; i < 576; i++) {
              const value = mixedImdct[ch * 576 + i]! - currentImdct[ch * 576 + i]!
              previous[i] = Math.abs(value) < 1e-12 ? 0 : value
              pcmMixed[i] = pcm[pcmOff + i * nch + ch]!
              pcmCurrent[i] = currentPcm[i * nch + ch]!
              pcmPrevious[i] = pcmMixed[i]! - pcmCurrent[i]!
            }
            overlapRequest!.traces.push({
              frameIndex: entry.index,
              granule: g,
              channel: ch,
              blockType: blockTypes[ch]!,
              subbandSize: 18,
              subbandCount: 32,
              previous,
              current: new Float64Array(currentImdct.subarray(ch * 576, ch * 576 + 576)),
              mixed: new Float64Array(mixedImdct.subarray(ch * 576, ch * 576 + 576)),
              pcm: {
                previous: pcmPrevious,
                current: pcmCurrent,
                mixed: pcmMixed,
              },
            })
          }
        }
        steps.push({
          type: 'mp3:synthesis',
          category: 'structure',
          bitStart: entry.byteStart * 8,
          bitEnd: entry.byteEnd * 8,
          frameIndex: entry.index,
          samplesPerChannel: 576,
          channels: nch,
          pcm: pcm.subarray(pcmOff, pcmOff + 576 * nch),
          outputStart: pcmOff * 2,
          description: `Frame ${entry.index}, granule ${g}: IMDCT + polyphase synthesis → ${576 * nch} samples`,
        })
        pcmOff += 576 * nch
      }
    } catch (error) {
      steps.push(decodeErrorStep(entry, error, steps.length + stepsPrefix))
      success = false
      // The frame's remaining samples stay zero — emit them as output so
      // the step log and the PCM stream stay aligned.
      const remaining = header.frameSamples * nch - (pcmOff - framePcmStart)
      if (remaining > 0) {
        steps.push({
          type: 'mp3:synthesis',
          category: 'structure',
          bitStart: entry.byteStart * 8,
          bitEnd: entry.byteEnd * 8,
          frameIndex: entry.index,
          samplesPerChannel: remaining / nch,
          channels: nch,
          pcm: pcm.subarray(pcmOff, pcmOff + remaining),
          outputStart: pcmOff * 2,
          description: `Frame ${entry.index}: decode failed — ${remaining} samples of silence`,
        })
        pcmOff += remaining
      }
    }

    // --- save the reservoir (the tail of the main data) ---
    let pos = (reader.pos + 7) >> 3
    let remains = (reader.limit >> 3) - pos
    if (remains > 511) {
      pos += remains - 511
      remains = 511
    }
    const newReservoir: DataSegment[] = []
    if (remains > 0) {
      // Walk the segments collecting the tail [pos, limit).
      let skip = pos
      for (const seg of segments) {
        if (skip >= seg.length) {
          skip -= seg.length
          continue
        }
        newReservoir.push({
          fileStart: seg.fileStart + skip,
          length: seg.length - skip,
          frameIndex: seg.frameIndex,
        })
        skip = 0
      }
    }
    state.reservoir = newReservoir
    const reservoirStep = steps.find(
      (s) => s.type === 'mp3:reservoir' && s.frameIndex === entry.index,
    ) as Extract<DecodeStep, { type: 'mp3:reservoir' }> | undefined
    if (reservoirStep) reservoirStep.bytesStoredAfter = newReservoir.reduce((n, s) => n + s.length, 0)

    void success
  }

  return {
    model: {
      kind: 'mp3Segment',
      frameStart,
      frameCount: Math.min(frameCount, frames.length - frameStart),
      stepStart: stepsPrefix,
      stepEnd: stepsPrefix + steps.length,
      steps,
      pcm,
      spectra: granules,
      sampleRateHz,
      channels,
    },
    steps,
    output: pcm,
  }
}

// The side-info reader with steps, parameterized for the frame driver.
import {
  readSideInfo as readSideInfoCore,
  type GrInfo as GrInfoT,
} from './decode-mp3-core'

function readSideInfoSteps(
  reader: FrameReader,
  header: FrameHeader,
  steps: DecodeStep[],
  frameIndex: number,
): { gr: GrInfoT[][]; mainDataBegin: number } {
  return readSideInfoCore(reader, header, steps, frameIndex)
}

/** Scalefactor-band boundaries in line indices, from the sfb width
 *  table (0-terminated): [0, w0, w0+w1, …] up to 576. */
function bandEdges(sfb: readonly number[]): number[] {
  const edges: number[] = [0]
  let at = 0
  for (let i = 0; sfb[i] !== 0 && at < 576; i++) {
    at += sfb[i]!
    edges.push(at)
  }
  if (at < 576) edges.push(576)
  return edges
}

function decodeErrorStep(entry: FrameIndexEntry, error: unknown, index: number): DecodeStep {  const message = error instanceof Error ? error.message : String(error)
  return {
    type: 'decode:error',
    category: 'error',
    bitStart: entry.byteStart * 8,
    bitEnd: entry.byteEnd * 8,
    stage: `mp3 frame ${entry.index}`,
    message,
    description: `frame ${entry.index} decode error: ${message} (step ${index})`,
  }
}
