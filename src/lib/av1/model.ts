/** The decoded AV1 sample the panels consume. This module lives in
 *  the decoder chunk (the codec entry builds it); panels import only
 *  its TYPES and use the pixels/planes it already carries. */
import type { DecodeStep } from '../steps'
import type { Av1FrameHeader } from './frame-header'
import type { Av1ColorConfig, Av1SequenceHeader } from './sequence-header'
import type { Av1DecoderState } from './reference'
import type {
  Av1BlockInfo,
  Av1IntraFrame,
  Av1ReferenceView,
  Av1UiCapture,
  Av1TileGroupInput,
} from './frame-decoder'

export interface Av1VideoSampleModel {
  header: Av1FrameHeader
  width: number
  height: number
  /** Visible 8-bit planes (cropped to the frame, tight strides). */
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
  /** Sequence color metadata; the UI chunk converts the YUV planes
   *  to display RGBA from it (that conversion is not decoder work). */
  color: Av1ColorConfig
  blocks: Av1BlockInfo[]
  steps: DecodeStep[]
  stepStart: number
  stepEnd: number
  sampleIndex: number
  sbSize: number
  /** Extra stage planes captured for UI opens. */
  ui?: Av1UiCapture
  /** The reference slots this frame predicted from (pre-refresh). */
  references?: Av1ReferenceView[]
  /** For a temporal unit: every coded frame's model. Each member has
   *  the SAME combined step array and its own stepStart/stepEnd. */
  members?: Av1VideoSampleModel[]
  /** The timeline step of a trailing show-existing display event, when
   *  the top-level model is the displayed source picture. */
  displayStep?: number
  /** For a show-existing source from another sample: the source
   *  decode's step range inside the combined timeline. */
  sourceStepStart?: number
  sourceStepEnd?: number
  /** Temporal-unit member ordinal (for member chips). */
  memberOrdinal?: number
  /** The source picture a show-existing display event presents. */
  displaySourceSample?: number
  displaySourceFrame?: number
  /** Replay inputs for the EC tab's on-demand full-CDF trace. */
  decodeState?: Av1DecoderState
  bytes?: Uint8Array
  payloadStart?: number
  payloadEnd?: number
  sequence?: Av1SequenceHeader
  /** Separate OBU_TILE_GROUP payloads for a frame-header OBU. */
  tileGroups?: Av1TileGroupInput[]
}

export function buildAv1VideoSampleModel(
  frame: Av1IntraFrame,
  sampleIndex: number,
  sbSize: number,
  color: Av1ColorConfig,
  referenceSources: ({ sample: number; frame: number } | null)[] = [],
  replay?: {
    bytes: Uint8Array
    decodeState: Av1DecoderState
    payloadStart: number
    payloadEnd: number
    sequence: Av1SequenceHeader
    tileGroups?: Av1TileGroupInput[]
  },
): Av1VideoSampleModel {
  const references = frame.ui?.references.map((ref) => {
    const source = referenceSources[ref.slot]
    return source
      ? { ...ref, sourceSample: source.sample, sourceFrame: source.frame }
      : ref
  })
  return {
    header: frame.header,
    width: frame.width,
    height: frame.height,
    y: frame.y,
    // Monochrome has no chroma samples; expose empty planes rather
    // than the decoder's dummy allocation.
    u: color.monoChrome ? new Uint8Array(0) : frame.u,
    v: color.monoChrome ? new Uint8Array(0) : frame.v,
    color,
    blocks: frame.blocks,
    steps: frame.steps,
    stepStart: 0,
    stepEnd: frame.steps.length,
    sampleIndex,
    sbSize,
    ui: frame.ui,
    references,
    decodeState: replay?.decodeState,
    bytes: replay?.bytes,
    payloadStart: replay?.payloadStart,
    payloadEnd: replay?.payloadEnd,
    sequence: replay?.sequence,
    tileGroups: replay?.tileGroups,
  }
}

/** Shift a member's block/token step indices into a combined temporal
 *  unit timeline. The member's own planes/blocks stay intact. */
export function offsetAv1SampleModel(
  model: Av1VideoSampleModel,
  offset: number,
  steps: DecodeStep[],
): Av1VideoSampleModel {
  const stepEnd = offset + model.steps.length
  if (offset === 0) return { ...model, steps, stepStart: 0, stepEnd }
  const blocks = model.blocks.map((block) => ({
    ...block,
    stepIndex: block.stepIndex + offset,
  }))
  return { ...model, blocks, steps, stepStart: offset, stepEnd }
}

/** The member whose steps contain the cursor; the top-level display
 *  model is the fallback (including a trailing show-existing event). */
export function av1ModelForStep(
  sample: Av1VideoSampleModel,
  stepIndex: number,
): Av1VideoSampleModel {
  const members = sample.members
  if (!members || members.length === 0) return sample
  if (sample.displayStep === stepIndex) return sample
  for (const member of members) {
    if (stepIndex >= member.stepStart && stepIndex < member.stepEnd) return member
  }
  return sample
}

/** Resolve the frame model, the temporal-member pin and a cursor
 *  clamped into that member's step range. Auto follows the member under
 *  the timeline cursor; a pin keeps its own decode. */
export function resolveAv1PanelFrame(
  sample: Av1VideoSampleModel,
  stepIndex: number,
  memberPin: number | null,
): { model: Av1VideoSampleModel; cursor: number; pinned: boolean } {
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
  return { model: av1ModelForStep(sample, stepIndex), cursor: stepIndex, pinned: false }
}
