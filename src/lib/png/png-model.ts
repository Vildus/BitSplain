/**
 * PNGFileModel: the structural model aggregated from the step log —
 * chunks, scanlines, and the decoded pixels for the Image tab.
 */
import { replayOutput, buildBlocksFromSteps } from '../model'
import type { BlockModel } from '../model'
import type { DecodeStep } from '../steps'
import { decodePngSteps } from './decode-png'
import type { ChunkInfo, ScanlineInfo } from './decode-png'
import type { PngImageInfo, PngPalette, TrnsKey } from './pixels'
import type { ApngAnimation, PngFrameModel } from './apng-types'

export interface PngFileModel {
  kind: 'png'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  chunks: ChunkInfo[]
  info: PngImageInfo
  palette: PngPalette | null
  trns: TrnsKey | null
  scanlines: (ScanlineInfo & { stepIndex: number })[]
  /** RGBA8 pixels of the IDAT image (16-bit depths downsampled). */
  pixels: Uint8Array
  /** The IDAT image's filtered byte stream (the DEFLATE output). */
  filtered: Uint8Array
  /** Deflate blocks inside the IDAT stream (Blocks & Codes tab). */
  blocks: BlockModel[]
  apng: boolean
  /** APNG frame table; absent for a static PNG. */
  animation?: ApngAnimation
  /** Lazily decoded APNG frames (bounded by openApngFrame). */
  frames: Map<number, PngFrameModel>
  /** The IDAT default image as a frame-like record (separate from the
   *  animation when the first fcTL follows IDAT). */
  defaultFrame?: PngFrameModel
  /** Step range of the IDAT zlib/scanline decode inside `steps`. */
  idatStepStart: number
  idatStepEnd: number
  error?: string
}

/** Decode a whole PNG: drain the generator, aggregate the model. */
export function decodePng(bytes: Uint8Array, fileName: string): PngFileModel {
  const steps: DecodeStep[] = []
  const gen = decodePngSteps(bytes)
  let result: import('./decode-png').PngDecodeResult
  let globalError: string | undefined

  let next = gen.next()
  while (!next.done) {
    steps.push(next.value)
    next = gen.next()
  }
  result = next.value

  // Scanline steps get their step index recorded on the model.
  const scanlines: (ScanlineInfo & { stepIndex: number })[] = []
  let chunkCursor = 0
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    if (step.type === 'png:scanline') {
      scanlines.push({
        pass: step.pass,
        rowIndex: step.rowIndex,
        filterType: step.filterType as ScanlineInfo['filterType'],
        filteredStart: step.filteredStart,
        filteredEnd: step.filteredEnd,
        stepIndex: i,
      })
    } else if (step.type === 'png:chunk') {
      // Chunk steps are yielded in the same order chunks are collected.
      if (chunkCursor < result.chunks.length) {
        result.chunks[chunkCursor]!.stepIndex = i
        chunkCursor++
      }
    }
  }

  const errorStep = steps.find((s) => s.type === 'decode:error')
  if (errorStep && errorStep.type === 'decode:error') {
    globalError = errorStep.message
  }

  // The IDAT zlib/scanline walk is the one image decode in the container
  // steps. APNG's separate fdAT frames append their own steps later.
  let idatStepStart = steps.findIndex((s) => s.type === 'zlib:header-field')
  if (idatStepStart < 0) idatStepStart = steps.length
  let idatStepEnd = idatStepStart
  for (let i = idatStepStart; i < steps.length; i++) {
    if (steps[i]!.type === 'zlib:adler-check') idatStepEnd = i + 1
  }

  return {
    kind: 'png',
    fileName,
    fileSize: bytes.length,
    steps,
    chunks: result.chunks,
    info: result.info,
    palette: result.palette,
    trns: result.trns,
    scanlines: scanlines.length > 0 ? scanlines : result.scanlines.map((s) => ({ ...s, stepIndex: -1 })),
    pixels: result.pixels,
    filtered: result.filtered.length > 0 ? result.filtered : replayOutput(bytes, steps),
    blocks: buildBlocksFromSteps(steps),
    apng: result.apng,
    animation: result.animation,
    frames: new Map(),
    idatStepStart,
    idatStepEnd,
    error: globalError,
  }
}
