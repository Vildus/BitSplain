/**
 * PNG pixel assembly: sample unpacking (1/2/4/16-bit), color-type expansion
 * to RGBA8, palette/tRNS handling, and Adam7 pass geometry
 * (W3C PNG 3rd edition, §4.5, §6.1, §8).
 */

export type ColorType = 0 | 2 | 3 | 4 | 6

export const COLOR_TYPE_NAMES: Record<ColorType, string> = {
  0: 'greyscale',
  2: 'truecolour (RGB)',
  3: 'indexed-colour (palette)',
  4: 'greyscale with alpha',
  6: 'truecolour with alpha (RGBA)',
}

/** Valid bit depths per color type (§6.1 table). */
export function isValidBitDepth(colorType: ColorType, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return [1, 2, 4, 8, 16].includes(bitDepth)
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16
    case 3:
      return [1, 2, 4, 8].includes(bitDepth)
  }
}

/** Samples per pixel per color type. */
export function channelsPerPixel(colorType: ColorType): number {
  switch (colorType) {
    case 0:
      return 1
    case 2:
      return 3
    case 3:
      return 1
    case 4:
      return 2
    case 6:
      return 4
  }
}

/** Bytes per pixel (whole bytes only; sub-byte depths pack). */
export function bytesPerPixel(bitDepth: number, colorType: ColorType): number {
  return (channelsPerPixel(colorType) * bitDepth + 7) >>> 3
}

/** Bytes in one scanline's pixel data (without the filter byte). */
export function scanlineByteLength(
  width: number,
  bitDepth: number,
  colorType: ColorType,
): number {
  const bits = width * channelsPerPixel(colorType) * bitDepth
  return (bits + 7) >>> 3
}

// --- Adam7 interlacing (§8.2) ---

export interface PassGeometry {
  xStart: number
  yStart: number
  xStep: number
  yStep: number
}

/** The seven Adam7 passes: offsets and strides. */
export const ADAM7_PASSES: readonly PassGeometry[] = [
  { xStart: 0, yStart: 0, xStep: 8, yStep: 8 },
  { xStart: 4, yStart: 0, xStep: 8, yStep: 8 },
  { xStart: 0, yStart: 4, xStep: 4, yStep: 8 },
  { xStart: 2, yStart: 0, xStep: 4, yStep: 4 },
  { xStart: 0, yStart: 2, xStep: 2, yStep: 4 },
  { xStart: 1, yStart: 0, xStep: 2, yStep: 2 },
  { xStart: 0, yStart: 1, xStep: 1, yStep: 2 },
]

export function passWidth(geometry: PassGeometry, imageWidth: number): number {
  return Math.floor((imageWidth - geometry.xStart + geometry.xStep - 1) / geometry.xStep)
}

export function passHeight(geometry: PassGeometry, imageHeight: number): number {
  return Math.floor((imageHeight - geometry.yStart + geometry.yStep - 1) / geometry.yStep)
}

/**
 * Sub-byte sample extraction from a packed scanline. For bit depths < 8,
 * samples are packed MSB-first within each byte (§7.2); depth 16 is
 * big-endian two bytes per sample.
 */
export function readSample(
  row: Uint8Array,
  sampleIndex: number,
  bitDepth: number,
): number {
  if (bitDepth === 8) return row[sampleIndex]!
  if (bitDepth === 16) {
    const byteIndex = sampleIndex * 2
    return ((row[byteIndex]! << 8) | row[byteIndex + 1]!) >>> 0
  }
  const bitsPerRow = row.length * 8
  const bitStart = sampleIndex * bitDepth
  if (bitStart + bitDepth > bitsPerRow) return 0
  const byteIndex = bitStart >>> 3
  const bitOffset = bitStart & 7
  const byte = row[byteIndex]!
  switch (bitDepth) {
    case 1:
      return (byte >>> (7 - bitOffset)) & 1
    case 2:
      return bitOffset <= 6 ? (byte >>> (6 - bitOffset)) & 3 : ((byte & 3) | ((row[byteIndex + 1]! >>> 7) << 2)) & 3
    case 4:
      return bitOffset <= 4 ? (byte >>> (4 - bitOffset)) & 0xf : ((byte & 0xf) << 4 | (row[byteIndex + 1]! >>> 4)) & 0xf
    default:
      throw new Error(`unsupported bit depth ${bitDepth}`)
  }
}

/** Scale a sample of arbitrary depth to 8 bits for display. */
export function sampleTo8Bit(value: number, bitDepth: number): number {
  switch (bitDepth) {
    case 1:
      return value ? 255 : 0
    case 2:
      return (value * 255) / 3
    case 4:
      return (value * 255) / 15
    case 8:
      return value
    case 16:
      return value >>> 8
    default:
      throw new Error(`unsupported bit depth ${bitDepth}`)
  }
}

export interface PngImageInfo {
  width: number
  height: number
  bitDepth: number
  colorType: ColorType
  interlaced: boolean
}

export interface PngPalette {
  /** RGB triplets, 3 bytes per entry. */
  rgb: Uint8Array
  /** Optional alpha table (tRNS), one byte per entry. */
  alpha?: Uint8Array
}

export interface TrnsKey {
  /** For greyscale: the grey sample; for truecolour: [r, g, b]. */
  gray?: number
  rgb?: [number, number, number]
}

/**
 * Expand one reconstructed scanline into RGBA pixels, writing into `pixels`
 * (a width×height RGBA buffer) at the Adam7 positions for `y`.
 * Returns the number of pixels written.
 */
export function expandScanline(
  row: Uint8Array,
  info: PngImageInfo,
  palette: PngPalette | null,
  trns: TrnsKey | null,
  pixels: Uint8Array,
  xStart: number,
  xStep: number,
  y: number,
): number {
  const { width, bitDepth, colorType } = info
  const pixelCount = Math.min(
    row.length * 8 >= bitDepth * channelsPerPixel(colorType) ? passPixelCount(row, info) : 0,
    width,
  )
  let written = 0
  for (let i = 0; i < pixelCount; i++) {
    const x = xStart + i * xStep
    if (x >= width) break
    const offset = (y * width + x) * 4
    switch (colorType) {
      case 0: {
        const gray = sampleTo8Bit(readSample(row, i, bitDepth), bitDepth)
        pixels[offset] = gray
        pixels[offset + 1] = gray
        pixels[offset + 2] = gray
        pixels[offset + 3] =
          trns?.gray !== undefined &&
          readSample(row, i, bitDepth) === trns.gray
            ? 0
            : 255
        break
      }
      case 2: {
        const r = sampleTo8Bit(readSample(row, i * 3, bitDepth), bitDepth)
        const g = sampleTo8Bit(readSample(row, i * 3 + 1, bitDepth), bitDepth)
        const b = sampleTo8Bit(readSample(row, i * 3 + 2, bitDepth), bitDepth)
        pixels[offset] = r
        pixels[offset + 1] = g
        pixels[offset + 2] = b
        pixels[offset + 3] =
          trns?.rgb &&
          [readSample(row, i * 3, bitDepth), readSample(row, i * 3 + 1, bitDepth), readSample(row, i * 3 + 2, bitDepth)].every(
            (v, k) => v === trns.rgb![k],
          )
            ? 0
            : 255
        break
      }
      case 3: {
        const index = readSample(row, i, bitDepth)
        const base = index * 3
        pixels[offset] = palette ? palette.rgb[base]! : 0
        pixels[offset + 1] = palette ? palette.rgb[base + 1]! : 0
        pixels[offset + 2] = palette ? palette.rgb[base + 2]! : 0
        pixels[offset + 3] = palette?.alpha && index < palette.alpha.length ? palette.alpha[index]! : 255
        break
      }
      case 4: {
        const gray = sampleTo8Bit(readSample(row, i * 2, bitDepth), bitDepth)
        const alpha = sampleTo8Bit(readSample(row, i * 2 + 1, bitDepth), bitDepth)
        pixels[offset] = gray
        pixels[offset + 1] = gray
        pixels[offset + 2] = gray
        pixels[offset + 3] = alpha
        break
      }
      case 6: {
        pixels[offset] = sampleTo8Bit(readSample(row, i * 4, bitDepth), bitDepth)
        pixels[offset + 1] = sampleTo8Bit(readSample(row, i * 4 + 1, bitDepth), bitDepth)
        pixels[offset + 2] = sampleTo8Bit(readSample(row, i * 4 + 2, bitDepth), bitDepth)
        pixels[offset + 3] = sampleTo8Bit(readSample(row, i * 4 + 3, bitDepth), bitDepth)
        break
      }
    }
    written++
  }
  return written
}

/** How many pixels a pass scanline holds, from its byte length. */
function passPixelCount(row: Uint8Array, info: PngImageInfo): number {
  const channels = channelsPerPixel(info.colorType)
  return Math.floor((row.length * 8) / (channels * info.bitDepth))
}
