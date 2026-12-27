/** The VP9 video-scope model: one decoded frame plus the state and
 *  reference provenance the Image/Blocks/DCT/EC/Motion/Playback
 *  panels read. The decoder is independent of VP8's 16×16 model —
 *  VP9 blocks are leaves of the 64×64 partition tree on an 8×8 MI
 *  grid, and references live in eight slots with their own sizes. */
import type { DecodeStep } from '../steps'
import type { Vp9UncompressedHeader } from './uncompressed-header'
import type { Vp9FrameWalkResult, Vp9DecodedBlock, Vp9TileBuffer } from './block-walk'
import type { Vp9DecoderState, Vp9Planes, Vp9ReferenceSlot } from './state'
import { cropVp9Planes } from './state'

/** Display RGBA from tight YUV 4:2:0 planes (nearest chroma, BT.601
 *  studio range — the same conversion the other video panels use). */
export function vp9PlanesToRgba(
  planes: Vp9Planes,
  width: number,
  height: number,
): Uint8Array {
  const out = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const yv = planes.y[y * planes.width + x]!
      const uv = planes.u[(y >> 1) * ((planes.width + 1) >> 1) + (x >> 1)]!
      const vv = planes.v[(y >> 1) * ((planes.width + 1) >> 1) + (x >> 1)]!
      const c = yv - 16
      const d = uv - 128
      const e = vv - 128
      const r = (298 * c + 409 * e + 128) >> 8
      const g = (298 * c - 100 * d - 208 * e + 128) >> 8
      const b = (298 * c + 516 * d + 128) >> 8
      const o = (y * width + x) * 4
      out[o] = r < 0 ? 0 : r > 255 ? 255 : r
      out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g
      out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b
      out[o + 3] = 255
    }
  }
  return out
}

export interface Vp9ReferenceViews {
  /** LAST/GOLDEN/ALTREF resolved through the frame header's slots. */
  last: Vp9ReferenceSlot | null
  golden: Vp9ReferenceSlot | null
  altref: Vp9ReferenceSlot | null
  /** The slot indices the header named (0..7), for the UI labels. */
  indices: [number, number, number]
}

export interface Vp9VideoSampleModel {
  header: Vp9UncompressedHeader
  width: number
  height: number
  miRows: number
  miCols: number
  /** The visible, post-loop-filter picture. */
  planes: Vp9Planes
  /** The visible picture before the loop filter. */
  preFilterPlanes: Vp9Planes
  /** Final display pixels. */
  pixels: Uint8Array
  /** The complete walk (blocks, MI grid, tiles, counts); null for a
   *  show_existing_frame (there is no coded block data). */
  walk: Vp9FrameWalkResult | null
  /** All leaf blocks in decode order (the partition tree's output). */
  blocks: Vp9DecodedBlock[]
  /** The 8×8 MI grid (top-left entries repeat across their block). */
  miGrid: (Vp9DecodedBlock | null)[]
  tileBuffers: Vp9TileBuffer[]
  steps: DecodeStep[]
  /** References the frame predicted from (absent for keyframes). */
  references: Vp9ReferenceViews | null
  /** The state this frame decoded against (for lazy prediction
   *  views and EC replay). It is the pre-frame state — the decoder
   *  never mutates it, and the references it names are immutable. */
  decodeState: Vp9DecoderState
  /** The container bytes (EC token replay re-runs the walk). */
  bytes: Uint8Array
  /** This member's step range in the (possibly superframe-combined)
   *  timeline. */
  stepStart: number
  stepEnd: number
  /** For a superframe sample: every coded member's model, each with
   *  the SAME combined step array and its own stepStart/stepEnd. The
   *  panels switch to the member under the timeline cursor, so a
   *  hidden alt-ref's steps never borrow the visible member's blocks. */
  members?: Vp9VideoSampleModel[]
}

export function buildVp9VideoSampleModel(args: {
  header: Vp9UncompressedHeader
  walk: Vp9FrameWalkResult | null
  planes: Vp9Planes
  preFilterPlanes: Vp9Planes
  steps: DecodeStep[]
  decodeState: Vp9DecoderState
  bytes: Uint8Array
}): Vp9VideoSampleModel {
  const { header, walk, planes, preFilterPlanes, steps, decodeState, bytes } = args
  const ref = (i: number): Vp9ReferenceSlot | null =>
    decodeState.refs[header.refIndices[i]!] ?? null
  const isInter = !header.showExistingFrame && header.frameType === 'inter' && !header.intraOnly
  return {
    header,
    walk,
    width: header.width,
    height: header.height,
    miRows: (header.height + 7) >> 3,
    miCols: (header.width + 7) >> 3,
    planes,
    preFilterPlanes,
    pixels: vp9PlanesToRgba(planes, header.width, header.height),
    blocks: walk?.blocks ?? [],
    miGrid: walk?.miGrid ?? [],
    tileBuffers: walk?.tileBuffers ?? [],
    steps,
    references: isInter
      ? {
          last: ref(0),
          golden: ref(1),
          altref: ref(2),
          indices: [...header.refIndices],
        }
      : null,
    decodeState,
    bytes,
    stepStart: 0,
    stepEnd: steps.length,
  }
}

/** The member model under a combined-timeline step. Falls back to
 *  the sample itself for single-frame samples and out-of-range
 *  cursors. */
export function vp9ModelForStep(
  sample: Vp9VideoSampleModel,
  stepIndex: number,
): Vp9VideoSampleModel {
  const members = sample.members
  if (!members || members.length === 0) return sample
  for (const member of members) {
    if (stepIndex >= member.stepStart && stepIndex < member.stepEnd) return member
  }
  return sample
}

/** Crop a reference slot's (possibly padded) planes for display. */
export function vp9ReferenceDisplayPlanes(slot: Vp9ReferenceSlot): Vp9Planes {
  return cropVp9Planes(slot.planes, slot.width, slot.height)
}

/** A superframe member's step indices are local to that member. When
 *  a container block's frames are concatenated into one timeline, the
 *  member's block/token indices must move by its byte-in-steps offset
 *  and its step array becomes the combined one. The block objects are
 *  cloned (the walk's MI grid is remapped to the clones) so the
 *  panels see one coherent index space. */
export function offsetVp9SampleModel(
  model: Vp9VideoSampleModel,
  offset: number,
  steps: DecodeStep[],
): Vp9VideoSampleModel {
  const stepEnd = offset + model.steps.length
  if (offset === 0) return { ...model, steps, stepStart: 0, stepEnd }
  const remap = new Map<Vp9DecodedBlock, Vp9DecodedBlock>()
  const blocks = model.blocks.map((block) => {
    const cloned: Vp9DecodedBlock = {
      ...block,
      modeStepIndex: block.modeStepIndex + offset,
      tokenStepIndex: block.tokenStepIndex + offset,
    }
    remap.set(block, cloned)
    return cloned
  })
  const miGrid = model.miGrid.map((block) => (block ? remap.get(block) ?? null : null))
  const walk = model.walk
    ? {
        ...model.walk,
        blocks,
        miGrid,
        steps,
      }
    : null
  return { ...model, walk, blocks, miGrid, steps, stepStart: offset, stepEnd }
}

/** Resolve the frame model, a superframe member pin, and the clamped
 *  step cursor that the VP9 panels share (Image, Macroblocks, DCT, EC,
 *  Motion). Auto follows the member under the timeline cursor; a pinned
 *  member keeps its own model and clamps the cursor to its step range so
 *  the panel shows that member's decode, never a preview state. */
export function resolveVp9PanelFrame(
  sample: Vp9VideoSampleModel,
  stepIndex: number,
  memberPin: number | null,
): { model: Vp9VideoSampleModel; cursor: number; pinned: boolean } {
  if (memberPin !== null) {
    const member = sample.members?.[memberPin]
    if (member) {
      const cursor = Math.min(
        Math.max(stepIndex, member.stepStart),
        Math.max(member.stepStart, member.stepEnd - 1),
      )
      return { model: member, cursor, pinned: true }
    }
  }
  return { model: vp9ModelForStep(sample, stepIndex), cursor: stepIndex, pinned: false }
}
