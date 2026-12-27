/** VP9 uncompressed frame header (bitstream spec §6.2), read MSB-first.
 *
 * Every semantic field is one `vp9:field` step with a REAL bit range;
 * the frame marker/size/superframe framing is `vp9:uncompressed`. The
 * parser also resolves the fields whose meaning depends on prior
 * state: reference-slot dimensions, inherited loop-filter deltas and
 * the tile grid. It never guesses: a missing reference slot is a named
 * error, not a zero-sized frame.
 */
import type { DecodeStep, Vp9FieldStep, Vp9UncompressedStep } from '../steps'
import { VP9_SEG_FEATURE_DATA_MAX, VP9_SEG_FEATURE_DATA_SIGNED } from './tables'
import {
  alignMiToSb,
  miColsFor,
  miRowsFor,
  type Vp9DecoderState,
  type Vp9ReferenceSlot,
} from './state'

export interface Vp9LoopFilterHeader {
  filterLevel: number
  sharpness: number
  modeRefDeltaEnabled: boolean
  modeRefDeltaUpdate: boolean
  refDeltas: number[]
  modeDeltas: number[]
}

export interface Vp9QuantHeader {
  baseQindex: number
  yDcDeltaQ: number
  uvDcDeltaQ: number
  uvAcDeltaQ: number
  lossless: boolean
}

export interface Vp9SegmentationHeader {
  enabled: boolean
  updateMap: boolean
  temporalUpdate: boolean
  updateData: boolean
  absDelta: boolean
  /** [8][4] feature values (quant / LF / ref / skip). */
  featureData: number[][]
  /** [8][4] feature enable bits. */
  featureMask: number[][]
  treeProbs: number[]
  predProbs: number[]
}

export interface Vp9TileInfo {
  log2TileCols: number
  log2TileRows: number
  tileCols: number
  tileRows: number
  miColStarts: number[]
  miColEnds: number[]
  miRowStarts: number[]
  miRowEnds: number[]
}

export interface Vp9UncompressedHeader {
  frameMarker: number
  profile: number
  showExistingFrame: boolean
  showExistingIndex: number
  frameType: 'key' | 'inter'
  showFrame: boolean
  errorResilient: boolean
  intraOnly: boolean
  resetFrameContext: number
  bitDepth: number
  colorSpace: number
  colorRange: number
  subsamplingX: number
  subsamplingY: number
  width: number
  height: number
  renderWidth: number
  renderHeight: number
  refreshFrameFlags: number
  /** LAST/GOLDEN/ALTREF slots named by an inter frame (0..7). */
  refIndices: [number, number, number]
  refSignBias: [number, number, number]
  allowHighPrecisionMv: boolean
  interpolationFilter: number
  refreshFrameContext: boolean
  frameParallelDecodingMode: boolean
  frameContextIdx: number
  loopFilter: Vp9LoopFilterHeader
  quant: Vp9QuantHeader
  segmentation: Vp9SegmentationHeader
  tileInfo: Vp9TileInfo
  compressedHeaderSize: number
  /** Absolute byte bounds of the compressed header (the bool coder). */
  compressedHeaderStart: number
  compressedHeaderEnd: number
  /** Absolute byte bounds of the uncompressed header itself. */
  uncompressedStart: number
  uncompressedEnd: number
  /** The whole coded frame's end (tiles follow the compressed header). */
  frameEnd: number
  /** Bits actually consumed by the tile info (for the field anchor). */
  tileInfoBitStart: number
  tileInfoBitEnd: number
  /** Which reference supplied the frame size, or -1 when coded. */
  sizeFromRef: number
}

class BitReader {
  bitPos: number
  constructor(
    private readonly bytes: Uint8Array,
    readonly start: number,
    readonly end: number,
  ) {
    this.bitPos = start * 8
  }

  get byteEnd(): number {
    return this.end
  }

  read(n: number): number {
    let v = 0
    for (let i = 0; i < n; i++) {
      const at = this.bitPos++
      const byte = at >> 3
      const bit = byte < this.end ? (this.bytes[byte]! >>> (7 - (at & 7))) & 1 : 0
      v = v * 2 + bit
    }
    return v >>> 0
  }

  bit(): number {
    return this.read(1)
  }

  signed(n: number): number {
    const v = this.read(n)
    return this.bit() ? -v : v
  }

  mark(): number {
    return this.bitPos
  }
}

function uncompressed(
  start: number,
  end: number,
  description: string,
  bitFields?: Vp9UncompressedStep['bitFields'],
): Vp9UncompressedStep {
  return {
    type: 'vp9:uncompressed',
    category: 'vp9Header',
    bitStart: start,
    bitEnd: end,
    description,
    bitFields,
    localFieldColors: true,
  }
}

function field(
  start: number,
  end: number,
  description: string,
  bools: Vp9FieldStep['bools'] = [],
  bitFields?: Vp9FieldStep['bitFields'],
): Vp9FieldStep {
  return {
    type: 'vp9:field',
    category: 'vp9Header',
    bitStart: start,
    bitEnd: end,
    description,
    bools,
    bitFields,
    localFieldColors: true,
  }
}

function getUnsignedBits(maxValue: number): number {
  if (maxValue <= 0) return 0
  let bitsNeeded = 0
  while ((1 << bitsNeeded) <= maxValue) bitsNeeded++
  return bitsNeeded
}

/** libvpx's vp9_get_tile_n_bits: minimum tile columns ensure a tile
 *  is at most 64 SBs wide, maximum ensure at least 4 SBs per tile. */
export function vp9TileColumnBounds(miCols: number): { min: number; max: number } {
  const sb64Cols = alignMiToSb(miCols) >> 3
  let min = 0
  while ((64 << min) < sb64Cols) min++
  let max = 1
  while ((sb64Cols >> max) >= 4) max++
  return { min, max: max - 1 }
}

function tileOffset(idx: number, mis: number, log2: number): number {
  const sbCols = alignMiToSb(mis) >> 3
  const offset = ((idx * sbCols) >> log2) << 3
  return Math.min(offset, mis)
}

export function vp9TileInfo(
  miRows: number,
  miCols: number,
  log2TileCols: number,
  log2TileRows: number,
): Vp9TileInfo {
  const tileCols = 1 << log2TileCols
  const tileRows = 1 << log2TileRows
  const miColStarts: number[] = []
  const miColEnds: number[] = []
  const miRowStarts: number[] = []
  const miRowEnds: number[] = []
  for (let c = 0; c < tileCols; c++) {
    miColStarts.push(tileOffset(c, miCols, log2TileCols))
    miColEnds.push(tileOffset(c + 1, miCols, log2TileCols))
  }
  for (let r = 0; r < tileRows; r++) {
    miRowStarts.push(tileOffset(r, miRows, log2TileRows))
    miRowEnds.push(tileOffset(r + 1, miRows, log2TileRows))
  }
  return {
    log2TileCols,
    log2TileRows,
    tileCols,
    tileRows,
    miColStarts,
    miColEnds,
    miRowStarts,
    miRowEnds,
  }
}

function requireRef(
  refs: (Vp9ReferenceSlot | null)[] | undefined,
  index: number,
  what: string,
): Vp9ReferenceSlot {
  const ref = refs?.[index]
  if (!ref) {
    throw new Error(`VP9 ${what} references empty reference slot ${index}`)
  }
  return ref
}

/** Parse the uncompressed header of one coded VP9 frame. `state` is
 *  the decoder state BEFORE this frame; a keyframe may be parsed with
 *  none (it creates the state). */
export function* parseVp9UncompressedHeader(
  bytes: Uint8Array,
  frameStart: number,
  frameEnd: number,
  state?: Vp9DecoderState,
): Generator<DecodeStep, Vp9UncompressedHeader> {
  if (frameEnd - frameStart < 1) throw new Error('VP9 frame is empty')
  const rb = new BitReader(bytes, frameStart, frameEnd)
  const startBit = rb.mark()

  const marker = rb.read(2)
  if (marker !== 2) {
    throw new Error(`VP9 frame marker is ${marker}, expected 2 — not a VP9 frame`)
  }
  yield uncompressed(startBit, rb.mark(), 'VP9 frame marker 2', [
    { group: 'marker', role: 'structure', bitStart: startBit, bitEnd: startBit + 2, label: 'frame_marker = 2' },
  ])

  const profileStart = rb.mark()
  let profile = rb.bit() | (rb.bit() << 1)
  if (profile > 2) profile += rb.bit()
  yield uncompressed(profileStart, rb.mark(), `VP9 profile ${profile}`, [
    { group: 'profile', role: 'argument', bitStart: profileStart, bitEnd: rb.mark(), label: `profile ${profile}` },
  ])
  if (profile !== 0) {
    throw new Error(
      `VP9 profile ${profile} — only profile 0 (8-bit 4:2:0) is supported; profiles 1–3 (10/12-bit, 4:2:2/4:4:4) are named rejections`,
    )
  }

  const showExistingStart = rb.mark()
  const showExisting = rb.bit() === 1
  if (showExisting) {
    const index = rb.read(3)
    yield uncompressed(
      showExistingStart,
      rb.mark(),
      `VP9 show_existing_frame: display reference slot ${index} (no coded frame follows)`,
      [
        { group: 'show-existing', role: 'structure', bitStart: showExistingStart, bitEnd: showExistingStart + 1, label: 'show_existing_frame = 1' },
        { group: 'show-existing', role: 'argument', bitStart: showExistingStart + 1, bitEnd: rb.mark(), label: `frame_to_show_map_idx ${index}` },
      ],
    )
    requireRef(state?.refs, index, 'show_existing_frame')
    const header: Vp9UncompressedHeader = {
      frameMarker: marker,
      profile,
      showExistingFrame: true,
      showExistingIndex: index,
      frameType: 'inter',
      showFrame: true,
      errorResilient: false,
      intraOnly: false,
      resetFrameContext: 0,
      bitDepth: 8,
      colorSpace: state?.colorSpace ?? 1,
      colorRange: state?.colorRange ?? 0,
      subsamplingX: 1,
      subsamplingY: 1,
      width: state?.width ?? requireRef(state?.refs, index, 'show_existing_frame').width,
      height: state?.height ?? requireRef(state?.refs, index, 'show_existing_frame').height,
      renderWidth: state?.renderWidth ?? 0,
      renderHeight: state?.renderHeight ?? 0,
      refreshFrameFlags: 0,
      refIndices: [0, 0, 0],
      refSignBias: [0, 0, 0],
      allowHighPrecisionMv: false,
      interpolationFilter: 0,
      refreshFrameContext: false,
      frameParallelDecodingMode: false,
      frameContextIdx: state?.frameContextIdx ?? 0,
      loopFilter: {
        filterLevel: 0,
        sharpness: 0,
        modeRefDeltaEnabled: false,
        modeRefDeltaUpdate: false,
        refDeltas: [...(state?.lf.refDeltas ?? [0, 0, 0, 0])],
        modeDeltas: [...(state?.lf.modeDeltas ?? [0, 0, 0, 0])],
      },
      quant: {
        baseQindex: 0,
        yDcDeltaQ: 0,
        uvDcDeltaQ: 0,
        uvAcDeltaQ: 0,
        lossless: false,
      },
      segmentation: {
        enabled: false,
        updateMap: false,
        temporalUpdate: false,
        updateData: false,
        absDelta: false,
        featureData: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
        featureMask: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
        treeProbs: [255, 255, 255, 255, 255, 255, 255],
        predProbs: [255, 255, 255],
      },
      tileInfo: vp9TileInfo(1, 1, 0, 0),
      compressedHeaderSize: 0,
      compressedHeaderStart: frameEnd,
      compressedHeaderEnd: frameEnd,
      uncompressedStart: frameStart,
      uncompressedEnd: frameEnd,
      frameEnd,
      tileInfoBitStart: rb.mark(),
      tileInfoBitEnd: rb.mark(),
      sizeFromRef: -1,
    }
    return header
  }

  const frameTypeStart = rb.mark()
  const frameType = rb.bit() === 0 ? 'key' : 'inter'
  const showFrame = rb.bit() === 1
  const errorResilient = rb.bit() === 1
  yield field(
    frameTypeStart,
    rb.mark(),
    `frame type ${frameType}, ${showFrame ? 'shown' : 'not shown'}, error resilient ${errorResilient ? 'yes' : 'no'}`,
    [],
    [
      { group: 'frame-type', role: 'structure', bitStart: frameTypeStart, bitEnd: frameTypeStart + 1, label: `frame_type = ${frameType}` },
      { group: 'frame-type', role: 'structure', bitStart: frameTypeStart + 1, bitEnd: frameTypeStart + 2, label: `show_frame = ${showFrame ? 1 : 0}` },
      { group: 'frame-type', role: 'structure', bitStart: frameTypeStart + 2, bitEnd: frameTypeStart + 3, label: `error_resilient_mode = ${errorResilient ? 1 : 0}` },
    ],
  )

  const keyFrame = frameType === 'key'
  let intraOnly = false
  let resetFrameContext = 0
  let bitDepth = 8
  let colorSpace = 1
  let colorRange = 0
  let subsamplingX = 1
  let subsamplingY = 1
  let width = state?.width ?? 0
  let height = state?.height ?? 0
  let renderWidth = state?.renderWidth ?? 0
  let renderHeight = state?.renderHeight ?? 0
  let refreshFrameFlags = keyFrame ? 255 : 0
  const refIndices: [number, number, number] = [0, 0, 0]
  const refSignBias: [number, number, number] = [0, 0, 0]
  let allowHighPrecisionMv = false
  let interpolationFilter = 0
  let sizeFromRef = -1

  if (keyFrame) {
    const syncStart = rb.mark()
    const sync = [rb.read(8), rb.read(8), rb.read(8)]
    if (sync[0] !== 0x49 || sync[1] !== 0x83 || sync[2] !== 0x42) {
      throw new Error(
        `VP9 frame sync code is ${sync.map((b) => b.toString(16).padStart(2, '0')).join(' ')}, expected 49 83 42`,
      )
    }
    yield field(syncStart, rb.mark(), 'frame sync code 49 83 42 (a keyframe)', [], [
      { group: 'sync', role: 'structure', bitStart: syncStart, bitEnd: rb.mark(), label: 'frame_sync_code = 0x49 0x83 0x42' },
    ])

    const colorStart = rb.mark()
    colorSpace = rb.read(3)
    if (colorSpace === 7) {
      throw new Error('VP9 profile 0 with sRGB color space implies 4:4:4 — a named rejection (profile 0 is 4:2:0)')
    }
    colorRange = rb.bit()
    subsamplingX = 1
    subsamplingY = 1
    bitDepth = 8
    yield field(
      colorStart,
      rb.mark(),
      `color: ${colorSpace === 0 ? 'unknown' : colorSpace === 1 ? 'BT.601' : colorSpace === 2 ? 'BT.709' : colorSpace === 3 ? 'SMPTE-170' : colorSpace === 4 ? 'SMPTE-240' : colorSpace === 5 ? 'BT.2020' : colorSpace === 6 ? 'reserved' : 'sRGB'}, ${colorRange ? 'full' : 'studio'} range, 8-bit 4:2:0`,
      [],
      [
        { group: 'color', role: 'argument', bitStart: colorStart, bitEnd: colorStart + 3, label: `color_space ${colorSpace}` },
        { group: 'color', role: 'argument', bitStart: colorStart + 3, bitEnd: colorStart + 4, label: colorRange ? 'full range' : 'studio range' },
      ],
    )

    const sizeStart = rb.mark()
    width = rb.read(16) + 1
    height = rb.read(16) + 1
    const renderStart = rb.mark()
    if (rb.bit()) {
      renderWidth = rb.read(16) + 1
      renderHeight = rb.read(16) + 1
    } else {
      renderWidth = width
      renderHeight = height
    }
    yield field(sizeStart, rb.mark(), `frame size ${width}×${height}, render ${renderWidth}×${renderHeight}`, [], [
      { group: 'size', role: 'argument', bitStart: sizeStart, bitEnd: sizeStart + 16, label: `width_minus_1 → ${width}` },
      { group: 'size', role: 'argument', bitStart: sizeStart + 16, bitEnd: sizeStart + 32, label: `height_minus_1 → ${height}` },
      { group: 'size', role: 'argument', bitStart: renderStart, bitEnd: rb.mark(), label: `render size ${renderWidth}×${renderHeight}` },
    ])
  } else {
    intraOnly = showFrame ? false : rb.bit() === 1
    resetFrameContext = errorResilient ? 0 : rb.read(2)
    if (intraOnly) {
      const syncStart = rb.mark()
      const sync = [rb.read(8), rb.read(8), rb.read(8)]
      if (sync[0] !== 0x49 || sync[1] !== 0x83 || sync[2] !== 0x42) {
        throw new Error('VP9 intra-only frame has an invalid sync code')
      }
      yield field(syncStart, rb.mark(), 'frame sync code 49 83 42 (intra-only frame)')
      refreshFrameFlags = rb.read(8)
      const sizeStart = rb.mark()
      width = rb.read(16) + 1
      height = rb.read(16) + 1
      if (rb.bit()) {
        renderWidth = rb.read(16) + 1
        renderHeight = rb.read(16) + 1
      } else {
        renderWidth = width
        renderHeight = height
      }
      yield field(sizeStart, rb.mark(), `intra-only frame size ${width}×${height}, render ${renderWidth}×${renderHeight}`)
      bitDepth = 8
      colorSpace = 1
      colorRange = 0
      subsamplingX = 1
      subsamplingY = 1
    } else {
      const refsStart = rb.mark()
      refreshFrameFlags = rb.read(8)
      const refBitStart = rb.mark()
      for (let i = 0; i < 3; i++) {
        refIndices[i] = rb.read(3)
        refSignBias[i] = rb.bit()
        // The reference must exist: a missing slot is a corrupt
        // stream, not a black reference.
        requireRef(state?.refs, refIndices[i], `inter frame reference ${i}`)
      }
      yield field(
        refsStart,
        rb.mark(),
        `references: LAST slot ${refIndices[0]}, GOLDEN slot ${refIndices[1]}, ALTREF slot ${refIndices[2]}; refresh mask 0x${refreshFrameFlags.toString(16).padStart(2, '0')}`,
        [],
        [
          { group: 'refs', role: 'argument', bitStart: refsStart, bitEnd: refBitStart, label: `refresh_frame_flags 0x${refreshFrameFlags.toString(16)}` },
          { group: 'refs', role: 'argument', bitStart: refBitStart, bitEnd: rb.mark(), label: `ref slots ${refIndices.join('/')} with sign bias ${refSignBias.join('/')}` },
        ],
      )

      const sizeStart = rb.mark()
      let found = -1
      for (let i = 0; i < 3; i++) {
        if (rb.bit()) {
          found = i
          break
        }
      }
      if (found >= 0) {
        const ref = requireRef(state?.refs, refIndices[found], 'size-from-reference')
        width = ref.width
        height = ref.height
        sizeFromRef = found
      } else {
        width = rb.read(16) + 1
        height = rb.read(16) + 1
      }
      if (rb.bit()) {
        renderWidth = rb.read(16) + 1
        renderHeight = rb.read(16) + 1
      } else {
        renderWidth = width
        renderHeight = height
      }
      allowHighPrecisionMv = rb.bit() === 1
      yield field(
        sizeStart,
        rb.mark(),
        `frame size ${width}×${height} (${sizeFromRef >= 0 ? `from reference ${sizeFromRef}` : 'coded'}), render ${renderWidth}×${renderHeight}`,
      )

      if (errorResilient) {
        refSignBias[0] = 0
        refSignBias[1] = 0
        refSignBias[2] = 0
      }
      const interpStart = rb.mark()
      if (rb.bit()) {
        interpolationFilter = 4
      } else {
        const literal = rb.read(2)
        interpolationFilter = [1, 0, 2, 3][literal]!
      }
      yield field(
        interpStart,
        rb.mark(),
        `interpolation filter: ${['eighttap', 'smooth', 'sharp', 'bilinear', 'switchable'][interpolationFilter]}`,
      )
    }
  }

  const miCols = miColsFor(width)
  const miRows = miRowsFor(height)

  let refreshFrameContext = false
  let frameParallelDecodingMode = false
  if (!errorResilient) {
    const ctxStart = rb.mark()
    refreshFrameContext = rb.bit() === 1
    frameParallelDecodingMode = rb.bit() === 1
    yield field(
      ctxStart,
      rb.mark(),
      `frame context: refresh ${refreshFrameContext ? 'yes' : 'no'}, frame-parallel ${frameParallelDecodingMode ? 'yes' : 'no'}`,
    )
  } else {
    refreshFrameContext = false
    frameParallelDecodingMode = true
  }
  const frameContextIdxStart = rb.mark()
  const codedFrameContextIdx = rb.read(2)
  // vp9_setup_past_independence forces context 0 for keyframes,
  // intra-only and error-resilient frames.
  const pastIndependent = keyFrame || intraOnly || errorResilient
  const frameContextIdx = pastIndependent ? 0 : codedFrameContextIdx
  yield field(frameContextIdxStart, rb.mark(), `frame context index ${codedFrameContextIdx}${pastIndependent ? ' (past-independent frame uses 0)' : ''}`, [], [
    { group: 'ctx', role: 'argument', bitStart: frameContextIdxStart, bitEnd: rb.mark(), label: `frame_context_idx ${codedFrameContextIdx}` },
  ])

  // ---- loop filter ----
  const lfStart = rb.mark()
  const filterLevel = rb.read(6)
  const sharpness = rb.read(3)
  const modeRefDeltaEnabled = rb.bit() === 1
  let modeRefDeltaUpdate = false
  const refDeltas = pastIndependent
    ? [1, 0, -1, -1]
    : [...(state?.lf.refDeltas ?? [0, 0, 0, 0])]
  const modeDeltas = pastIndependent
    ? [0, 0, 0, 0]
    : [...(state?.lf.modeDeltas ?? [0, 0, 0, 0])]
  if (modeRefDeltaEnabled) {
    modeRefDeltaUpdate = rb.bit() === 1
    if (modeRefDeltaUpdate) {
      for (let i = 0; i < 4; i++) {
        if (rb.bit()) refDeltas[i] = rb.signed(6)
      }
      for (let i = 0; i < 2; i++) {
        if (rb.bit()) modeDeltas[i] = rb.signed(6)
      }
    }
  }
  yield field(
    lfStart,
    rb.mark(),
    `loop filter: level ${filterLevel}, sharpness ${sharpness}, ref deltas ${refDeltas.join('/')}, mode deltas ${modeDeltas.join('/')}`,
  )

  // ---- quantization ----
  const quantStart = rb.mark()
  const baseQindex = rb.read(8)
  // VP9 codes each quant delta independently: a presence bit, then a
  // signed 4-bit value when present (there is no VP8-style
  // delta_q_present gate).
  const readDelta = (): number => (rb.bit() ? rb.signed(4) : 0)
  const yDcDeltaQ = readDelta()
  const uvDcDeltaQ = readDelta()
  const uvAcDeltaQ = readDelta()
  const lossless =
    baseQindex === 0 && yDcDeltaQ === 0 && uvDcDeltaQ === 0 && uvAcDeltaQ === 0
  yield field(
    quantStart,
    rb.mark(),
    `quantizer: base q ${baseQindex}, y_dc ${yDcDeltaQ}, uv_dc ${uvDcDeltaQ}, uv_ac ${uvAcDeltaQ}${lossless ? ' — lossless (WHT)' : ''}`,
  )

  // ---- segmentation ----
  // Feature data/masks are persistent state: a frame with
  // segmentation_update_data = 0 inherits them. Past-independent
  // frames clear them (vp9_setup_past_independence) before the
  // current header's optional update.
  const segStart = rb.mark()
  const segState = state?.segmentation
  const segPastIndependent = keyFrame || intraOnly || errorResilient
  const segmentation: Vp9SegmentationHeader = {
    enabled: rb.bit() === 1,
    updateMap: false,
    temporalUpdate: segState?.temporalUpdate ?? false,
    updateData: false,
    absDelta: segPastIndependent ? false : segState?.absDelta ?? false,
    featureData: segPastIndependent
      ? Array.from({ length: 8 }, () => [0, 0, 0, 0])
      : (segState?.featureData ?? Array.from({ length: 8 }, () => [0, 0, 0, 0])).map((r) => [...r]),
    featureMask: segPastIndependent
      ? Array.from({ length: 8 }, () => [0, 0, 0, 0])
      : (segState?.featureMask ?? Array.from({ length: 8 }, () => [0, 0, 0, 0])).map((r) => [...r]),
    treeProbs: [...(segState?.treeProbs ?? [255, 255, 255, 255, 255, 255, 255])],
    predProbs: [...(segState?.predProbs ?? [255, 255, 255])],
  }
  if (segmentation.enabled) {
    segmentation.updateMap = rb.bit() === 1
    if (segmentation.updateMap) {
      for (let i = 0; i < 7; i++) {
        segmentation.treeProbs[i] = rb.bit() ? rb.read(8) : 255
      }
      segmentation.temporalUpdate = rb.bit() === 1
      for (let i = 0; i < 3; i++) {
        segmentation.predProbs[i] = segmentation.temporalUpdate && rb.bit() ? rb.read(8) : 255
      }
    }
    segmentation.updateData = rb.bit() === 1
    if (segmentation.updateData) {
      segmentation.absDelta = rb.bit() === 1
      segmentation.featureData = Array.from({ length: 8 }, () => [0, 0, 0, 0])
      segmentation.featureMask = Array.from({ length: 8 }, () => [0, 0, 0, 0])
      for (let i = 0; i < 8; i++) {
        for (let j = 0; j < 4; j++) {
          const enabled = rb.bit() === 1
          if (!enabled) continue
          segmentation.featureMask[i]![j] = 1
          const maxValue = VP9_SEG_FEATURE_DATA_MAX[j]!
          let data = rb.read(getUnsignedBits(maxValue))
          if (data > maxValue) data = maxValue
          if (VP9_SEG_FEATURE_DATA_SIGNED[j] && rb.bit()) data = -data
          segmentation.featureData[i]![j] = data
        }
      }
    }
  }
  yield field(
    segStart,
    rb.mark(),
    `segmentation: ${segmentation.enabled ? 'enabled' : 'disabled'}${segmentation.updateMap ? `, map update (${segmentation.temporalUpdate ? 'temporal' : 'spatial'})` : ''}${segmentation.updateData ? ', feature data update' : ''}`,
  )

  // ---- tile info ----
  const tileStart = rb.mark()
  const bounds = vp9TileColumnBounds(miCols)
  let log2TileCols = bounds.min
  let remaining = bounds.max - bounds.min
  while (remaining-- > 0 && rb.bit()) log2TileCols++
  const log2TileRows = rb.bit() ? 1 + rb.bit() : 0
  const tileInfo = vp9TileInfo(miRows, miCols, log2TileCols, log2TileRows)
  yield field(
    tileStart,
    rb.mark(),
    `tiles: ${tileInfo.tileCols} column${tileInfo.tileCols === 1 ? '' : 's'} × ${tileInfo.tileRows} row${tileInfo.tileRows === 1 ? '' : 's'} (log2 ${log2TileCols}/${log2TileRows})`,
  )

  const sizeStart = rb.mark()
  const compressedHeaderSize = rb.read(16)
  if (compressedHeaderSize === 0) {
    throw new Error('VP9 compressed header size is zero')
  }
  yield field(sizeStart, rb.mark(), `compressed header size ${compressedHeaderSize} B`)
  // The uncompressed header ends mid-byte; libvpx's bit reader
  // rounds the byte count UP and the compressed header starts at the
  // next byte boundary (the remaining bits are padding).
  const compressedHeaderStart = (rb.mark() + 7) >> 3
  const compressedHeaderEnd = compressedHeaderStart + compressedHeaderSize
  if (compressedHeaderEnd > frameEnd) {
    throw new Error(
      `VP9 compressed header (${compressedHeaderSize} B) overruns the frame (${frameEnd - compressedHeaderStart} B available)`,
    )
  }

  const header: Vp9UncompressedHeader = {
    frameMarker: marker,
    profile,
    showExistingFrame: false,
    showExistingIndex: 0,
    frameType,
    showFrame,
    errorResilient,
    intraOnly,
    resetFrameContext,
    bitDepth,
    colorSpace,
    colorRange,
    subsamplingX,
    subsamplingY,
    width,
    height,
    renderWidth,
    renderHeight,
    refreshFrameFlags,
    refIndices,
    refSignBias,
    allowHighPrecisionMv,
    interpolationFilter,
    refreshFrameContext,
    frameParallelDecodingMode,
    frameContextIdx,
    loopFilter: {
      filterLevel,
      sharpness,
      modeRefDeltaEnabled,
      modeRefDeltaUpdate,
      refDeltas,
      modeDeltas,
    },
    quant: {
      baseQindex,
      yDcDeltaQ,
      uvDcDeltaQ,
      uvAcDeltaQ,
      lossless,
    },
    segmentation,
    tileInfo,
    compressedHeaderSize,
    compressedHeaderStart,
    compressedHeaderEnd,
    uncompressedStart: frameStart,
    uncompressedEnd: compressedHeaderStart,
    frameEnd,
    tileInfoBitStart: tileStart,
    tileInfoBitEnd: sizeStart,
    sizeFromRef,
  }
  return header
}

/** Convenience: parse without yielding (tests/tools). */
export function readVp9UncompressedHeader(
  bytes: Uint8Array,
  frameStart: number,
  frameEnd: number,
  state?: Vp9DecoderState,
): { header: Vp9UncompressedHeader; steps: DecodeStep[] } {
  const steps: DecodeStep[] = []
  const gen = parseVp9UncompressedHeader(bytes, frameStart, frameEnd, state)
  let r = gen.next()
  while (!r.done) {
    steps.push(r.value)
    r = gen.next()
  }
  return { header: r.value, steps }
}