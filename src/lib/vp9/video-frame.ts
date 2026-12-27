/** VP9 frame-level decode: uncompressed header → compressed header →
 *  tile/block walk → reconstruction → loop filter → decoder-state
 *  update. The caller owns the byte range of one coded VP9 frame
 *  (a WebM block or a superframe member); this module threads the
 *  reference slots, frame contexts and last-frame metadata.
 */
import type { DecodeStep } from '../steps'
import {
  readVp9UncompressedHeader,
  type Vp9UncompressedHeader,
} from './uncompressed-header'
import {
  readVp9CompressedHeader,
  type Vp9CompressedHeader,
} from './compressed-header'
import {
  walkVp9Frame,
  type Vp9DecodedBlock,
  type Vp9FrameWalkResult,
} from './block-walk'
import { reconstructVp9Frame } from './reconstruct'
import { loopFilterVp9Frame } from './loop-filter'
import { adaptVp9FrameContext } from './counts'
import {
  cloneVp9FrameContext,
  copyPlanes,
  cropVp9Planes,
  defaultVp9FrameContext,
  type Vp9DecoderState,
  type Vp9Planes,
  type Vp9PrevMvRef,
  type Vp9ReferenceSlot,
} from './state'
import { createVp9PaddedPlanes } from './predict'
import { buildVp9VideoSampleModel, offsetVp9SampleModel, type Vp9VideoSampleModel } from './model'
import { emptyVp9DecoderState } from './state'

export interface Vp9VideoFrameOptions {
  bytes: Uint8Array
  frameStart: number
  frameEnd: number
  state: Vp9DecoderState
  sampleIndex: number | null
}

export interface Vp9VideoFrameResult {
  header: Vp9UncompressedHeader
  compressed: Vp9CompressedHeader | null
  walk: Vp9FrameWalkResult | null
  /** The frame to display (post loop filter, or the referenced slot
   *  for show_existing_frame). */
  planes: Vp9Planes
  /** Reconstruction before the loop filter (the Image tab's
   *  pre-filter view); null for show_existing. */
  preFilterPlanes: Vp9Planes | null
  /** Header + compressed-header + tile/block steps, in decode order. */
  steps: DecodeStep[]
  /** The decoded view the VP9 panels consume (references, blocks,
   *  planes, steps). */
  sample: Vp9VideoSampleModel
  /** State for the next coded frame. */
  state: Vp9DecoderState
  showExisting: boolean
}

function makeSlot(
  header: Vp9UncompressedHeader,
  planes: Vp9Planes,
  segmentMap: Uint8Array,
  sampleIndex: number | null,
): Vp9ReferenceSlot {
  return {
    width: header.width,
    height: header.height,
    miRows: (header.height + 7) >> 3,
    miCols: (header.width + 7) >> 3,
    planes,
    segmentMap,
    sampleIndex,
    frameContextIdx: header.frameContextIdx,
  }
}

function prevMvRefs(walk: Vp9FrameWalkResult): Vp9PrevMvRef[] {
  return walk.miGrid.map((block) =>
    block
      ? {
          refFrame: [block.refFrame, block.refFrame2 ?? -1],
          mv: [{ ...block.mv }, { ...(block.mv2 ?? block.mv) }],
        }
      : {
          refFrame: [-1, -1],
          mv: [{ row: 0, col: 0 }, { row: 0, col: 0 }],
        },
  )
}

/** Apply the state resets vp9_setup_past_independence performs for
 *  keyframes, intra-only and error-resilient frames. The header
 *  parser has already used the same reset for its loop-filter and
 *  frame-context-index fields; this prepares the context slots the
 *  compressed header and the rest of the frame will use. */
function prepareVp9FrameState(
  state: Vp9DecoderState,
  header: Vp9UncompressedHeader,
): Vp9DecoderState {
  const pastIndependent =
    header.frameType === 'key' || header.intraOnly || header.errorResilient
  if (!pastIndependent) return state
  const next: Vp9DecoderState = {
    ...state,
    frameContexts: state.frameContexts.map(cloneVp9FrameContext),
    refs: [...state.refs],
    lf: {
      refDeltas: [1, 0, -1, -1],
      modeDeltas: [0, 0, 0, 0],
      filterLevel: state.lf.filterLevel,
    },
    refSignBias: [0, 0, 0],
    frameContextIdx: 0,
    segmentation: {
      featureData: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
      featureMask: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
      absDelta: false,
      treeProbs: [...state.segmentation.treeProbs],
      predProbs: [...state.segmentation.predProbs],
      temporalUpdate: state.segmentation.temporalUpdate,
    },
    lastSegmentMap: state.lastSegmentMap
      ? new Uint8Array(state.lastSegmentMap.length)
      : null,
  }
  if (
    header.frameType === 'key' ||
    header.errorResilient ||
    header.resetFrameContext === 3
  ) {
    next.frameContexts = Array.from({ length: 4 }, () => defaultVp9FrameContext())
  } else if (header.resetFrameContext === 2) {
    next.frameContexts[header.frameContextIdx] = defaultVp9FrameContext()
  }
  return next
}

function usePrevFrameMvsFor(
  state: Vp9DecoderState,
  header: Vp9UncompressedHeader,
): boolean {
  return (
    !header.errorResilient &&
    header.width === state.lastWidth &&
    header.height === state.lastHeight &&
    !state.lastIntraOnly &&
    state.lastShowFrame &&
    state.lastFrameType !== 'key'
  )
}

export function decodeVp9VideoFrame(
  options: Vp9VideoFrameOptions,
): Vp9VideoFrameResult {
  const { bytes, frameStart, frameEnd, state, sampleIndex } = options
  const parsed = readVp9UncompressedHeader(bytes, frameStart, frameEnd, state)
  const header = parsed.header
  const headerSteps = parsed.steps

  if (header.showExistingFrame) {
    const slot = state.refs[header.showExistingIndex]
    if (!slot) {
      throw new Error(
        `VP9 show_existing_frame references empty slot ${header.showExistingIndex}`,
      )
    }
    const shownPlanes = cropVp9Planes(slot.planes, slot.width, slot.height)
    const shownHeader = { ...header, width: slot.width, height: slot.height }
    const nextState = {
      ...state,
      width: slot.width,
      height: slot.height,
      renderWidth: header.renderWidth,
      renderHeight: header.renderHeight,
    }
    const sample = buildVp9VideoSampleModel({
      header: shownHeader,
      walk: null,
      planes: shownPlanes,
      preFilterPlanes: shownPlanes,
      steps: headerSteps,
      decodeState: state,
      bytes,
    })
    return {
      header: shownHeader,
      compressed: null,
      walk: null,
      planes: shownPlanes,
      preFilterPlanes: null,
      steps: headerSteps,
      sample,
      state: nextState,
      showExisting: true,
    }
  }

  const prepared = prepareVp9FrameState(state, header)
  const preContext = prepared.frameContexts[header.frameContextIdx]!
  const compressed = readVp9CompressedHeader(bytes, header, preContext)
  const frameState: Vp9DecoderState = {
    ...prepared,
    usePrevFrameMvs: usePrevFrameMvsFor(state, header),
  }
  const walk = walkVp9Frame({
    bytes,
    header,
    compressed,
    frameContext: compressed.frameContext,
    state: frameState,
    frameType: header.frameType,
    sampleIndex,
  })
  const padded = createVp9PaddedPlanes(header.width, header.height)
  const preFilterPadded = reconstructVp9Frame(header, walk, frameState, padded)
  const filteredPadded =
    header.loopFilter.filterLevel === 0
      ? preFilterPadded
      : loopFilterVp9Frame(copyPlanes(preFilterPadded), header, walk)
  const preFilterPlanes = cropVp9Planes(preFilterPadded, header.width, header.height)
  const planes = cropVp9Planes(filteredPadded, header.width, header.height)

  const next: Vp9DecoderState = {
    ...prepared,
    width: header.width,
    height: header.height,
    miRows: (header.height + 7) >> 3,
    miCols: (header.width + 7) >> 3,
    renderWidth: header.renderWidth,
    renderHeight: header.renderHeight,
    frameContexts: prepared.frameContexts.map(cloneVp9FrameContext),
    refs: [...prepared.refs],
    frameContextIdx: header.frameContextIdx,
    refSignBias: [...header.refSignBias],
    lf: {
      refDeltas: [...header.loopFilter.refDeltas],
      modeDeltas: [...header.loopFilter.modeDeltas],
      filterLevel: header.loopFilter.filterLevel,
    },
    segmentation: {
      featureData: header.segmentation.featureData.map((r) => [...r]),
      featureMask: header.segmentation.featureMask.map((r) => [...r]),
      absDelta: header.segmentation.absDelta,
      treeProbs: [...header.segmentation.treeProbs],
      predProbs: [...header.segmentation.predProbs],
      temporalUpdate: header.segmentation.temporalUpdate,
    },
    lastFrameType: header.frameType,
    lastIntraOnly: header.intraOnly,
    lastLossless: header.quant.lossless,
    lastShowFrame: header.showFrame,
    lastWidth: header.width,
    lastHeight: header.height,
    prevFrameMvs: prevMvRefs(walk),
  }

  if (header.refreshFrameContext) {
    next.frameContexts[header.frameContextIdx] =
      !header.errorResilient && !header.frameParallelDecodingMode
        ? adaptVp9FrameContext(compressed.frameContext, preContext, walk.counts, {
            frameType: header.frameType,
            intraOnly: header.intraOnly,
            lastFrameType: state.lastFrameType,
            interpolationFilter: header.interpolationFilter,
            txMode: compressed.txMode,
            allowHighPrecisionMv: header.allowHighPrecisionMv,
          })
        : compressed.frameContext
  }
  if (header.segmentation.enabled) next.lastSegmentMap = walk.segmentMap
  for (let i = 0; i < 8; i++) {
    if (header.refreshFrameFlags & (1 << i)) {
      next.refs[i] = makeSlot(header, filteredPadded, walk.segmentMap, sampleIndex)
    }
  }

  const allSteps = [...headerSteps, ...compressed.steps, ...walk.steps]
  // The walk's step indices are local to its own array; the timeline
  // is header + compressed header + walk. Shift the block/token
  // indices into that combined space so the panels and the EC replay
  // address the steps the user actually sees.
  const prefix = headerSteps.length + compressed.steps.length
  const remap = new Map<Vp9DecodedBlock, Vp9DecodedBlock>()
  const blocks = walk.blocks.map((block) => {
    const shifted: Vp9DecodedBlock = {
      ...block,
      modeStepIndex: block.modeStepIndex + prefix,
      tokenStepIndex: block.tokenStepIndex + prefix,
    }
    remap.set(block, shifted)
    return shifted
  })
  const sampleWalk = {
    ...walk,
    blocks,
    miGrid: walk.miGrid.map((block) => (block ? remap.get(block) ?? null : null)),
  }
  const sample = buildVp9VideoSampleModel({
    header,
    walk: sampleWalk,
    planes,
    preFilterPlanes,
    steps: allSteps,
    decodeState: frameState,
    bytes,
  })
  return {
    header,
    compressed,
    walk,
    planes,
    preFilterPlanes,
    steps: allSteps,
    sample,
    state: next,
    showExisting: false,
  }
}
export interface Vp9VideoSampleDecodeResult {
  steps: DecodeStep[]
  sample: Vp9VideoSampleModel
  state: Vp9DecoderState
}

/** Decode every coded frame a container sample carries (a superframe's
 *  members, or the block itself) in order, threading state and
 *  concatenating the step timelines. The sample model is the last
 *  DISPLAYED member; a reference-only sample still gets its last
 *  coded member's model so its steps stay inspectable. */
export function decodeVp9SampleFrames(
  bytes: Uint8Array,
  ranges: { start: number; end: number }[],
  initialState: Vp9DecoderState | undefined,
  sampleIndex: number,
): Vp9VideoSampleDecodeResult {
  let state = initialState
  let steps: DecodeStep[] = []
  let last: Vp9VideoFrameResult | null = null
  const memberModels: Vp9VideoSampleModel[] = []
  let displayIndex = -1
  for (const range of ranges) {
    const decoded = decodeVp9VideoFrame({
      bytes,
      frameStart: range.start,
      frameEnd: range.end,
      state: state ?? emptyVp9DecoderState(),
      sampleIndex,
    })
    const offset = steps.length
    const member = offsetVp9SampleModel(decoded.sample, offset, [])
    memberModels.push(member)
    steps = steps.concat(decoded.steps)
    last = decoded
    if (decoded.header.showFrame) displayIndex = memberModels.length - 1
    state = decoded.state
  }
  if (!last) throw new Error('VP9 sample carries no coded frames')
  const members = memberModels.map((member) => ({ ...member, steps }))
  const chosen = members[displayIndex >= 0 ? displayIndex : members.length - 1]!
  if (members.length > 1) chosen.members = members
  return {
    steps,
    sample: chosen,
    state: state ?? emptyVp9DecoderState(),
  }
}

