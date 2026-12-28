/** APNG (Animated PNG) container and frame types. Kept type-only so the
 *  static PNG decoder, the lazy frame decoder and the UI can share them
 *  without runtime import cycles. */
import type { BlockModel } from '../model'
import type { DecodeStep } from '../steps'
import type { ScanlineInfo } from './decode-png'

export interface ApngDataPart {
  data: Uint8Array
  /** Absolute file offset of the first data byte (after fdAT's sequence). */
  dataStart: number
}

export interface ApngFrameEntry {
  /** Animation frame index; -1 is the separate default image. */
  index: number
  sequence: number
  width: number
  height: number
  x: number
  y: number
  delayNum: number
  delayDen: number
  /** 0 = none, 1 = background, 2 = previous. */
  disposeOp: number
  /** 0 = source, 1 = over. */
  blendOp: number
  byteStart: number
  byteEnd: number
  /** The frame's zlib stream, split across IDAT/fdAT chunk payloads. */
  dataParts: ApngDataPart[]
}

export interface ApngAnimation {
  numFrames: number
  /** 0 = loop forever. */
  numPlays: number
  /** True when the first fcTL precedes IDAT: IDAT is animation frame 0. */
  defaultImageIsFrame0: boolean
  frames: ApngFrameEntry[]
  /** The IDAT image when it is NOT part of the animation (index -1). */
  defaultImage: ApngFrameEntry
}

export interface PngFrameModel {
  kind: 'pngFrame'
  /** Animation frame index; -1 for the separate default image. */
  index: number
  memberIndex: number
  /** Timeline range when this frame is the active scope. */
  stepStart: number
  stepEnd: number
  /** True when `steps` are appended after the container steps. */
  appended: boolean
  byteStart: number
  byteEnd: number
  width: number
  height: number
  x: number
  y: number
  delayNum: number
  delayDen: number
  delayMs: number
  disposeOp: number
  blendOp: number
  /** The decoded frame rectangle, RGBA, before compositing. */
  rawPixels: Uint8Array
  /** The frame's filtered scanline stream (DEFLATE output). */
  filtered: Uint8Array
  scanlines: (ScanlineInfo & { stepIndex: number })[]
  blocks: BlockModel[]
  /** Canvas state before, during and after this frame. Empty for the
   *  separate default image (it is not part of the animation). */
  canvasBefore: Uint8Array
  canvasShown: Uint8Array
  canvasAfter: Uint8Array
  /** Steps appended after the container's (empty for the IDAT frame). */
  steps: DecodeStep[]
}