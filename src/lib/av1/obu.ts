/**
 * AV1 Open Bitstream Unit framing (low-overhead and length-delimited).
 * Core-safe: containers use this to find a sample's frame header and
 * to label its picture kind; the decoder uses the same walker for its
 * tile/frame OBUs.
 */
export const AV1_OBU = {
  SEQUENCE_HEADER: 1,
  TEMPORAL_DELIMITER: 2,
  FRAME_HEADER: 3,
  TILE_GROUP: 4,
  METADATA: 5,
  FRAME: 6,
  REDUNDANT_FRAME_HEADER: 7,
  TILE_LIST: 8,
  PADDING: 15,
} as const

export const AV1_OBU_NAMES: Record<number, string> = {
  [AV1_OBU.SEQUENCE_HEADER]: 'sequence header',
  [AV1_OBU.TEMPORAL_DELIMITER]: 'temporal delimiter',
  [AV1_OBU.FRAME_HEADER]: 'frame header',
  [AV1_OBU.TILE_GROUP]: 'tile group',
  [AV1_OBU.METADATA]: 'metadata',
  [AV1_OBU.FRAME]: 'frame',
  [AV1_OBU.REDUNDANT_FRAME_HEADER]: 'redundant frame header',
  [AV1_OBU.TILE_LIST]: 'tile list',
  [AV1_OBU.PADDING]: 'padding',
}

export interface Av1Obu {
  type: number
  typeName: string
  /** Absolute byte offsets: header includes the size field. */
  headerStart: number
  payloadStart: number
  payloadEnd: number
  temporalId: number
  spatialId: number
  extensionFlag: boolean
  hasSizeField: boolean
}

export function readAv1Leb128(
  bytes: Uint8Array,
  at: number,
  end: number,
): { value: number; next: number } {
  let value = 0
  let multiplier = 1
  for (let i = 0; i < 8; i++) {
    if (at + i >= end) throw new Error('the AV1 LEB128 size is truncated')
    const byte = bytes[at + i]!
    value += (byte & 0x7f) * multiplier
    if ((byte & 0x80) === 0) return { value, next: at + i + 1 }
    multiplier *= 128
  }
  throw new Error('the AV1 LEB128 size is longer than 8 bytes')
}

/** Walk OBUs in [start, end). Low-overhead streams carry a size on
 *  every OBU; a size-less OBU consumes the rest of the range (the
 *  Annex-B/temporal-unit case). */
export function walkAv1Obus(bytes: Uint8Array, start: number, end: number): Av1Obu[] {
  const obus: Av1Obu[] = []
  let at = start
  while (at < end) {
    const headerStart = at
    const first = bytes[at]!
    at++
    const forbidden = (first >> 7) & 1
    if (forbidden !== 0) throw new Error(`AV1 OBU at byte ${headerStart} has a non-zero forbidden bit`)
    const type = (first >> 3) & 0x0f
    const extensionFlag = ((first >> 2) & 1) === 1
    const hasSizeField = ((first >> 1) & 1) === 1
    const reserved = first & 1
    if (reserved !== 0) throw new Error(`AV1 OBU at byte ${headerStart} has a non-zero reserved bit`)
    let temporalId = 0
    let spatialId = 0
    if (extensionFlag) {
      if (at >= end) throw new Error('the AV1 OBU extension header is truncated')
      const ext = bytes[at]!
      at++
      temporalId = (ext >> 5) & 0x07
      spatialId = (ext >> 3) & 0x03
    }
    let payloadEnd: number
    if (hasSizeField) {
      const size = readAv1Leb128(bytes, at, end)
      at = size.next
      payloadEnd = at + size.value
      if (payloadEnd > end) {
        throw new Error(
          `AV1 OBU at byte ${headerStart} declares ${size.value} payload bytes, past the end of its data`,
        )
      }
    } else {
      payloadEnd = end
    }
    obus.push({
      type,
      typeName: AV1_OBU_NAMES[type] ?? `reserved OBU ${type}`,
      headerStart,
      payloadStart: at,
      payloadEnd,
      temporalId,
      spatialId,
      extensionFlag,
      hasSizeField,
    })
    at = payloadEnd
  }
  return obus
}