/**
 * The AV1 decoder chunk's entry point. Core code reaches this module
 * only through the dynamic import in `src/formats/lazy-codecs.ts`;
 * the container parsers use the tiny core-safe `config.ts`, `obu.ts`,
 * `peek.ts` and `sequence-header.ts` and never pull the decoder into
 * the startup bundle.
 */
import { MsbBitReader } from '../msb-bit-reader'
import { AV1_OBU, walkAv1Obus, type Av1Obu } from './obu'
import { findAv1SequenceHeader, parseAv1SequenceHeader, type Av1SequenceHeader } from './sequence-header'
import { decodeAv1FrameWithState, type Av1TileGroupInput } from './frame-decoder'
import { createAv1DecoderState, type Av1DecoderState } from './reference'
import { buildAv1VideoSampleModel, offsetAv1SampleModel, type Av1VideoSampleModel } from './model'
import type { Av1FrameKind } from './peek'
import type { DecodeStep } from '../steps'

export type { Av1VideoSampleModel } from './model'
export { offsetAv1SampleModel } from './model'
export type { Av1IntraFrame, Av1BlockInfo } from './frame-decoder'

export interface Av1SampleRef {
  byteStart: number
  size: number
  frameType?: Av1FrameKind
  showExisting?: boolean
  showExistingIndex?: number
  /** Internal AVIF auxiliary-alpha path: this sample is a monochrome
   *  alpha plane (the container already identified it). */
  allowMonochrome?: boolean
}

function sequenceForSample(
  bytes: Uint8Array,
  start: number,
  end: number,
  sequence: Av1SequenceHeader | null,
  obus: ReturnType<typeof walkAv1Obus>,
): Av1SequenceHeader {
  // An in-band sequence header before the frame wins over the
  // container's copy (the peek uses the same rule).
  let seq = sequence
  for (const obu of obus) {
    if (obu.type === AV1_OBU.FRAME || obu.type === AV1_OBU.FRAME_HEADER) break
    if (obu.type !== AV1_OBU.SEQUENCE_HEADER) continue
    const parsed = findAv1SequenceHeader(bytes, obu.headerStart, obu.payloadEnd)
    if (parsed) seq = parsed.header
  }
  if (!seq) {
    const found = findAv1SequenceHeader(bytes, start, end)
    if (!found) {
      throw new Error('AV1 sample has no sequence header (config OBUs and sample OBUs both lack one)')
    }
    seq = found.header
  }
  return seq
}

/** Read the show_existing slot from a frame-header OBU. Returns null
 *  when the OBU is a normal (non-show-existing) frame header. */
function showExistingSlotForObu(
  bytes: Uint8Array,
  obu: { payloadStart: number; payloadEnd: number },
): number | null {
  try {
    const reader = new MsbBitReader(
      bytes,
      obu.payloadStart,
      obu.payloadEnd,
      'AV1 frame header',
    )
    if (reader.readBit() !== 1) return null
    return reader.readBits(3)
  } catch {
    return null
  }
}

type Av1SampleEvent =
  | { kind: 'sequence'; obu: Av1Obu }
  | {
      kind: 'frame'
      /** Frame payload start: the OBU_FRAME payload, or the separate
       *  frame-header OBU payload when tile groups are separate. */
      start: number
      end: number
      /** Present for OBU_FRAME_HEADER + OBU_TILE_GROUP framing. */
      tileGroups?: Av1TileGroupInput[]
    }
  | { kind: 'show'; slot: number; obu: Av1Obu }
  | { kind: 'unsupported'; obu: Av1Obu }

/** Walk a sample's picture structure. A normal OBU_FRAME carries its
 *  own header and implicit tile group; a separate OBU_FRAME_HEADER is
 *  paired with the OBU_TILE_GROUP payloads that follow it. The pairing
 *  is flushed before any non-tile-group OBU so a temporal unit with
 *  several coded frames keeps its decode order. */
function samplePictureEvents(bytes: Uint8Array, sample: Av1SampleRef): Av1SampleEvent[] {
  const obus = walkAv1Obus(bytes, sample.byteStart, sample.byteStart + sample.size)
  const events: Av1SampleEvent[] = []
  let pending: { header: Av1Obu; groups: Av1TileGroupInput[] } | null = null
  const flush = (): void => {
    if (!pending) return
    if (pending.groups.length === 0) {
      throw new Error('AV1 frame-header OBU has no following tile-group OBU (named rejection)')
    }
    events.push({
      kind: 'frame',
      start: pending.header.payloadStart,
      end: pending.header.payloadEnd,
      tileGroups: pending.groups,
    })
    pending = null
  }
  for (const obu of obus) {
    if (obu.type === AV1_OBU.TILE_GROUP) {
      if (!pending) {
        throw new Error('AV1 tile-group OBU has no preceding frame-header OBU (named rejection)')
      }
      pending.groups.push({ start: obu.payloadStart, end: obu.payloadEnd })
      continue
    }
    if (obu.type === AV1_OBU.FRAME_HEADER) {
      flush()
      const slot = showExistingSlotForObu(bytes, obu)
      if (slot !== null) {
        events.push({ kind: 'show', slot, obu })
      } else {
        pending = { header: obu, groups: [] }
      }
      continue
    }
    flush()
    if (obu.type === AV1_OBU.SEQUENCE_HEADER) {
      events.push({ kind: 'sequence', obu })
    } else if (obu.type === AV1_OBU.FRAME) {
      events.push({ kind: 'frame', start: obu.payloadStart, end: obu.payloadEnd })
    } else if (
      obu.type === AV1_OBU.REDUNDANT_FRAME_HEADER ||
      obu.type === AV1_OBU.TILE_LIST
    ) {
      events.push({ kind: 'unsupported', obu })
    }
  }
  flush()
  return events
}

function frameObuFor(bytes: Uint8Array, start: number, end: number) {
  const events = samplePictureEvents(bytes, { byteStart: start, size: end - start })
  const frame = events.find((event) => event.kind === 'frame')
  if (!frame || frame.kind !== 'frame') {
    const show = events.find((event) => event.kind === 'show')
    if (show && show.kind === 'show') {
      throw new Error(
        `AV1 show_existing_frame displays reference slot ${show.slot} ` +
          '(a display event, not a coded picture); open it from the sample list (named rejection)',
      )
    }
    if (events.some((event) => event.kind === 'unsupported')) {
      throw new Error('AV1 sample uses unsupported frame-header or tile-list OBUs (named rejection)')
    }
    throw new Error('AV1 sample has no OBU_FRAME or OBU_FRAME_HEADER (nothing to decode)')
  }
  return { frame }
}

/** Decode one sample that is self-contained (a keyframe or an
 *  intra-only frame with its sequence header). Inter samples need the
 *  track's preceding reference state — use decodeAv1TrackSample. */
export function decodeAv1Sample(
  bytes: Uint8Array,
  start: number,
  end: number,
  sequence: Av1SequenceHeader | null,
  sampleIndex: number,
  options: { allowMonochrome?: boolean } = {},
): Av1VideoSampleModel {
  const { frame } = frameObuFor(bytes, start, end)
  const obus = walkAv1Obus(bytes, start, end)
  const seq = sequenceForSample(bytes, start, end, sequence, obus)
  const initialState = createAv1DecoderState()
  const decoded = decodeAv1FrameWithState(bytes, frame.start, frame.end, seq, initialState, {
    captureUi: true,
    tileGroups: frame.tileGroups,
    allowMonochrome: options.allowMonochrome,
  })
  if (decoded.frame.header.frameType !== 'key' && decoded.frame.header.frameType !== 'intra-only') {
    throw new Error(
      `AV1 frame type ${decoded.frame.header.frameType} needs the track's reference state; ` +
        'open it from the sample list (named rejection)',
    )
  }
  return buildAv1VideoSampleModel(
    decoded.frame,
    sampleIndex,
    seq.use128x128Superblock ? 128 : 64,
    seq.color,
    [],
    {
      bytes,
      decodeState: initialState,
      payloadStart: frame.start,
      payloadEnd: frame.end,
      sequence: seq,
    },
  )
}

/** Decode one sample with the reference state built from the nearest
 *  preceding keyframe. The inter decoder covers single/compound
 *  references, motion compensation, the post-filter pipeline and
 *  temporal-unit display events; unsupported features fail with the
 *  decoder's named rejection. `frameOrdinal` selects one coded frame
 *  inside the target temporal unit (show-existing source lookup).
 */
type Av1TemporalEvent =
  | { kind: 'frame'; model: Av1VideoSampleModel; ordinal: number; showFrame: boolean; offset?: number }
  | {
      kind: 'show'
      slot: number
      obu: { payloadStart: number; payloadEnd: number }
      origin: { sample: number; frame: number } | null
      stepIndex?: number
      /** Async playback/open may pre-resolve an external source. */
      resolvedSource?: Av1VideoSampleModel
    }

function findAv1Seed(samples: Av1SampleRef[], targetIndex: number): number {
  for (let i = targetIndex; i >= 0; i--) {
    const kind = samples[i]!.frameType
    if (kind === 'key' || kind === 'intra-only') return i
  }
  return -1
}

/** Assemble one temporal unit's combined timeline and display model
 *  from its OBU-order events. */
function buildAv1TemporalModel(
  bytes: Uint8Array,
  samples: Av1SampleRef[],
  sequence: Av1SequenceHeader | null,
  targetIndex: number,
  events: Av1TemporalEvent[],
): Av1VideoSampleModel {
  // The last display event wins; a hidden-only temporal unit still
  // previews its last coded picture.
  let display: Av1TemporalEvent | null = null
  for (const event of events) {
    if (event.kind === 'show' || event.showFrame) display = event
  }
  if (!display) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.kind === 'frame') { display = events[i]!; break }
    }
  }
  if (!display) throw new Error('AV1 sample did not decode')

  // A show-existing event displays a reference picture. When that
  // picture comes from another sample, its own decode steps are part
  // of this scope too — otherwise the DCT/EC/Motion tabs would have no
  // data for the picture the user is looking at.
  let externalSource: Av1VideoSampleModel | null = null
  if (display.kind === 'show' && display.origin && display.origin.sample !== targetIndex) {
    externalSource = display.resolvedSource ?? decodeAv1TrackSample(
      bytes,
      samples,
      sequence,
      display.origin.sample,
      display.origin.frame,
    )
  }

  const combined: DecodeStep[] = []
  let externalSourceOffset = 0
  for (const event of events) {
    if (event.kind === 'frame') {
      event.offset = combined.length
      for (const step of event.model.steps) combined.push(step)
      continue
    }
    if (event === display && externalSource) {
      externalSourceOffset = combined.length
      for (const step of externalSource.steps) combined.push(step)
    }
    const step: import('../steps').Av1ShowExistingStep = {
      type: 'av1:show-existing',
      category: 'av1',
      bitStart: event.obu.payloadStart * 8,
      bitEnd: event.obu.payloadEnd * 8,
      slot: event.slot,
    }
    event.stepIndex = combined.length
    combined.push(step)
  }

  const members: Av1VideoSampleModel[] = []
  const memberByOrdinal = new Map<number, Av1VideoSampleModel>()
  for (const event of events) {
    if (event.kind !== 'frame') continue
    const member = {
      ...offsetAv1SampleModel(event.model, event.offset!, combined),
      memberOrdinal: event.ordinal,
    }
    members.push(member)
    memberByOrdinal.set(event.ordinal, member)
  }

  if (display.kind === 'frame') {
    const base = memberByOrdinal.get(display.ordinal)!
    return {
      ...base,
      steps: combined,
      stepStart: 0,
      stepEnd: combined.length,
      members: members.length > 1 ? members : undefined,
      sourceStepStart: base.stepStart,
      sourceStepEnd: base.stepEnd,
      sampleIndex: targetIndex,
    }
  }

  const origin = display.origin
  if (!origin) {
    throw new Error(
      `AV1 show_existing_frame displays reference slot ${display.slot}, ` +
        'but that slot has not been decoded in this track (named rejection)',
    )
  }
  const showStepIndex = display.stepIndex!
  if (externalSource) {
    const source = offsetAv1SampleModel(externalSource, externalSourceOffset, combined)
    return {
      ...source,
      steps: combined,
      stepStart: 0,
      stepEnd: combined.length,
      members: members.length > 1 ? members : undefined,
      displayStep: showStepIndex,
      sourceStepStart: externalSourceOffset,
      sourceStepEnd: externalSourceOffset + externalSource.steps.length,
      displaySourceSample: origin.sample,
      displaySourceFrame: origin.frame,
      sampleIndex: targetIndex,
    }
  }
  const same = memberByOrdinal.get(origin.frame)
  if (!same) {
    throw new Error(
      `AV1 show_existing_frame displays slot ${display.slot} from this temporal unit, ` +
        'but its coded frame was not found (named rejection)',
    )
  }
  return {
    ...same,
    steps: combined,
    stepStart: 0,
    stepEnd: combined.length,
    members: members.length > 1 ? members : undefined,
    displayStep: showStepIndex,
    sourceStepStart: same.stepStart,
    sourceStepEnd: same.stepEnd,
    displaySourceSample: origin.sample,
    displaySourceFrame: origin.frame,
    sampleIndex: targetIndex,
  }
}

interface Av1RangeItem {
  sampleIndex: number
  /** Events for a collected sample; null for a seed/dependency sample. */
  events: Av1TemporalEvent[] | null
  done: number
  total: number
}

/** A coded frame that currently occupies a reference slot. Keeping its
 *  pre-decode state lets a later show_existing event rebuild exactly
 *  that frame's UI model with one frame decode, instead of rewalking
 *  the whole state chain from the seed (the old O(samples²) playback
 *  path). Records are pruned to the slots still referenced. */
interface Av1FrameSourceRecord {
  sampleIndex: number
  frameOrdinal: number
  start: number
  end: number
  tileGroups?: Av1TileGroupInput[]
  sequence: Av1SequenceHeader
  state: Av1DecoderState
  referenceSources: ({ sample: number; frame: number } | null)[]
  allowMonochrome?: boolean
}

/** One state walk over a range of temporal units. The generator form
 *  lets the sync sample open and the async playback range share the
 *  exact same decode path. Every decoded sample is yielded so the
 *  async wrapper can show dependent-frame progress and stay live. */
function* av1RangeModels(
  bytes: Uint8Array,
  samples: Av1SampleRef[],
  sequence: Av1SequenceHeader | null,
  startIndex: number,
  endIndex: number,
): Generator<Av1RangeItem> {
  if (startIndex < 0 || endIndex < startIndex || endIndex >= samples.length) return
  const start = findAv1Seed(samples, startIndex)
  if (start < 0) {
    throw new Error('AV1 sample has no preceding keyframe or intra-only seed in the track (named rejection)')
  }
  let state = createAv1DecoderState()
  const refOrigins: ({ sample: number; frame: number } | null)[] = Array(8).fill(null)
  const sourceRecords = new Map<string, Av1FrameSourceRecord>()
  const sourceModels = new Map<string, Av1VideoSampleModel>()
  const sourceKey = (origin: { sample: number; frame: number }): string =>
    `${origin.sample}:${origin.frame}`
  const sourceModelFor = (
    origin: { sample: number; frame: number },
  ): Av1VideoSampleModel | null => {
    const key = sourceKey(origin)
    const cached = sourceModels.get(key)
    if (cached) return cached
    const record = sourceRecords.get(key)
    if (!record) return null
    const decoded = decodeAv1FrameWithState(
      bytes,
      record.start,
      record.end,
      record.sequence,
      record.state,
      {
        captureUi: true,
        tileGroups: record.tileGroups,
        allowMonochrome: record.allowMonochrome,
      },
    )
    const model = buildAv1VideoSampleModel(
      decoded.frame,
      record.sampleIndex,
      record.sequence.use128x128Superblock ? 128 : 64,
      record.sequence.color,
      record.referenceSources,
      {
        bytes,
        decodeState: record.state,
        payloadStart: record.start,
        payloadEnd: record.end,
        sequence: record.sequence,
        tileGroups: record.tileGroups,
      },
    )
    sourceModels.set(key, model)
    return model
  }
  const pruneSourceRecords = (): void => {
    const live = new Set<string>()
    for (const origin of refOrigins) {
      if (origin) live.add(sourceKey(origin))
    }
    for (const key of sourceRecords.keys()) {
      if (!live.has(key)) {
        sourceRecords.delete(key)
        sourceModels.delete(key)
      }
    }
  }
  let trackSequence = sequence
  const total = endIndex - start + 1
  for (let i = start; i <= endIndex; i++) {
    const sample = samples[i]!
    const collect = i >= startIndex
    const events: Av1TemporalEvent[] = []
    const pictureEvents = samplePictureEvents(bytes, sample)
    let decodedInSample = 0
    let frameOrdinalInSample = 0
    let sawShowExisting = false
    let sawUnsupportedPictureObu = false
    for (const event of pictureEvents) {
      if (event.kind === 'sequence') {
        const parsed = findAv1SequenceHeader(bytes, event.obu.headerStart, event.obu.payloadEnd)
        if (parsed) trackSequence = parsed.header
        continue
      }
      if (event.kind === 'show') {
        sawShowExisting = true
        if (collect) {
          const origin = refOrigins[event.slot] ?? null
          events.push({
            kind: 'show',
            slot: event.slot,
            obu: event.obu,
            origin,
            // The source is a reference-slot frame. Its pre-state is
            // in the source-record window, so resolving it is one
            // frame decode — never a second walk from the keyframe.
            resolvedSource:
              origin && origin.sample !== i ? sourceModelFor(origin) ?? undefined : undefined,
          })
        }
        continue
      }
      if (event.kind === 'unsupported') {
        sawUnsupportedPictureObu = true
        continue
      }
      if (!trackSequence) {
        throw new Error('AV1 sample has no sequence header (config OBUs and sample OBUs both lack one)')
      }
      const referenceSources = refOrigins.slice()
      const decodeState = state
      const decoded = decodeAv1FrameWithState(
        bytes,
        event.start,
        event.end,
        trackSequence,
        state,
        {
          captureUi: collect,
          tileGroups: event.tileGroups,
          allowMonochrome: sample.allowMonochrome,
        },
      )
      state = decoded.state
      const thisFrameOrdinal = frameOrdinalInSample++
      decodedInSample++
      // This frame may become a reference slot's source; a later
      // show_existing can then rebuild its UI model from this
      // pre-state in one frame decode.
      sourceRecords.set(sourceKey({ sample: i, frame: thisFrameOrdinal }), {
        sampleIndex: i,
        frameOrdinal: thisFrameOrdinal,
        start: event.start,
        end: event.end,
        tileGroups: event.tileGroups,
        sequence: trackSequence,
        state: decodeState,
        referenceSources,
        allowMonochrome: sample.allowMonochrome,
      })
      if (collect) {
        events.push({
          kind: 'frame',
          model: buildAv1VideoSampleModel(
            decoded.frame,
            i,
            trackSequence.use128x128Superblock ? 128 : 64,
            trackSequence.color,
            referenceSources,
            {
              bytes,
              decodeState,
              payloadStart: event.start,
              payloadEnd: event.end,
              sequence: trackSequence,
              tileGroups: event.tileGroups,
            },
          ),
          ordinal: thisFrameOrdinal,
          showFrame: decoded.frame.header.showFrame,
        })
      }
      for (let slot = 0; slot < 8; slot++) {
        if ((decoded.frame.header.refreshFrameFlags >> slot) & 1) {
          refOrigins[slot] = { sample: i, frame: thisFrameOrdinal }
        }
      }
    }
    pruneSourceRecords()
    if (decodedInSample === 0 && !sawShowExisting && (collect || sawUnsupportedPictureObu)) {
      throw new Error(
        `AV1 sample ${i} has no decodable coded frame or show_existing display event (named rejection)`,
      )
    }
    yield { sampleIndex: i, events: collect ? events : null, done: i - start + 1, total }
  }
}

/** Decode a range of temporal units in one state walk. */
export function decodeAv1TrackRange(
  bytes: Uint8Array,
  samples: Av1SampleRef[],
  sequence: Av1SequenceHeader | null,
  startIndex: number,
  endIndex: number,
  onSample?: (sampleIndex: number, model: Av1VideoSampleModel) => void,
): Map<number, Av1VideoSampleModel> {
  const out = new Map<number, Av1VideoSampleModel>()
  for (const item of av1RangeModels(bytes, samples, sequence, startIndex, endIndex)) {
    if (!item.events) continue
    const model = buildAv1TemporalModel(bytes, samples, sequence, item.sampleIndex, item.events)
    out.set(item.sampleIndex, model)
    onSample?.(item.sampleIndex, model)
  }
  return out
}

/** Async playback/open form: yields to the UI between every decoded
 *  sample (including seed dependencies) so progress and cancellation
 *  stay live. */
export async function decodeAv1TrackRangeAsync(
  bytes: Uint8Array,
  samples: Av1SampleRef[],
  sequence: Av1SequenceHeader | null,
  startIndex: number,
  endIndex: number,
  onSample: (sampleIndex: number, model: Av1VideoSampleModel) => void,
  isCancelled?: () => boolean,
  onProgress?: (done: number, total: number, sampleIndex: number) => void,
  /** Keep every decoded model in the returned map. Playback consumes
   *  models through onSample and passes false so a long sequence does
   *  not retain a second copy of every frame and step log. */
  retain = true,
): Promise<Map<number, Av1VideoSampleModel>> {
  const out = new Map<number, Av1VideoSampleModel>()
  for (const item of av1RangeModels(bytes, samples, sequence, startIndex, endIndex)) {
    if (isCancelled?.()) return out
    onProgress?.(item.done, item.total, item.sampleIndex)
    if (item.events) {
      // Resolve an external show-existing source without blocking the
      // UI. Same-sample sources are already members of the events.
      let display: Av1TemporalEvent | null = null
      for (const event of item.events) {
        if (event.kind === 'show' || event.showFrame) display = event
      }
      if (
        display?.kind === 'show' &&
        display.origin &&
        display.origin.sample !== item.sampleIndex &&
        !display.resolvedSource
      ) {
        // Fallback for a source outside the reference-slot window:
        // rewalk the state chain from the seed.
        display.resolvedSource = await decodeAv1FrameOrdinalAsync(
          bytes,
          samples,
          sequence,
          display.origin.sample,
          display.origin.frame,
          isCancelled,
        )
      }
      const model = buildAv1TemporalModel(bytes, samples, sequence, item.sampleIndex, item.events)
      if (retain) out.set(item.sampleIndex, model)
      onSample(item.sampleIndex, model)
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return out
}

/** Async sample open: the dependent state chain decodes with progress
 *  instead of freezing the UI. */
export async function decodeAv1TrackSampleAsync(
  bytes: Uint8Array,
  samples: Av1SampleRef[],
  sequence: Av1SequenceHeader | null,
  targetIndex: number,
  onProgress?: (done: number, total: number, sampleIndex: number) => void,
  isCancelled?: () => boolean,
): Promise<Av1VideoSampleModel | null> {
  let model: Av1VideoSampleModel | null = null
  await decodeAv1TrackRangeAsync(
    bytes,
    samples,
    sequence,
    targetIndex,
    targetIndex,
    (_sampleIndex, decoded) => { model = decoded },
    isCancelled,
    onProgress,
  )
  return model
}

/** Async form of the frame-ordinal source lookup used by show-existing. */
async function decodeAv1FrameOrdinalAsync(
  bytes: Uint8Array,
  samples: Av1SampleRef[],
  sequence: Av1SequenceHeader | null,
  targetIndex: number,
  frameOrdinal: number,
  isCancelled?: () => boolean,
): Promise<Av1VideoSampleModel> {
  const target = samples[targetIndex]
  if (!target) throw new Error(`AV1 sample ${targetIndex} is out of range`)
  const start = findAv1Seed(samples, targetIndex)
  if (start < 0) {
    throw new Error('AV1 sample has no preceding keyframe or intra-only seed in the track (named rejection)')
  }
  let state = createAv1DecoderState()
  const refOrigins: ({ sample: number; frame: number } | null)[] = Array(8).fill(null)
  let trackSequence = sequence
  for (let i = start; i <= targetIndex; i++) {
    if (isCancelled?.()) throw new Error('AV1 decode cancelled')
    const sample = samples[i]!
    let ordinalInSample = 0
    for (const event of samplePictureEvents(bytes, sample)) {
      if (event.kind === 'sequence') {
        const parsed = findAv1SequenceHeader(bytes, event.obu.headerStart, event.obu.payloadEnd)
        if (parsed) trackSequence = parsed.header
        continue
      }
      if (event.kind !== 'frame') continue
      if (!trackSequence) {
        throw new Error('AV1 sample has no sequence header (config OBUs and sample OBUs both lack one)')
      }
      const wanted = i === targetIndex && ordinalInSample === frameOrdinal
      const referenceSources = wanted ? refOrigins.slice() : []
      const decodeState = state
      const decoded = decodeAv1FrameWithState(
        bytes,
        event.start,
        event.end,
        trackSequence,
        state,
        {
          captureUi: wanted,
          tileGroups: event.tileGroups,
          allowMonochrome: sample.allowMonochrome,
        },
      )
      state = decoded.state
      if (wanted) {
        return buildAv1VideoSampleModel(
          decoded.frame,
          targetIndex,
          trackSequence.use128x128Superblock ? 128 : 64,
          trackSequence.color,
          referenceSources,
          {
            bytes,
            decodeState,
            payloadStart: event.start,
            payloadEnd: event.end,
            sequence: trackSequence,
            tileGroups: event.tileGroups,
          },
        )
      }
      ordinalInSample++
      for (let slot = 0; slot < 8; slot++) {
        if ((decoded.frame.header.refreshFrameFlags >> slot) & 1) {
          refOrigins[slot] = { sample: i, frame: ordinalInSample - 1 }
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error(
    `AV1 sample ${targetIndex} has no coded frame ordinal ${frameOrdinal} (named rejection)`,
  )
}

export function decodeAv1TrackSample(
  bytes: Uint8Array,
  samples: Av1SampleRef[],
  sequence: Av1SequenceHeader | null,
  targetIndex: number,
  frameOrdinal?: number,
): Av1VideoSampleModel {
  const target = samples[targetIndex]
  if (!target) throw new Error(`AV1 sample ${targetIndex} is out of range`)
  if (frameOrdinal === undefined) {
    const decoded = decodeAv1TrackRange(bytes, samples, sequence, targetIndex, targetIndex)
    const model = decoded.get(targetIndex)
    if (!model) throw new Error('AV1 sample did not decode')
    return model
  }

  // A show-existing source lookup wants exactly one coded frame of the
  // source sample, not the source temporal unit's last display event.
  const start = findAv1Seed(samples, targetIndex)
  if (start < 0) {
    throw new Error('AV1 sample has no preceding keyframe or intra-only seed in the track (named rejection)')
  }
  let state = createAv1DecoderState()
  const refOrigins: ({ sample: number; frame: number } | null)[] = Array(8).fill(null)
  let trackSequence = sequence
  for (let i = start; i <= targetIndex; i++) {
    const sample = samples[i]!
    let ordinalInSample = 0
    for (const event of samplePictureEvents(bytes, sample)) {
      if (event.kind === 'sequence') {
        const parsed = findAv1SequenceHeader(bytes, event.obu.headerStart, event.obu.payloadEnd)
        if (parsed) trackSequence = parsed.header
        continue
      }
      if (event.kind !== 'frame') continue
      if (!trackSequence) {
        throw new Error('AV1 sample has no sequence header (config OBUs and sample OBUs both lack one)')
      }
      const wanted = i === targetIndex && ordinalInSample === frameOrdinal
      const referenceSources = wanted ? refOrigins.slice() : []
      const decodeState = state
      const decoded = decodeAv1FrameWithState(
        bytes,
        event.start,
        event.end,
        trackSequence,
        state,
        {
          captureUi: wanted,
          tileGroups: event.tileGroups,
          allowMonochrome: sample.allowMonochrome,
        },
      )
      state = decoded.state
      if (wanted) {
        return buildAv1VideoSampleModel(
          decoded.frame,
          targetIndex,
          trackSequence.use128x128Superblock ? 128 : 64,
          trackSequence.color,
          referenceSources,
          {
            bytes,
            decodeState,
            payloadStart: event.start,
            payloadEnd: event.end,
            sequence: trackSequence,
            tileGroups: event.tileGroups,
          },
        )
      }
      ordinalInSample++
      for (let slot = 0; slot < 8; slot++) {
        if ((decoded.frame.header.refreshFrameFlags >> slot) & 1) {
          refOrigins[slot] = { sample: i, frame: ordinalInSample - 1 }
        }
      }
    }
  }
  throw new Error(
    `AV1 sample ${targetIndex} has no coded frame ordinal ${frameOrdinal} (named rejection)`,
  )
}

export interface Av1ItemByteRange {
  /** Absolute byte offset in the containing file. */
  offset: number
  length: number
}

export interface Av1ItemDecodeOptions {
  /** Capture the extra stage planes/references for the Image/DCT tabs.
   *  Grid composites decode lean; the selected tile re-decodes with it. */
  captureUi?: boolean
  /** Internal AVIF auxiliary-alpha path. */
  allowMonochrome?: boolean
}

/** Map a logical item byte offset back to its real file range. The
 *  ranges are the item's iloc extents (or an idat range), so a step
 *  that stays inside one extent gets an exact file bit range. */
function mapItemSteps(steps: DecodeStep[], ranges: Av1ItemByteRange[]): void {
  if (ranges.length === 0) return
  const logicalStarts: number[] = []
  let total = 0
  for (const range of ranges) {
    logicalStarts.push(total)
    total += range.length
  }
  const startForByte = (byte: number): number => {
    if (byte >= total) {
      const last = ranges[ranges.length - 1]!
      return (last.offset + last.length) * 8
    }
    for (let i = 0; i < ranges.length; i++) {
      const start = logicalStarts[i]!
      const range = ranges[i]!
      if (byte >= start && byte < start + range.length) {
        return (range.offset + (byte - start)) * 8
      }
    }
    return byte * 8
  }
  const endForByte = (byte: number): number => {
    if (byte <= 0) return ranges[0]!.offset * 8
    if (byte >= total) {
      const last = ranges[ranges.length - 1]!
      return (last.offset + last.length) * 8
    }
    for (let i = 0; i < ranges.length; i++) {
      const start = logicalStarts[i]!
      const range = ranges[i]!
      if (byte > start && byte <= start + range.length) {
        return (range.offset + (byte - start)) * 8
      }
    }
    return startForByte(byte)
  }
  for (const step of steps) {
    const startBit = step.bitStart
    const endBit = step.bitEnd
    const startByte = Math.floor(startBit / 8)
    const endByte = Math.ceil(endBit / 8)
    step.bitStart = startForByte(startByte) + (startBit & 7)
    step.bitEnd = endForByte(endByte) - ((8 - (endBit & 7)) & 7)
    if (step.bitEnd < step.bitStart) step.bitEnd = step.bitStart
    if (ranges.length > 1 && endByte > startByte) {
      const parts: { bitStart: number; bitEnd: number }[] = []
      for (let i = 0; i < ranges.length; i++) {
        const logicalStart = logicalStarts[i]!
        const range = ranges[i]!
        const from = Math.max(startByte, logicalStart)
        const to = Math.min(endByte, logicalStart + range.length)
        if (from >= to) continue
        parts.push({
          bitStart: (range.offset + (from - logicalStart)) * 8,
          bitEnd: (range.offset + (to - logicalStart)) * 8,
        })
      }
      if (parts.length > 1) {
        ;(step as DecodeStep & { bitRanges?: { bitStart: number; bitEnd: number }[] }).bitRanges = parts
      }
    }
  }
}

/** Decode one AVIF AV1 image item. The item data is an AV1 sync sample
 *  with exactly one sequence header and one coded still frame; grid
 *  tiles call this independently with fresh decoder state. */
export function decodeAv1Item(
  bytes: Uint8Array,
  ranges: Av1ItemByteRange[],
  itemId: number,
  options: Av1ItemDecodeOptions = {},
): Av1VideoSampleModel {
  if (ranges.length === 0) throw new Error(`AVIF item ${itemId} has no byte ranges (named rejection)`)
  const total = ranges.reduce((sum, range) => sum + range.length, 0)
  const logical = new Uint8Array(total)
  let at = 0
  for (const range of ranges) {
    logical.set(bytes.subarray(range.offset, range.offset + range.length), at)
    at += range.length
  }
  const obus = walkAv1Obus(logical, 0, total)
  const sequenceObus = obus.filter((obu) => obu.type === AV1_OBU.SEQUENCE_HEADER)
  if (sequenceObus.length !== 1) {
    throw new Error(
      `AVIF item ${itemId} has ${sequenceObus.length} sequence headers; exactly one is required (named rejection)`,
    )
  }
  const events = samplePictureEvents(logical, { byteStart: 0, size: total })
  const frames = events.filter((event) => event.kind === 'frame')
  if (frames.length !== 1) {
    throw new Error(
      `AVIF item ${itemId} contains ${frames.length} coded frames; one still frame is required (named rejection)`,
    )
  }
  if (events.some((event) => event.kind === 'show')) {
    throw new Error(`AVIF item ${itemId} is a show-existing display event, not a coded image (named rejection)`)
  }
  if (events.some((event) => event.kind === 'unsupported')) {
    throw new Error(`AVIF item ${itemId} uses unsupported frame-header or tile-list OBUs (named rejection)`)
  }
  const frame = frames[0]!
  if (frame.kind !== 'frame') throw new Error(`AVIF item ${itemId} has no decodable frame`)
  const seqObu = sequenceObus[0]!
  const parsedSequence = parseAv1SequenceHeader(logical, seqObu.payloadStart, seqObu.payloadEnd)
  const seq = parsedSequence.header
  if (seq.color.monoChrome && !options.allowMonochrome) {
    throw new Error(
      `AVIF item ${itemId} is monochrome; monochrome AV1 items are only supported as auxiliary alpha (named rejection)`,
    )
  }
  const initialState = createAv1DecoderState()
  const decoded = decodeAv1FrameWithState(logical, frame.start, frame.end, seq, initialState, {
    captureUi: options.captureUi ?? false,
    tileGroups: frame.tileGroups,
    allowMonochrome: options.allowMonochrome,
  })
  if (decoded.frame.header.frameType !== 'key' && decoded.frame.header.frameType !== 'intra-only') {
    throw new Error(
      `AVIF item ${itemId} has frame type ${decoded.frame.header.frameType}; an AV1 sync sample is required (named rejection)`,
    )
  }
  const obuSteps: DecodeStep[] = obus.map((obu) => ({
    type: 'av1:obu',
    category: 'av1Header',
    bitStart: obu.headerStart * 8,
    bitEnd: obu.payloadEnd * 8,
    obuType: obu.type,
    obuName: obu.typeName,
    payloadSize: obu.payloadEnd - obu.payloadStart,
    description: `OBU ${obu.typeName} (${(obu.payloadEnd - obu.payloadStart).toLocaleString()} payload bytes)`,
  }))
  const prefix = [...obuSteps, ...parsedSequence.steps]
  const model = buildAv1VideoSampleModel(
    decoded.frame,
    itemId,
    seq.use128x128Superblock ? 128 : 64,
    seq.color,
    [],
    {
      bytes: logical,
      decodeState: initialState,
      payloadStart: frame.start,
      payloadEnd: frame.end,
      sequence: seq,
      tileGroups: frame.tileGroups,
    },
  )
  const combined = [...prefix, ...model.steps]
  const shifted = offsetAv1SampleModel(model, prefix.length, combined)
  shifted.stepStart = 0
  shifted.stepEnd = combined.length
  mapItemSteps(shifted.steps, ranges)
  return shifted
}
