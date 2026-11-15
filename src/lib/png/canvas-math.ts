/**
 * Pure coordinate math for the zoomable pixel canvas — unit-tested without
 * a DOM. "Screen" space is the canvas container's CSS pixels; "image" space
 * is pixel coordinates in the decoded image.
 */

import { ADAM7_PASSES, passWidth } from '@/lib/png/pixels'

export const MIN_ZOOM = 0.05
export const MAX_ZOOM = 64
export const ZOOM_STEP = 1.25
/** Screen px per image pixel at which the pixel grid appears. */
export const GRID_THRESHOLD = 6

/** One zoom step toward a direction (+1 in, −1 out), clamped. */
export function zoomStep(zoom: number, direction: number): number {
  const stepped = direction >= 0 ? zoom * ZOOM_STEP : zoom / ZOOM_STEP
  return clampZoom(stepped)
}

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))
}

/** The scale that fits the image inside a container (no upscaling beyond 1×). */
export function fitScale(containerWidth: number, containerHeight: number, imageWidth: number, imageHeight: number): number {
  if (imageWidth <= 0 || imageHeight <= 0) return 1
  return Math.min(containerWidth / imageWidth, containerHeight / imageHeight)
}

export interface Viewport {
  /** Screen-space offset of the image origin (0,0). */
  offsetX: number
  offsetY: number
  zoom: number
}

export function screenToImage(
  viewport: Viewport,
  screenX: number,
  screenY: number,
): { x: number; y: number } {
  return {
    x: (screenX - viewport.offsetX) / viewport.zoom,
    y: (screenY - viewport.offsetY) / viewport.zoom,
  }
}

export function imageToScreen(
  viewport: Viewport,
  imageX: number,
  imageY: number,
): { x: number; y: number } {
  return {
    x: viewport.offsetX + imageX * viewport.zoom,
    y: viewport.offsetY + imageY * viewport.zoom,
  }
}

/**
 * Zoom-to-cursor: the image pixel under (screenX, screenY) before the zoom
 * must stay under it after. Returns the new viewport.
 */
export function zoomAt(
  viewport: Viewport,
  screenX: number,
  screenY: number,
  newZoom: number,
): Viewport {
  const zoom = clampZoom(newZoom)
  const image = screenToImage(viewport, screenX, screenY)
  return {
    zoom,
    offsetX: screenX - image.x * zoom,
    offsetY: screenY - image.y * zoom,
  }
}

/**
 * Clamp panning so the image stays reachable: the user can pan freely but
 * never lose the image entirely (at least a margin of it stays in view).
 */
export function clampPan(
  viewport: Viewport,
  containerWidth: number,
  containerHeight: number,
  imageWidth: number,
  imageHeight: number,
): Viewport {
  const margin = 80
  const scaledW = imageWidth * viewport.zoom
  const scaledH = imageHeight * viewport.zoom
  let { offsetX, offsetY } = viewport
  if (scaledW <= containerWidth) {
    // Center small images.
    offsetX = (containerWidth - scaledW) / 2
  } else {
    offsetX = Math.min(margin, Math.max(containerWidth - scaledW - margin, offsetX))
  }
  if (scaledH <= containerHeight) {
    offsetY = (containerHeight - scaledH) / 2
  } else {
    offsetY = Math.min(margin, Math.max(containerHeight - scaledH - margin, offsetY))
  }
  return { ...viewport, offsetX, offsetY }
}

/** The viewport for a fit-to-container view (centered). */
export function fitViewport(
  containerWidth: number,
  containerHeight: number,
  imageWidth: number,
  imageHeight: number,
): Viewport {
  const zoom = fitScale(containerWidth, containerHeight, imageWidth, imageHeight)
  return {
    zoom,
    offsetX: (containerWidth - imageWidth * zoom) / 2,
    offsetY: (containerHeight - imageHeight * zoom) / 2,
  }
}

/** The 1:1 viewport (top-left with a small inset). */
export function oneToOneViewport(): Viewport {
  const inset = 16
  return { zoom: 1, offsetX: inset, offsetY: inset }
}

/** Whether the pixel grid should be drawn at this zoom. */
export function gridVisible(zoom: number): boolean {
  return zoom >= GRID_THRESHOLD
}

export interface ScanlineLike {
  pass: number
  rowIndex: number
  filteredStart: number
  filteredEnd: number
  stepIndex: number
}

/**
 * Map a filtered-stream byte offset to its (row, x-in-row) cursor position.
 * Rows are fixed-length in the filtered stream (filter byte + row bytes),
 * so the byte's row is floor(offset / rowLength) and its position within
 * that row is offset % rowLength (0 = the filter byte itself).
 * Returns null when the offset precedes all scanlines.
 */
export function byteCursor(
  filteredOffset: number,
  scanlines: ScanlineLike[],
  interlaced: boolean,
  passRowLengths: number[],
): { scanline: ScanlineLike; x: number } | null {
  // Find the scanline whose filtered range contains the offset.
  for (const scanline of scanlines) {
    if (filteredOffset >= scanline.filteredStart && filteredOffset < scanline.filteredEnd) {
      const rowLength = interlaced ? passRowLengths[scanline.pass]! : scanline.filteredEnd - scanline.filteredStart
      const x = (filteredOffset - scanline.filteredStart) % rowLength
      return { scanline, x }
    }
  }
  return null
}

/** Geometry of a non-interlaced image: every pixel, row-major. */
const NON_INTERLACED_GEOMETRY = { xStart: 0, yStart: 0, xStep: 1, yStep: 1 }

export interface PixelCursor {
  /** Image-space pixel the byte is being written into. */
  x: number
  y: number
  /** The owning scanline. */
  scanline: ScanlineLike
  /** Byte offset within the row (0 = the filter byte). */
  byteInRow: number
  /** Total filtered bytes in the row (filter byte included). */
  rowBytes: number
  /** Pixels in the row (per-pass width for interlaced images). */
  rowPixels: number
}

export interface HighlightRect {
  /** Image row. */
  y: number
  /** First covered pixel x (image space). */
  x: number
  /** Number of covered pixels (a contiguous run). */
  w: number
}

/**
 * The pixels a filtered byte range [startByte, endByte) is being decoded
 * into — what the live decode highlight covers. A literal lights one pixel;
 * a long match lights a strip, possibly spanning rows (one rect per row).
 * Interlaced rows get one rect per covered pixel (their positions are
 * scattered, so a strip would cover undecoded pixels). The filter byte (row
 * byte 0) covers no pixels.
 */
export function highlightRects(
  startByte: number,
  endByte: number,
  scanlines: ScanlineLike[],
  image: {
    width: number
    height: number
    bitDepth: number
    channels: number
    interlaced: boolean
  },
): HighlightRect[] {
  const rects: HighlightRect[] = []
  if (endByte <= startByte) return rects
  const bitsPerPixel = Math.max(1, image.channels * image.bitDepth)
  for (const scanline of scanlines) {
    if (scanline.filteredEnd <= startByte) continue
    if (scanline.filteredStart >= endByte) break // scanlines are in stream order
    const geometry = image.interlaced ? ADAM7_PASSES[scanline.pass]! : NON_INTERLACED_GEOMETRY
    const y = geometry.yStart + scanline.rowIndex * geometry.yStep
    if (y < 0 || y >= image.height) continue
    const rowBytes = scanline.filteredEnd - scanline.filteredStart
    const rowPixels = passWidth(geometry, image.width)
    // Overlap of the range with this row's bytes, in row-relative coords.
    const d0 = Math.max(startByte, scanline.filteredStart) - scanline.filteredStart
    const d1 = Math.min(endByte, scanline.filteredEnd) - scanline.filteredStart
    // Data bytes are [1, rowBytes); pixel i covers data bits [i·bpp, (i+1)·bpp).
    const dataEnd = Math.min(d1, rowBytes)
    if (dataEnd <= 1) continue // only the filter byte — no pixels yet
    const b0 = Math.max(d0, 1)
    if (b0 >= dataEnd) continue
    const i0 = Math.floor(((b0 - 1) * 8) / bitsPerPixel)
    const i1 = Math.min(
      rowPixels - 1,
      Math.ceil(((dataEnd - 1) * 8) / bitsPerPixel) - 1,
    )
    if (i0 > i1) continue
    if (image.interlaced) {
      for (let i = i0; i <= i1; i++) {
        rects.push({ y, x: geometry.xStart + i * geometry.xStep, w: 1 })
      }
    } else {
      rects.push({ y, x: i0, w: i1 - i0 + 1 })
    }
  }
  return rects
}

/**
 * Exact mapping from a filtered-stream byte offset to the pixel it will
 * become. Searches ALL scanlines — the byte being written belongs to the
 * in-progress row, whose scanline step has not been emitted yet. The
 * filter byte is byte 0; data bytes map at `channels × bitDepth` bits per
 * pixel (sub-byte depths cover multiple pixels per byte).
 */
export function pixelCursor(
  filteredOffset: number,
  scanlines: ScanlineLike[],
  image: {
    width: number
    height: number
    bitDepth: number
    channels: number
    interlaced: boolean
  },
): PixelCursor | null {
  for (const scanline of scanlines) {
    if (filteredOffset < scanline.filteredStart || filteredOffset >= scanline.filteredEnd) {
      continue
    }
    const geometry = image.interlaced ? ADAM7_PASSES[scanline.pass]! : NON_INTERLACED_GEOMETRY
    const y = geometry.yStart + scanline.rowIndex * geometry.yStep
    if (y < 0 || y >= image.height) return null
    const rowPixels = passWidth(geometry, image.width)
    const rowBytes = scanline.filteredEnd - scanline.filteredStart
    const byteInRow = filteredOffset - scanline.filteredStart
    const bitsPerPixel = Math.max(1, image.channels * image.bitDepth)
    const pixelIndex =
      byteInRow === 0
        ? 0
        : Math.min(rowPixels - 1, Math.floor(((byteInRow - 1) * 8) / bitsPerPixel))
    return {
      x: geometry.xStart + pixelIndex * geometry.xStep,
      y,
      scanline,
      byteInRow,
      rowBytes,
      rowPixels,
    }
  }
  return null
}
