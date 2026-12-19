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

/** Open (decode) a video sample — its NAL units listed, the I-slice's
 *  header parsed field by field. The sample's steps splice after the
 *  container's (the GIF/WebP-anim scope pattern); the macroblock
 *  layer is the next stage and says so at the walk's end. */
export function openAvcSample(
  container: Mp4FileModel,
  bytes: Uint8Array,
  sampleIndex: number,
): DecodeStep[] {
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
  for (const nal of nals) {
    steps.push(
      nalStep(
        nal,
        `video sample ${sampleIndex + 1} of ${track.samples.length} — ${nal.type === 5 ? 'the keyframe (IDR)' : 'a slice'}`,
        lengthSize,
      ),
    )
    if (nal.type === 5 || nal.type === 1) {
      for (const step of parseSlice(bytes, nal, sps, pps)) {
        steps.push(step)
      }
    }
  }
  return steps
}

/** The track's samples, for the sidebar's list. */
export function trackSamples(track: Mp4Track): Mp4Sample[] {
  return track.samples
}
