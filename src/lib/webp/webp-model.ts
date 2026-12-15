/**
 * WebpFileModel: the whole file decodes eagerly (like PNG). The output
 * tab shows the entropy-decoded residual stream (replayed from the step
 * log — the single source of truth), and the inverse transforms rebuild
 * the final RGBA pixels. The prefix code groups are the selectable
 * "blocks" of the Blocks & Codes tab.
 */
import { replayOutput } from '../model'
import type { DecodeStep, WebpCodeWhich } from '../steps'
import { decodeWebpSteps, type WebpDecodeResult, type WebpTransformInfo } from './decode-vp8l'
import { applyInverseTransforms, argbToRgba, type TransformRecord } from './transforms'

export interface WebpChunkModel {
  fourCC: string
  size: number
  byteStart: number
  padded: boolean
  stepIndex: number
}

export interface WebpTransformModel extends WebpTransformInfo {
  stepIndex: number
}

/** One prefix code group — the Blocks & Codes unit. */
export interface WebpGroupModel {
  kind: 'webpGroup'
  memberIndex: 0
  index: number
  /** Step log range of the group's five code reads [stepStart, stepEnd). */
  stepStart: number
  stepEnd: number
  /** Step indices of the five webp:code-table steps. */
  tableSteps: Partial<Record<WebpCodeWhich, number>>
}

export interface WebpRowModel {
  rowIndex: number
  residualStart: number
  residualEnd: number
  stepIndex: number
}

/** A decodable sub-image view: a transform's block map, the entropy
 *  image, or the palette. The ARGB pixels are raw — the view colors
 *  them per role (predictor modes, group indices, …). */
export interface WebpSubImageView {
  role: 'predictor' | 'color' | 'entropy' | 'palette'
  label: string
  width: number
  height: number
  argb: Uint32Array
  /** The step index at which each row completed decoding. */
  rows: { rowIndex: number; stepIndex: number }[]
}

export interface WebpFileModel {
  kind: 'webp'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  chunks: WebpChunkModel[]
  width: number
  height: number
  alphaIsUsed: boolean
  /** VP8L payload byte range. */
  byteStart: number
  byteEnd: number
  /** Transform records (bitstream order), with their steps. */
  transforms: WebpTransformModel[]
  metaPrefix: {
    present: boolean
    prefixBits: number
    mapWidth: number
    mapHeight: number
    numGroups: number
    map?: Uint32Array
  }
  colorCacheBits: number
  groups: WebpGroupModel[]
  /** Final RGBA pixels (post inverse transforms). */
  pixels: Uint8Array
  /** The residual image as RGBA (pre-transform), for the Image tab. */
  residual: Uint8Array
  /** The residual image's width (palette-packed when color-indexing). */
  residualWidth: number
  rows: WebpRowModel[]
  /** The sub-image views (transform maps, entropy image, palette). */
  subImages: WebpSubImageView[]
  /** The entropy-decoded pixel stream (BGRA per pixel). */
  output: Uint8Array
  error?: string
}

export function decodeWebp(bytes: Uint8Array, fileName: string): WebpFileModel {
  const steps: DecodeStep[] = []
  let result: WebpDecodeResult | null = null
  let globalError: string | undefined
  try {
    const gen = decodeWebpSteps(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    result = next.value
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'webp decode',
      message: globalError,
      description: `webp decode error: ${globalError}`,
    })
  }

  const chunks: WebpChunkModel[] = []
  const transforms: WebpTransformModel[] = []
  const rows: WebpRowModel[] = []
  const groups: WebpGroupModel[] = []
  // Code-reading steps of the main image, bucketed per group.
  const groupFirst = new Map<number, number>()
  const groupLast = new Map<number, number>()
  const tableSteps = new Map<string, number>()

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    switch (step.type) {
      case 'webp:chunk':
        chunks.push({
          fourCC: step.fourCC,
          size: step.size,
          byteStart: step.byteStart,
          padded: step.padded,
          stepIndex: i,
        })
        break
      case 'webp:transform': {
        const record = result?.transforms[step.index]
        if (record) {
          transforms.push({ ...record, stepIndex: i })
        }
        break
      }
      case 'webp:scanline':
        rows.push({
          rowIndex: step.rowIndex,
          residualStart: step.residualStart,
          residualEnd: step.residualEnd,
          stepIndex: i,
        })
        break
      case 'webp:simple-code':
      case 'webp:cl-length':
      case 'webp:code-length':
      case 'webp:code-length-repeat':
        if (step.image === 'main') {
          groupFirst.set(step.groupIndex, Math.min(groupFirst.get(step.groupIndex) ?? i, i))
          groupLast.set(step.groupIndex, Math.max(groupLast.get(step.groupIndex) ?? i, i))
        }
        break
      case 'webp:code-table':
        if (step.image === 'main') {
          groupFirst.set(step.groupIndex, Math.min(groupFirst.get(step.groupIndex) ?? i, i))
          groupLast.set(step.groupIndex, Math.max(groupLast.get(step.groupIndex) ?? i, i))
          tableSteps.set(`${step.groupIndex}:${step.which}`, i)
        }
        break
    }
  }
  const groupIndices = [...groupFirst.keys()].sort((a, b) => a - b)
  for (const g of groupIndices) {
    groups.push({
      kind: 'webpGroup',
      memberIndex: 0,
      index: g,
      stepStart: groupFirst.get(g)!,
      stepEnd: groupLast.get(g)! + 1,
      tableSteps: {
        green: tableSteps.get(`${g}:green`),
        red: tableSteps.get(`${g}:red`),
        blue: tableSteps.get(`${g}:blue`),
        alpha: tableSteps.get(`${g}:alpha`),
        dist: tableSteps.get(`${g}:dist`),
      },
    })
  }
  // The last group's log extends over the pixel data it decodes — the
  // Blocks & Codes tab keeps its selection instead of going blank once
  // the image data starts (pixel steps refine it to their own group).
  if (groups.length > 0) {
    groups[groups.length - 1]!.stepEnd = steps.length
  }

  // Sub-image views: per-role row completion, reconstructed from the
  // sub-image pixel steps (positions grow strictly in scan-line order).
  const roleWidth = new Map<string, number>()
  if (result) {
    for (const t of result.transforms) {
      if (t.type === 'predictor' || t.type === 'cross-color') {
        roleWidth.set(t.type === 'predictor' ? 'predictor' : 'color', t.mapWidth ?? 1)
      }
    }
    if (result.metaPrefix.present) roleWidth.set('entropy', result.metaPrefix.mapWidth)
    const paletteT = result.transforms.find((t) => t.type === 'color-indexing')
    if (paletteT) roleWidth.set('palette', paletteT.colorTableSize ?? 1)
  }
  const roleRows = new Map<string, { rowIndex: number; stepIndex: number }[]>()
  const roleCursor = new Map<string, number>()
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    if (
      step.type !== 'webp:pixel:literal' &&
      step.type !== 'webp:pixel:cache' &&
      step.type !== 'webp:pixel:copy'
    ) {
      continue
    }
    if (step.image === 'main') continue
    const w = roleWidth.get(step.image)
    if (!w) continue
    const posStart = step.y * w + step.x
    const posEnd = posStart + (step.type === 'webp:pixel:copy' ? step.length : 1)
    const endRow = Math.floor((posEnd - 1) / w)
    const rows = roleRows.get(step.image) ?? (roleRows.set(step.image, []), roleRows.get(step.image)!)
    let cursor = roleCursor.get(step.image) ?? 0
    while (cursor <= endRow) {
      rows.push({ rowIndex: cursor, stepIndex: i })
      cursor++
    }
    roleCursor.set(step.image, cursor)
  }

  const subImages: WebpSubImageView[] = []
  if (result) {
    for (const t of result.transforms) {
      if ((t.type === 'predictor' || t.type === 'cross-color') && t.map) {
        subImages.push({
          role: t.type === 'predictor' ? 'predictor' : 'color',
          label: t.type === 'predictor' ? 'predictor map' : 'color map',
          width: t.mapWidth ?? 1,
          height: t.mapHeight ?? 1,
          argb: t.map,
          rows: roleRows.get(t.type === 'predictor' ? 'predictor' : 'color') ?? [],
        })
      }
      if (t.type === 'color-indexing' && t.palette) {
        subImages.push({
          role: 'palette',
          label: 'palette',
          width: t.colorTableSize ?? t.palette.length,
          height: 1,
          argb: t.palette,
          rows: roleRows.get('palette') ?? [],
        })
      }
    }
    if (result.metaPrefix.present && result.metaPrefix.map) {
      subImages.push({
        role: 'entropy',
        label: 'entropy image',
        width: result.metaPrefix.mapWidth,
        height: result.metaPrefix.mapHeight,
        argb: result.metaPrefix.map,
        rows: roleRows.get('entropy') ?? [],
      })
    }
  }

  // Replay the residual stream from the step log, then verify it matches
  // what the decoder itself produced (the single-source-of-truth check).
  let output: Uint8Array = new Uint8Array(0)
  let pixels: Uint8Array = new Uint8Array(0)
  let residual: Uint8Array = new Uint8Array(0)
  if (result) {
    output = replayOutput(bytes, steps)
    const expected = new Uint8Array(result.pixels.length * 4)
    for (let i = 0; i < result.pixels.length; i++) {
      const px = result.pixels[i]!
      expected[i * 4] = px & 0xff
      expected[i * 4 + 1] = (px >>> 8) & 0xff
      expected[i * 4 + 2] = (px >>> 16) & 0xff
      expected[i * 4 + 3] = (px >>> 24) & 0xff
    }
    if (output.length !== expected.length || !output.every((b, i) => b === expected[i])) {
      globalError = `internal: step-log replay does not match the decoded pixels (${output.length} vs ${expected.length} bytes)`
    }
    const final = applyInverseTransforms(
      result.pixels,
      result.transforms as TransformRecord[],
      result.height,
    )
    pixels = argbToRgba(final, result.width, result.height)
    residual = argbToRgba(result.pixels, result.residualWidth, result.height)
  }

  return {
    kind: 'webp',
    fileName,
    fileSize: bytes.length,
    steps,
    chunks,
    width: result?.width ?? 0,
    height: result?.height ?? 0,
    alphaIsUsed: result?.alphaIsUsed ?? false,
    byteStart: result?.byteStart ?? 0,
    byteEnd: result?.byteEnd ?? 0,
    transforms: result ? transforms : [],
    metaPrefix:
      result?.metaPrefix ?? { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
    colorCacheBits: result?.colorCacheBits ?? 0,
    groups,
    pixels,
    residual,
    residualWidth: result?.residualWidth ?? 0,
    rows,
    subImages,
    output,
    error: globalError,
  }
}
