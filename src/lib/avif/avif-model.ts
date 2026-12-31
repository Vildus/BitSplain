/**
 * AVIF file model: the ISO-BMFF item graph (eager, core-safe) plus
 * helpers that resolve an item's bytes. Coded AV1 payloads are decoded
 * lazily by the AV1 codec chunk; this module never imports it.
 */
import type { DecodeStep } from '../steps'
import type { Av1VideoSampleModel } from '../av1/model'
import type { Av1ColorConfig } from '../av1/sequence-header'
import { decodeMp4Steps, type Mp4BoxNode, type Mp4Track } from '../mp4/decode-mp4'
import {
  AVIF_ALPHA_URN,
  type AvifItem,
  type AvifItemParseResult,
  type AvifProperty,
  type AvifPropertyData,
} from './avif-container'

export interface AvifFileModel {
  kind: 'avif'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  brand: string
  boxes: Mp4BoxNode[]
  items: AvifItem[]
  primaryItemId: number
  properties: AvifProperty[]
  /** Image-sequence tracks (the `pict` color track and any `auxv`
   *  auxiliary track). Still AVIF uses items; avis uses these. */
  tracks: Mp4Track[]
  /** idat payload start (construction method 1), when present. */
  idatPayloadStart: number | null
  timescale: number
  durationSec: number
  /** The file declares the avis image-sequence brand. */
  sequenceBrand: boolean
  error?: string
}

function fourCCAt(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
}

/** Check a brand only inside the declared ftyp box (never the payload). */
function hasFtypBrand(bytes: Uint8Array, wanted: string): boolean {
  if (bytes.length < 12 || fourCCAt(bytes, 4) !== 'ftyp') return false
  const declared = bytes[0]! * 0x1000000 + (bytes[1]! << 16) + (bytes[2]! << 8) + bytes[3]!
  const end = declared >= 16 && declared <= bytes.length ? declared : Math.min(bytes.length, 16)
  if (fourCCAt(bytes, 8) === wanted) return true
  if (bytes.length < 16) return false
  for (let at = 16; at + 4 <= end; at += 4) {
    if (fourCCAt(bytes, at) === wanted) return true
  }
  return false
}

function assignBoxSteps(boxes: Mp4BoxNode[], steps: DecodeStep[]): void {
  const preorder: Mp4BoxNode[] = []
  const walk = (nodes: Mp4BoxNode[]): void => {
    for (const node of nodes) {
      preorder.push(node)
      if (node.children) walk(node.children)
    }
  }
  walk(boxes)
  let i = 0
  for (let s = 0; s < steps.length; s++) {
    if (steps[s]!.type !== 'mp4:box') continue
    const node = preorder[i++]
    if (node) node.stepIndex = s
  }
}

export function decodeAvif(bytes: Uint8Array, fileName: string): AvifFileModel {
  const steps: DecodeStep[] = []
  const sequenceBrand = hasFtypBrand(bytes, 'avis')
  let container: import('../mp4/decode-mp4').Mp4Container | null = null
  let parseError: string | undefined
  try {
    const gen = decodeMp4Steps(bytes, { itemMode: true, sequenceBrand })
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    container = next.value
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    parseError = message
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'avif container',
      message,
      description: `AVIF decode error: ${message}`,
    })
  }

  const avif: AvifItemParseResult | undefined = container?.avif
  if (container) assignBoxSteps(container.boxes, steps)
  const primaryItemId = avif?.primaryItemId ?? 0
  let error: string | undefined = parseError
  if (
    !error &&
    sequenceBrand &&
    (avif?.items.length ?? 0) === 0 &&
    (container?.tracks.length ?? 0) === 0
  ) {
    error = 'AVIF image sequence (avis) has no still items and no tracks (named rejection)'
  }
  return {
    kind: 'avif',
    fileName,
    fileSize: bytes.length,
    steps,
    brand: container?.brand ?? '',
    boxes: container?.boxes ?? [],
    items: avif?.items ?? [],
    primaryItemId,
    properties: avif?.properties ?? [],
    tracks: container?.tracks ?? [],
    idatPayloadStart: avif?.idatPayloadStart ?? null,
    timescale: container?.timescale ?? 0,
    durationSec:
      container && container.timescale > 0 ? container.duration / container.timescale : 0,
    sequenceBrand,
    error,
  }
}

export function avifItem(model: AvifFileModel, id: number): AvifItem | null {
  return model.items.find((item) => item.id === id) ?? null
}

export function avifPrimaryItem(model: AvifFileModel): AvifItem | null {
  return avifItem(model, model.primaryItemId)
}

export function avifItemProperty(
  item: AvifItem,
  type: AvifPropertyData['type'],
): AvifProperty | undefined {
  return item.properties.find((p) => p.data.type === type)
}

export function avifItemDimensions(item: AvifItem): { width: number; height: number } | null {
  const ispe = item.properties.find((p) => p.data.type === 'ispe')?.data
  return ispe && ispe.type === 'ispe' ? { width: ispe.width, height: ispe.height } : null
}

export function avifItemIsAlpha(item: AvifItem): boolean {
  return item.properties.some(
    (p) => p.data.type === 'auxC' && p.data.auxType === AVIF_ALPHA_URN,
  )
}

/** The alpha auxiliary item that points at this master through auxl. */
export function avifAlphaFor(item: AvifItem, items: AvifItem[]): AvifItem | null {
  for (const other of items) {
    if (!avifItemIsAlpha(other)) continue
    if (other.references.some((r) => r.type === 'auxl' && r.toIds.includes(item.id))) return other
  }
  return null
}

export interface AvifByteRange {
  /** Absolute byte offset in the AVIF file. */
  offset: number
  length: number
}

/** Resolve an item's extents to absolute file ranges. Construction
 *  method 0 is file offsets; method 1 is idat-relative (already made
 *  absolute by the item parser); method 2 (item offset) and external
 *  data references are named rejections, never guesses. */
export function avifItemByteRanges(
  item: AvifItem,
  fileSize: number,
  idatPayloadStart: number | null,
): AvifByteRange[] {
  const location = item.location
  if (!location) throw new Error(`AVIF item ${item.id} has no iloc location (named rejection)`)
  if (location.dataReferenceIndex !== 0) {
    throw new Error(
      `AVIF item ${item.id} uses external data reference ${location.dataReferenceIndex} (named rejection)`,
    )
  }
  if (location.constructionMethod === 2) {
    throw new Error(`AVIF item ${item.id} uses construction method 2 (item offset), which is not implemented (named rejection)`)
  }
  if (location.constructionMethod === 1 && idatPayloadStart === null) {
    throw new Error(`AVIF item ${item.id} is stored in idat, but the file has no idat box (named rejection)`)
  }
  if (location.constructionMethod !== 0 && location.constructionMethod !== 1) {
    throw new Error(
      `AVIF item ${item.id} uses construction method ${location.constructionMethod} (named rejection)`,
    )
  }
  const ranges: AvifByteRange[] = []
  for (const extent of location.extents) {
    const offset = extent.offset
    if (extent.length <= 0) {
      throw new Error(`AVIF item ${item.id} has a zero-length extent (named rejection)`)
    }
    if (offset < 0 || offset + extent.length > fileSize) {
      throw new Error(
        `AVIF item ${item.id} extent [${offset}, ${offset + extent.length}) lies outside the file (named rejection)`,
      )
    }
    ranges.push({ offset, length: extent.length })
  }
  if (ranges.length === 0) {
    throw new Error(`AVIF item ${item.id} has no extents (named rejection)`)
  }
  return ranges
}

export function avifItemTypeName(type: string): string {
  switch (type) {
    case 'av01':
      return 'AV1 image'
    case 'grid':
      return 'grid image'
    case 'iovl':
      return 'overlay image'
    case 'iden':
      return 'identity image'
    case 'Exif':
      return 'Exif metadata'
    case 'mime':
      return 'MIME metadata'
    default:
      return type
  }
}
export interface AvifGridInfo {
  version: number
  flags: number
  rows: number
  columns: number
  width: number
  height: number
}

export interface AvifDecodedTile {
  itemId: number
  x: number
  y: number
  width: number
  height: number
  model: Av1VideoSampleModel
}

export interface AvifComposedImage {
  itemId: number
  width: number
  height: number
  color: Av1ColorConfig
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
  /** One alpha sample per output pixel, when the color image has an
   *  AVIF alpha auxiliary item. Straight (non-premultiplied) alpha. */
  alpha?: Uint8Array
  /** The color item has a `prem` reference to this alpha, so the coded
   *  RGB is premultiplied and must be unpremultiplied for display. */
  alphaPremultiplied?: boolean
  tiles: AvifDecodedTile[]
  grid: AvifGridInfo
}

function gatherItemBytes(bytes: Uint8Array, ranges: AvifByteRange[]): Uint8Array {
  const total = ranges.reduce((sum, range) => sum + range.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const range of ranges) {
    out.set(bytes.subarray(range.offset, range.offset + range.length), at)
    at += range.length
  }
  return out
}

/** Parse a grid derived image item's 8-byte-plus descriptor. The
 *  descriptor lives in the item payload, not in a property box. */
export function parseAvifGrid(
  bytes: Uint8Array,
  ranges: AvifByteRange[],
): AvifGridInfo {
  const data = gatherItemBytes(bytes, ranges)
  if (data.length < 8) throw new Error('AVIF grid item payload is truncated (named rejection)')
  const version = data[0]!
  const flags = data[1]!
  const rows = data[2]! + 1
  const columns = data[3]! + 1
  const wide = (flags & 1) === 1
  const needed = wide ? 12 : 8
  if (data.length < needed) throw new Error('AVIF grid dimensions are truncated (named rejection)')
  const width = wide
    ? ((data[4]! << 24) | (data[5]! << 16) | (data[6]! << 8) | data[7]!) >>> 0
    : (data[4]! << 8) | data[5]!
  const height = wide
    ? ((data[8]! << 24) | (data[9]! << 16) | (data[10]! << 8) | data[11]!) >>> 0
    : (data[6]! << 8) | data[7]!
  if (version !== 0) {
    throw new Error(`AVIF grid version ${version} is not supported (named rejection)`)
  }
  if (rows <= 0 || columns <= 0 || width <= 0 || height <= 0) {
    throw new Error('AVIF grid has invalid dimensions (named rejection)')
  }
  return { version, flags, rows, columns, width, height }
}

/** Compose decoded AV1 tiles into the grid's YUV canvas. Tiles are
 *  independent coded pictures; only the exposed right/bottom edges are
 *  cropped, and the chroma planes keep their real subsampled
 *  (or full-resolution 4:4:4) dimensions. */
export function composeAvifYuv(
  itemId: number,
  grid: AvifGridInfo,
  tiles: AvifDecodedTile[],
  color: Av1ColorConfig,
): AvifComposedImage {
  if (tiles.length !== grid.rows * grid.columns) {
    throw new Error(
      `AVIF grid ${itemId} references ${tiles.length} tiles, expected ${grid.rows * grid.columns} (named rejection)`,
    )
  }
  const width = grid.width
  const height = grid.height
  if (width > 32768 || height > 32768 || width * height > 268435456) {
    throw new Error(
      `AVIF grid ${itemId} is ${width}×${height}, beyond the 32768-pixel dimension / 268435456-pixel area limit (named rejection)`,
    )
  }
  // Monochrome has no chroma planes; the sequence parser's
  // subsampling fields are 1/1 placeholders, not real chroma geometry.
  const ssX = color.monoChrome ? 0 : color.subsamplingX
  const ssY = color.monoChrome ? 0 : color.subsamplingY
  const chromaWidth = (width + (1 << ssX) - 1) >> ssX
  const chromaHeight = (height + (1 << ssY) - 1) >> ssY
  const y = new Uint8Array(width * height)
  const u = new Uint8Array(chromaWidth * chromaHeight)
  const v = new Uint8Array(chromaWidth * chromaHeight)
  for (const tile of tiles) {
    if (tile.x < 0 || tile.y < 0 || tile.x >= width || tile.y >= height) {
      throw new Error(`AVIF grid ${itemId} has a tile outside the output canvas (named rejection)`)
    }
    if ((ssX && (tile.x & 1) !== 0) || (ssY && (tile.y & 1) !== 0)) {
      throw new Error(
        `AVIF grid ${itemId} places a subsampled tile at odd origin ${tile.x},${tile.y} (named rejection)`,
      )
    }
    if (tile.model.width !== tile.width || tile.model.height !== tile.height) {
      throw new Error(
        `AVIF grid ${itemId} tile ${tile.itemId} is ${tile.model.width}×${tile.model.height}, expected ${tile.width}×${tile.height} (named rejection)`,
      )
    }
    const w = Math.min(tile.width, width - tile.x)
    const h = Math.min(tile.height, height - tile.y)
    if (w <= 0 || h <= 0) continue
    const cw = (w + (1 << ssX) - 1) >> ssX
    const ch = (h + (1 << ssY) - 1) >> ssY
    const tileChromaWidth = (tile.width + (1 << ssX) - 1) >> ssX
    for (let row = 0; row < h; row++) {
      y.set(
        tile.model.y.subarray(row * tile.width, row * tile.width + w),
        (tile.y + row) * width + tile.x,
      )
    }
    for (let row = 0; row < ch; row++) {
      const dst = ((tile.y >> ssY) + row) * chromaWidth + (tile.x >> ssX)
      u.set(tile.model.u.subarray(row * tileChromaWidth, row * tileChromaWidth + cw), dst)
      v.set(tile.model.v.subarray(row * tileChromaWidth, row * tileChromaWidth + cw), dst)
    }
  }
  return { itemId, width, height, color, y, u, v, tiles, grid }
}

/** Compose monochrome alpha tiles into the grid's output canvas. The
 *  tile models are AV1 monochrome pictures, so only their luma plane is
 *  meaningful; no chroma geometry is involved (odd origins are legal). */
export function composeAvifAlpha(
  itemId: number,
  grid: AvifGridInfo,
  tiles: AvifDecodedTile[],
): Uint8Array {
  if (tiles.length !== grid.rows * grid.columns) {
    throw new Error(
      `AVIF alpha grid ${itemId} references ${tiles.length} tiles, expected ${grid.rows * grid.columns} (named rejection)`,
    )
  }
  const width = grid.width
  const height = grid.height
  if (width > 32768 || height > 32768 || width * height > 268435456) {
    throw new Error(
      `AVIF alpha grid ${itemId} is ${width}×${height}, beyond the 32768-pixel dimension / 268435456-pixel area limit (named rejection)`,
    )
  }
  const out = new Uint8Array(width * height)
  for (const tile of tiles) {
    if (tile.x < 0 || tile.y < 0 || tile.x >= width || tile.y >= height) {
      throw new Error(`AVIF alpha grid ${itemId} has a tile outside the output canvas (named rejection)`)
    }
    if (tile.model.width !== tile.width || tile.model.height !== tile.height) {
      throw new Error(
        `AVIF alpha grid ${itemId} tile ${tile.itemId} is ${tile.model.width}×${tile.model.height}, expected ${tile.width}×${tile.height} (named rejection)`,
      )
    }
    const w = Math.min(tile.width, width - tile.x)
    const h = Math.min(tile.height, height - tile.y)
    if (w <= 0 || h <= 0) continue
    for (let row = 0; row < h; row++) {
      out.set(
        tile.model.y.subarray(row * tile.width, row * tile.width + w),
        (tile.y + row) * width + tile.x,
      )
    }
  }
  return out
}

export interface AvifRowReveal {
  /** Output-canvas row. */
  y: number
  /** Timeline step at which this row's tile is complete. */
  step: number
  /** Index into the composed tile list. */
  tile: number
}

/** Per-output-row reveal steps for a composed grid. AV1 emits one
 *  `av1:row` per SUPERBLOCK row, not per pixel row: `miRow` is in 4px
 *  MI units and `sbSize` is the pixel height (64 or 128). A map keyed
 *  by `miRow` alone leaves most rows on the step-0 fallback and makes
 *  the completed-row prefix stop at the first future superblock row. */
export function avifRowRevealRecords(
  sample: Av1VideoSampleModel,
  composed: AvifComposedImage,
): AvifRowReveal[] {
  const out: AvifRowReveal[] = []
  for (let i = 0; i < composed.tiles.length; i++) {
    const tile = composed.tiles[i]!
    const member = sample.members?.[i] ?? (i === 0 ? sample : undefined)
    if (!member) continue
    const rowSteps = new Map<number, number>()
    for (let at = member.stepStart; at < member.stepEnd && at < member.steps.length; at++) {
      const step = member.steps[at]!
      if (step.type !== 'av1:row') continue
      const start = step.miRow * 4
      const sb = step.sbSize ?? member.sbSize ?? 64
      const end = Math.min(tile.height, start + sb)
      for (let y = start; y < end; y++) {
        const previous = rowSteps.get(y) ?? -1
        if (at > previous) rowSteps.set(y, at)
      }
    }
    let lastStep = member.stepStart
    for (let y = 0; y < tile.height; y++) {
      const step = rowSteps.get(y) ?? lastStep
      lastStep = step
      out.push({ y: tile.y + y, step, tile: i })
    }
  }
  return out
}
