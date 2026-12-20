/**
 * Mp4FileModel: the container (box tree + tracks + samples), parsed
 * eagerly with field-level steps. The video track's samples decode
 * lazily through the AVC decoder (later stages); the avcC record
 * (SPS/PPS + the NAL length size) is carried for it.
 */
import type { DecodeStep } from '../steps'
import { decodeMp4Steps, type Mp4BoxNode, type Mp4Container, type Mp4Sample, type Mp4Track } from './decode-mp4'
import { splitNals, nalStep } from '../avc/nal'
import { parseSlice } from '../avc/slice'
import type { AvcMb } from '../avc/mb-layer'
import { reconstructIFrame, type AvcDecodedFrame, type AvcMbModes, type AvcSliceMbs } from '../avc/reconstruct'

export interface Mp4FileModel {
  kind: 'mp4'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  brand: string
  /** Movie duration, in seconds. */
  durationSec: number
  boxes: Mp4BoxNode[]
  tracks: Mp4Track[]
  /** The first AVC video track (the decode target), if any. */
  videoTrack: Mp4Track | null
  error?: string
}

export function decodeMp4(bytes: Uint8Array, fileName: string): Mp4FileModel {
  const steps: DecodeStep[] = []
  let container: Mp4Container | null = null
  let globalError: string | undefined
  try {
    const gen = decodeMp4Steps(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    container = next.value
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'mp4 container',
      message: globalError,
      description: `MP4 decode error: ${globalError}`,
    })
  }

  const videoTrack =
    container?.tracks.find((t) => t.handler === 'vide' && t.sampleType === 'avc1') ?? null

  // The box nodes' step indices: the mp4:box steps were emitted in the
  // same pre-order as the tree — walk both together.
  if (container) {
    let i = 0
    const queue: Mp4BoxNode[] = [...container.boxes]
    const byDepth: Mp4BoxNode[][] = []
    while (queue.length) {
      byDepth.push([...queue])
      const next: Mp4BoxNode[] = []
      for (const n of queue) for (const c of n.children ?? []) next.push(c)
      queue.length = 0
      queue.push(...next)
    }
    void byDepth
    // Simplest correct approach: re-walk the steps in order; each
    // mp4:box step claims the next node from a pre-order queue.
    const preorder: Mp4BoxNode[] = []
    const build = (nodes: Mp4BoxNode[]): void => {
      for (const n of nodes) {
        preorder.push(n)
        if (n.children) build(n.children)
      }
    }
    build(container.boxes)
    for (const step of steps) {
      if (step.type === 'mp4:box') {
        const node = preorder[i]
        if (node) node.stepIndex = steps.indexOf(step)
        i++
      }
    }
  }

  return {
    kind: 'mp4',
    fileName,
    fileSize: bytes.length,
    steps,
    brand: container?.brand ?? '',
    durationSec: container && container.timescale > 0 ? container.duration / container.timescale : 0,
    boxes: container?.boxes ?? [],
    tracks: container?.tracks ?? [],
    videoTrack,
    error: globalError,
  }
}

/** The decoded-frame side of an open AVC sample: the reconstructed
 *  (pre-deblocking) picture plus the MB-row records the Image tab
 *  reveals by. */
export interface AvcFrameModel {
  kind: 'avcFrame'
  /** The display (cropped) size in pixels. */
  width: number
  height: number
  frame: AvcDecodedFrame
  /** After the deblocking filter — the final picture. */
  frameFiltered: AvcDecodedFrame
  /** What the intra modes predict with zero residuals (the Image
   *  tab's prediction pipeline view). */
  prediction: AvcDecodedFrame
  /** The dequantized, inverse-transformed residual signal — the
   *  signed delta the transform coding carried (the residual view). */
  residual: { y: Int16Array; cb: Int16Array; cr: Int16Array }
  /** Per-MB derived prediction structure (the Macroblocks tab). */
  modes: AvcMbModes[]
/** The macroblock steps, in decode order — the Macroblocks tab's fill
   *  extent and click-to-jump targets. */
  mbSteps: { mbIndex: number; stepIndex: number }[]
  /** The macroblock records (merged across slices, raster order) —
   *  their residual blocks' coefficient arrays feed the DCT tab. */
  mbs: AvcMb[]
  /** One record per macroblock row: the timeline step index at which
   *  the row's macroblocks are all constructed. */
  rows: { mbRow: number; stepIndex: number }[]
  /** The sample's index (which frame of the video this is). */
  sampleIndex: number
  /** The slice's entropy coder — which codes-tab view this frame
   *  gets (the codes tab dispatches on it). */
  entropy: 'cavlc' | 'cabac'
  /** CABAC only: the slice QP the contexts were initialized at (the
   *  Contexts tab's starting grid derives from it). */
  cabacSliceQp?: number
}

/** Open (decode) a video sample — its NAL units listed, the I-slice
 *  parsed field by field, the macroblocks walked, and the frame
 *  RECONSTRUCTED (pre-deblocking): the steps plus the decoded-frame
 *  model the Image tab paints row by row. */
export function openAvcSample(
  container: Mp4FileModel,
  bytes: Uint8Array,
  sampleIndex: number,
): { steps: DecodeStep[]; frame: AvcFrameModel } {
  const track = container.videoTrack
  if (!track?.avcC) throw new Error('no AVC video track to open samples of')
  const sample = track.samples[sampleIndex]
  if (!sample) throw new Error(`sample ${sampleIndex} does not exist (${track.samples.length} samples)`)
  if (!sample.sync) {
    throw new Error(
      `sample ${sampleIndex + 1} is not a sync sample — inter (P/B) frames are the inter-prediction epic`,
    )
  }
  const steps: DecodeStep[] = []
  const lengthSize = track.avcC.lengthSizeMinusOne + 1
  const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, lengthSize)
  if (nals.length === 0) throw new Error(`sample ${sampleIndex + 1} contains no NAL units`)
  const sps = track.avcC.parsedSps[0]!
  const pps = track.avcC.parsedPps[0]!
  const slices: AvcSliceMbs[] = []
  for (const nal of nals) {
    steps.push(
      nalStep(
        nal,
        `video sample ${sampleIndex + 1} of ${track.samples.length} — ${nal.type === 5 ? 'the keyframe (IDR)' : 'a slice'}`,
        lengthSize,
      ),
    )
    if (nal.type === 5 || nal.type === 1) {
      const gen = parseSlice(bytes, nal, sps, pps)
      let r = gen.next()
      while (!r.done) {
        steps.push(r.value)
        r = gen.next()
      }
      slices.push({ qpDelta: r.value.qpDelta, mbs: r.value.mbs })
    }
  }

  // ---- The reconstruction (S4): the frame as constructed prior to
  //  the deblocking filter, plus one step per macroblock row placed
  //  right after the row's last VLC code — the Image tab reveals the
  //  rows with the timeline cursor.
  const { frame: framePre, frameFiltered, prediction, residual, modes, derivations } = reconstructIFrame(
    slices,
    sps.picWidthInMbs,
    sps.picHeightInMapUnits,
    pps,
    sps,
  )

  // ---- The intra-mode codes' honest meanings: the derivation (the
  //  neighbors, the predicted min, the skip arithmetic) is captured
  //  where the reconstruction actually derives the mode — merge it
  //  into the avc:mb steps' code records now.
  for (const s of steps) {
    if (s.type !== 'avc:mb') continue
    for (const c of s.codes) {
      const m4 = /^intra4x4_pred_mode\[(\d+)\]$/.exec(c.field)
      const m8 = /^intra8x8_pred_mode\[(\d+)\]$/.exec(c.field)
      const key = m4 ? `${s.mbIndex}:4:${m4[1]}` : m8 ? `${s.mbIndex}:8:${m8[1]}` : null
      if (key === null) continue
      const d = derivations.get(key)
      if (!d) continue
      c.derivation = d
      const total = m4 ? 9 : 34
      c.meaning =
        d.rem < 0
          ? `the flag alone — uses the predicted mode, min(A,B) = ${d.pred}`
          : `rem ${d.rem} → mode ${d.mode} of ${total} (the ${d.rem}-th of the ${total - 1} that aren't the predicted ${d.pred})`
    }
  }
  // For each MB row: the LAST avc:mb of the row, then the end of its
  // VLC children. Insert from the last row backwards so earlier
  // insertions don't shift positions.
  for (let mbRow = sps.picHeightInMapUnits - 1; mbRow >= 0; mbRow--) {
    let last = -1
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i]!
      if (s.type === 'avc:mb' && s.mbRow === mbRow) {
        last = i
        break
      }
      if (s.type === 'avc:mb' && s.mbRow < mbRow) break
    }
    if (last < 0) continue
    let end = last + 1
    while (end < steps.length && (steps[end]!.type === 'avc:cavlc' || steps[end]!.type === 'avc:cabac')) end++
    steps.splice(end, 0, {
      type: 'avc:row',
      category: 'avc',
      bitStart: steps[last]!.bitStart,
      bitEnd: steps[end - 1]!.bitEnd,
      mbRow,
      filter: false,
      description:
        `Macroblock row ${mbRow} reconstructed — its ${sps.picWidthInMbs} macroblocks are predicted, transformed, and summed; ` +
        'the row appears on the Image tab here (the deblocking filter runs after the whole picture is constructed)',
    })
  }

  // The rows' completion step indices (their own avc:row steps).
  const rows: { mbRow: number; stepIndex: number }[] = []
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.type === 'avc:row') rows.push({ mbRow: s.mbRow, stepIndex: i })
  }
  // The macroblock steps, in decode order.
  const mbSteps: { mbIndex: number; stepIndex: number }[] = []
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.type === 'avc:mb') mbSteps.push({ mbIndex: s.mbIndex, stepIndex: i })
  }

  return {
    steps,
    frame: {
      kind: 'avcFrame',
      width: sps.picWidthInMbs * 16 - sps.frameCropLeft - sps.frameCropRight,
      height: sps.picHeightInMapUnits * 16 - sps.frameCropTop - sps.frameCropBottom,
      frame: framePre,
      frameFiltered,
      prediction,
      residual,
      modes,
      mbSteps,
      mbs: slices.flatMap((s) => s.mbs).sort((a, b) => a.mbIndex - b.mbIndex),
      rows,
      sampleIndex,
      entropy: pps.entropyCodingMode === 1 ? 'cabac' : 'cavlc',
      cabacSliceQp:
        pps.entropyCodingMode === 1
          ? Math.min(51, Math.max(0, pps.picInitQpMinus26 + 26 + slices[0]!.qpDelta))
          : undefined,
    },
  }
}

/** The track's samples, for the sidebar's list. */
export function trackSamples(track: Mp4Track): Mp4Sample[] {
  return track.samples
}
