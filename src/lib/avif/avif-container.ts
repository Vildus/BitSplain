/**
 * AVIF's item-based ISO-BMFF metadata. The box walker stays in
 * `mp4/decode-mp4.ts` (it is the shared ISO-BMFF parser); this module
 * owns the item tables: pitm, iloc, iinf/infe, iref, iprp/ipco/ipma
 * and the AVIF item properties. It is core-safe and never imports the
 * AV1 decoder.
 */
import type { DecodeStep, StepBitField } from '../steps'
import { parseAv1C, type Av1CodecConfig } from '../av1/config'
import { findAv1SequenceHeader, type Av1SequenceHeader } from '../av1/sequence-header'

export interface AvifExtent {
  extentIndex: number
  offset: number
  length: number
}

export interface AvifItemLocation {
  constructionMethod: number
  dataReferenceIndex: number
  baseOffset: number
  extents: AvifExtent[]
}

export type AvifPropertyData =
  | { type: 'av1C'; config: Av1CodecConfig; sequence: Av1SequenceHeader | null }
  | { type: 'ispe'; width: number; height: number }
  | { type: 'pixi'; bitsPerChannel: number[] }
  | {
      type: 'colr'
      colorType: 'nclx'
      colorPrimaries: number
      transferCharacteristics: number
      matrixCoefficients: number
      fullRange: boolean
    }
  | { type: 'colr'; colorType: 'prof' | 'rICC'; icc: Uint8Array }
  | { type: 'auxC'; auxType: string }
  | { type: 'irot'; angle: number }
  | { type: 'imir'; axis: number }
  | {
      type: 'clap'
      widthN: number
      widthD: number
      heightN: number
      heightD: number
      hOffN: number
      hOffD: number
      vOffN: number
      vOffD: number
    }
  | { type: 'pasp'; hSpacing: number; vSpacing: number }
  | { type: 'unknown'; bytes: Uint8Array }

export interface AvifProperty {
  /** 1-based index inside the containing ipco box. */
  index: number
  type: string
  data: AvifPropertyData
  /** The ipma association's essential bit (properties themselves are shared). */
  essential?: boolean
}

export interface AvifItemReference {
  type: string
  toIds: number[]
}

export interface AvifItem {
  id: number
  /** Stable index in iinf order (0-based). */
  index: number
  itemType: string
  name: string
  hidden: boolean
  contentType?: string
  contentEncoding?: string
  location?: AvifItemLocation
  properties: AvifProperty[]
  references: AvifItemReference[]
  primary: boolean
}

export interface AvifItemParseResult {
  items: AvifItem[]
  primaryItemId: number
  properties: AvifProperty[]
  /** Absolute payload start of the idat box, for construction method 1. */
  idatPayloadStart: number | null
  /** `avis` brand was present: the file may be an image sequence. */
  sequenceBrand: boolean
}

interface ItemInfo {
  id: number
  index: number
  itemType: string
  name: string
  hidden: boolean
  contentType?: string
  contentEncoding?: string
}

interface ItemAssociation {
  itemId: number
  associations: { index: number; essential: boolean }[]
}

export interface AvifItemParseState {
  infos: ItemInfo[]
  locations: Map<number, AvifItemLocation>
  associations: ItemAssociation[]
  references: Map<number, AvifItemReference[]>
  properties: AvifProperty[]
  primaryItemId: number
  sequenceBrand: boolean
}

export function createAvifItemParseState(sequenceBrand = false): AvifItemParseState {
  return {
    infos: [],
    locations: new Map(),
    associations: [],
    references: new Map(),
    properties: [],
    primaryItemId: 0,
    sequenceBrand,
  }
}

const be16 = (b: Uint8Array, at: number): number => (b[at]! << 8) | b[at + 1]!
const be24 = (b: Uint8Array, at: number): number =>
  (b[at]! << 16) | (b[at + 1]! << 8) | b[at + 2]!
const be32 = (b: Uint8Array, at: number): number =>
  ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0

function readSized(b: Uint8Array, at: number, size: number, end: number): number {
  if (size === 0) return 0
  if (![1, 2, 3, 4, 5, 6, 7, 8].includes(size) || at + size > end) {
    throw new Error(`AVIF iloc field width ${size} is invalid or truncated`)
  }
  let value = 0
  for (let i = 0; i < size; i++) value = value * 256 + b[at + i]!
  if (!Number.isSafeInteger(value)) throw new Error('AVIF iloc offset exceeds safe integer range')
  return value
}

function cString(b: Uint8Array, at: number, end: number): { value: string; next: number } {
  let zero = at
  while (zero < end && b[zero] !== 0) zero++
  return {
    value: new TextDecoder().decode(b.subarray(at, zero)),
    next: Math.min(end, zero + 1),
  }
}

function field(
  boxType: string,
  at: number,
  len: number,
  name: string,
  value: number | string,
  meaning: string,
  category: 'avifContainer' | 'av1Header' = 'avifContainer',
): DecodeStep & { type: 'mp4:field' } {
  const bits: StepBitField[] = [
    {
      group: 'avif',
      role: 'structure',
      bitStart: at * 8,
      bitEnd: (at + len) * 8,
      label: `${name} = ${value}`,
    },
  ]
  return {
    type: 'mp4:field',
    category,
    bitStart: at * 8,
    bitEnd: (at + len) * 8,
    boxType,
    field: name,
    value,
    meaning,
    description: meaning,
    bitFields: bits,
  }
}

function storeProperty(
  state: AvifItemParseState,
  index: number,
  type: string,
  data: AvifPropertyData,
): void {
  if (index <= 0) return
  state.properties.push({ index, type, data })
}

function parsePitm(
  b: Uint8Array,
  start: number,
  end: number,
  state: AvifItemParseState,
): DecodeStep[] {
  if (start + 6 > end) throw new Error('AVIF pitm box is truncated')
  const version = b[start]!
  const at = start + 4
  const id = version === 0 ? be16(b, at) : be32(b, at)
  state.primaryItemId = id
  return [
    field('pitm', start, 1, 'version', version, `pitm version ${version}`),
    field('pitm', at, version === 0 ? 2 : 4, 'item_ID', id, `primary item is item ${id}`),
  ]
}

function parseIinf(
  b: Uint8Array,
  start: number,
  end: number,
): DecodeStep[] {
  if (start + 6 > end) throw new Error('AVIF iinf box is truncated')
  const version = b[start]!
  const countAt = start + 4
  const count = version === 0 ? be16(b, countAt) : be32(b, countAt)
  return [
    field('iinf', start, 1, 'version', version, `iinf version ${version}`),
    field(
      'iinf',
      countAt,
      version === 0 ? 2 : 4,
      'entry_count',
      count,
      `${count} item info entr${count === 1 ? 'y' : 'ies'} follow`,
    ),
  ]
}

function parseInfe(
  b: Uint8Array,
  start: number,
  end: number,
  state: AvifItemParseState,
): DecodeStep[] {
  if (start + 8 > end) throw new Error('AVIF infe box is truncated')
  const version = b[start]!
  let at = start + 4
  const idSize = version >= 3 ? 4 : 2
  if (at + idSize + 2 + 4 > end) throw new Error('AVIF infe item fields are truncated')
  const id = idSize === 2 ? be16(b, at) : be32(b, at)
  at += idSize
  const protection = be16(b, at)
  at += 2
  const itemType = String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!)
  at += 4
  const name = cString(b, at, end)
  const info: ItemInfo = {
    id,
    index: state.infos.length,
    itemType,
    name: name.value,
    hidden: (b[start + 3]! & 1) === 1,
  }
  state.infos.push(info)
  const steps: DecodeStep[] = [
    field('infe', start, 1, 'version', version, `infe version ${version}`),
    field('infe', start + 1, 3, 'flags', be24(b, start + 1), info.hidden ? 'hidden item' : 'visible item'),
    field('infe', start + 4, idSize, 'item_ID', id, `item ${id}`),
    field(
      'infe',
      start + 4 + idSize,
      2,
      'item_protection_index',
      protection,
      protection === 0 ? 'item is not protection-indexed' : `protection index ${protection}`,
    ),
    field(
      'infe',
      start + 4 + idSize + 2,
      4,
      'item_type',
      itemType,
      `item ${id} is ${itemType === 'av01' ? 'an AV1 coded image' : itemType === 'grid' ? 'a grid derived image' : itemType === 'Exif' ? 'Exif metadata' : itemType === 'mime' ? 'MIME metadata' : `a ${itemType} item`}`,
    ),
  ]
  if (name.value) {
    steps.push(
      field(
        'infe',
        at,
        Math.max(0, name.next - at),
        'item_name',
        name.value,
        `item ${id} is named ${name.value}`,
      ),
    )
  }
  if (itemType === 'mime' && name.next < end) {
    const contentType = cString(b, name.next, end)
    info.contentType = contentType.value
    steps.push(
      field(
        'infe',
        name.next,
        Math.max(0, contentType.next - name.next),
        'content_type',
        contentType.value,
        `MIME content type ${contentType.value}`,
      ),
    )
    if (contentType.next < end) {
      const encoding = cString(b, contentType.next, end)
      if (encoding.value) {
        info.contentEncoding = encoding.value
        steps.push(
          field(
            'infe',
            contentType.next,
            Math.max(0, encoding.next - contentType.next),
            'content_encoding',
            encoding.value,
            `MIME content encoding ${encoding.value}`,
          ),
        )
      }
    }
  }
  return steps
}

function parseIloc(
  b: Uint8Array,
  start: number,
  end: number,
  state: AvifItemParseState,
): DecodeStep[] {
  if (start + 8 > end) throw new Error('AVIF iloc box is truncated')
  const version = b[start]!
  if (version > 2) throw new Error(`AVIF iloc version ${version} is not supported (named rejection)`)
  const sizesAt = start + 4
  const offsetSize = b[sizesAt]! >> 4
  const lengthSize = b[sizesAt]! & 0x0f
  const baseSize = b[sizesAt + 1]! >> 4
  const indexSize = version >= 1 ? b[sizesAt + 1]! & 0x0f : 0
  const countAt = start + 6
  const itemCount = version === 2 ? be32(b, countAt) : be16(b, countAt)
  let at = countAt + (version === 2 ? 4 : 2)
  const steps: DecodeStep[] = [
    field('iloc', start, 1, 'version', version, `iloc version ${version}`),
    field(
      'iloc',
      sizesAt,
      1,
      'offset_length_sizes',
      `${offsetSize}/${lengthSize}`,
      `extent offsets use ${offsetSize} bytes and lengths use ${lengthSize} bytes`,
    ),
    field(
      'iloc',
      sizesAt + 1,
      1,
      'base_index_sizes',
      `${baseSize}/${indexSize}`,
      `base offsets use ${baseSize} bytes${version >= 1 ? ` and extent indices use ${indexSize} bytes` : ''}`,
    ),
    field(
      'iloc',
      countAt,
      version === 2 ? 4 : 2,
      'item_count',
      itemCount,
      `${itemCount} item location${itemCount === 1 ? '' : 's'} follow`,
    ),
  ]
  for (let i = 0; i < itemCount; i++) {
    const idSize = version === 2 ? 4 : 2
    if (at + idSize + 2 + 2 + baseSize + 2 > end) {
      throw new Error(`AVIF iloc item ${i} is truncated`)
    }
    const idAt = at
    const id = idSize === 2 ? be16(b, at) : be32(b, at)
    at += idSize
    let constructionMethod = 0
    if (version >= 1) {
      constructionMethod = be16(b, at) & 0x0f
      at += 2
    }
    const dataReferenceIndex = be16(b, at)
    at += 2
    const baseOffset = readSized(b, at, baseSize, end)
    at += baseSize
    const extentCount = be16(b, at)
    at += 2
    const extents: AvifExtent[] = []
    for (let e = 0; e < extentCount; e++) {
      let extentIndex = 0
      if (version >= 1 && indexSize > 0) {
        extentIndex = readSized(b, at, indexSize, end)
        at += indexSize
      }
      if (at + offsetSize + lengthSize > end) {
        throw new Error(`AVIF iloc item ${id} extent ${e} is truncated`)
      }
      const offset = readSized(b, at, offsetSize, end)
      at += offsetSize
      const length = readSized(b, at, lengthSize, end)
      at += lengthSize
      extents.push({ extentIndex, offset, length })
    }
    state.locations.set(id, {
      constructionMethod,
      dataReferenceIndex,
      baseOffset,
      extents,
    })
    steps.push(
      field(
        'iloc',
        idAt,
        at - idAt,
        `item[${id}]`,
        `${extentCount} extent${extentCount === 1 ? '' : 's'}`,
        `item ${id}: construction method ${constructionMethod}, data reference ${dataReferenceIndex}, base offset ${baseOffset}, ${extentCount} extent${extentCount === 1 ? '' : 's'}`,
      ),
    )
  }
  return steps
}

function parseIref(
  b: Uint8Array,
  start: number,
  end: number,
  state: AvifItemParseState,
): DecodeStep[] {
  if (start + 4 > end) throw new Error('AVIF iref box is truncated')
  const version = b[start]!
  const idSize = version === 0 ? 2 : 4
  let at = start + 4
  const steps: DecodeStep[] = [
    field('iref', start, 1, 'version', version, `iref version ${version}: ${idSize * 8}-bit item IDs`),
  ]
  while (at + 8 <= end) {
    const size = be32(b, at)
    const type = String.fromCharCode(b[at + 4]!, b[at + 5]!, b[at + 6]!, b[at + 7]!)
    if (size < 8 || at + size > end) throw new Error(`AVIF iref ${type} reference box is invalid`)
    const payload = at + 8
    const boxEnd = at + size
    if (payload + idSize + 2 > boxEnd) throw new Error(`AVIF iref ${type} reference is truncated`)
    const from = idSize === 2 ? be16(b, payload) : be32(b, payload)
    const count = be16(b, payload + idSize)
    const toIds: number[] = []
    let p = payload + idSize + 2
    for (let i = 0; i < count; i++) {
      if (p + idSize > boxEnd) throw new Error(`AVIF iref ${type} target ${i} is truncated`)
      toIds.push(idSize === 2 ? be16(b, p) : be32(b, p))
      p += idSize
    }
    const list = state.references.get(from) ?? []
    list.push({ type, toIds })
    state.references.set(from, list)
    steps.push(
      field(
        'iref',
        payload,
        p - payload,
        `${type}[${from}]`,
        toIds.join(', '),
        `item ${from} references ${count === 1 ? 'item' : 'items'} ${toIds.join(', ')} as ${type}`,
      ),
    )
    at = boxEnd
  }
  return steps
}

function parseIpma(
  b: Uint8Array,
  start: number,
  end: number,
  state: AvifItemParseState,
): DecodeStep[] {
  if (start + 8 > end) throw new Error('AVIF ipma box is truncated')
  const version = b[start]!
  const flags = be24(b, start + 1)
  const wide = (flags & 1) === 1
  const count = be32(b, start + 4)
  let at = start + 8
  const steps: DecodeStep[] = [
    field('ipma', start, 1, 'version', version, `ipma version ${version}: ${version < 1 ? 16 : 32}-bit item IDs`),
    field('ipma', start + 4, 4, 'entry_count', count, `${count} item property association${count === 1 ? '' : 's'}`),
  ]
  for (let i = 0; i < count; i++) {
    const idSize = version < 1 ? 2 : 4
    if (at + idSize + 1 > end) throw new Error(`AVIF ipma entry ${i} is truncated`)
    const idAt = at
    const itemId = idSize === 2 ? be16(b, at) : be32(b, at)
    at += idSize
    const associationCount = b[at]!
    at++
    const associations: { index: number; essential: boolean }[] = []
    for (let a = 0; a < associationCount; a++) {
      if (wide) {
        if (at + 2 > end) throw new Error(`AVIF ipma item ${itemId} association ${a} is truncated`)
        const value = be16(b, at)
        at += 2
        associations.push({ essential: (value & 0x8000) !== 0, index: value & 0x7fff })
      } else {
        if (at + 1 > end) throw new Error(`AVIF ipma item ${itemId} association ${a} is truncated`)
        const value = b[at]!
        at++
        associations.push({ essential: (value & 0x80) !== 0, index: value & 0x7f })
      }
    }
    state.associations.push({ itemId, associations })
    steps.push(
      field(
        'ipma',
        idAt,
        at - idAt,
        `item[${itemId}]`,
        associations.map((a) => `${a.essential ? '!' : ''}${a.index}`).join(', '),
        `item ${itemId} uses propert${associations.length === 1 ? 'y' : 'ies'} ${associations.map((a) => `${a.index}${a.essential ? ' (essential)' : ''}`).join(', ')}`,
      ),
    )
  }
  return steps
}

function parseIspe(
  b: Uint8Array,
  start: number,
  end: number,
  state: AvifItemParseState,
  propertyIndex: number,
): DecodeStep[] {
  if (start + 12 > end) throw new Error('AVIF ispe property is truncated')
  const width = be32(b, start + 4)
  const height = be32(b, start + 8)
  storeProperty(state, propertyIndex, 'ispe', { type: 'ispe', width, height })
  return [
    field('ispe', start, 1, 'version', b[start]!, 'ispe version 0'),
    field('ispe', start + 4, 4, 'image_width', width, `image is ${width.toLocaleString()} pixels wide`),
    field('ispe', start + 8, 4, 'image_height', height, `image is ${height.toLocaleString()} pixels tall`),
  ]
}

function parsePixi(
  b: Uint8Array,
  start: number,
  end: number,
  state: AvifItemParseState,
  propertyIndex: number,
): DecodeStep[] {
  if (start + 5 > end) throw new Error('AVIF pixi property is truncated')
  const channels = b[start + 4]!
  if (start + 5 + channels > end) throw new Error('AVIF pixi channel list is truncated')
  const bits: number[] = []
  for (let i = 0; i < channels; i++) bits.push(b[start + 5 + i]!)
  storeProperty(state, propertyIndex, 'pixi', { type: 'pixi', bitsPerChannel: bits })
  return [
    field('pixi', start + 4, 1, 'channel_count', channels, `${channels} channel${channels === 1 ? '' : 's'}`),
    ...bits.map((depth, i) =>
      field('pixi', start + 5 + i, 1, `bits_per_channel[${i}]`, depth, `channel ${i} uses ${depth} bits per sample`),
    ),
  ]
}

function parseColr(
  b: Uint8Array,
  start: number,
  end: number,
  state: AvifItemParseState,
  propertyIndex: number,
): DecodeStep[] {
  if (start + 4 > end) throw new Error('AVIF colr property is truncated')
  const colorType = String.fromCharCode(b[start]!, b[start + 1]!, b[start + 2]!, b[start + 3]!)
  if (colorType === 'nclx') {
    if (start + 11 > end) throw new Error('AVIF nclx colour property is truncated')
    const colorPrimaries = be16(b, start + 4)
    const transferCharacteristics = be16(b, start + 6)
    const matrixCoefficients = be16(b, start + 8)
    const fullRange = (b[start + 10]! & 0x80) !== 0
    storeProperty(state, propertyIndex, 'colr', {
      type: 'colr',
      colorType: 'nclx',
      colorPrimaries,
      transferCharacteristics,
      matrixCoefficients,
      fullRange,
    })
    return [
      field('colr', start, 4, 'colour_type', colorType, 'nclx on-screen colour description'),
      field('colr', start + 4, 2, 'colour_primaries', colorPrimaries, `colour primaries ${colorPrimaries}`),
      field('colr', start + 6, 2, 'transfer_characteristics', transferCharacteristics, `transfer characteristics ${transferCharacteristics}`),
      field('colr', start + 8, 2, 'matrix_coefficients', matrixCoefficients, `matrix coefficients ${matrixCoefficients}`),
      field('colr', start + 10, 1, 'full_range_flag', fullRange ? 1 : 0, fullRange ? 'full-range YUV' : 'studio/limited-range YUV'),
    ]
  }
  if (colorType === 'prof' || colorType === 'rICC') {
    const icc = b.slice(start + 4, end)
    storeProperty(state, propertyIndex, 'colr', { type: 'colr', colorType, icc })
    return [
      field('colr', start, 4, 'colour_type', colorType, `${colorType} ICC profile (${icc.length.toLocaleString()} bytes)`),
    ]
  }
  storeProperty(state, propertyIndex, 'colr', {
    type: 'unknown',
    bytes: b.slice(start, end),
  })
  return [field('colr', start, 4, 'colour_type', colorType, `unrecognised colour type ${colorType}`)]
}

function parseAuxC(
  b: Uint8Array,
  start: number,
  end: number,
  state: AvifItemParseState,
  propertyIndex: number,
): DecodeStep[] {
  if (start + 5 > end) throw new Error('AVIF auxC property is truncated')
  const aux = cString(b, start + 4, end)
  storeProperty(state, propertyIndex, 'auxC', { type: 'auxC', auxType: aux.value })
  return [
    field('auxC', start, 1, 'version', b[start]!, 'auxC version 0'),
    field('auxC', start + 4, Math.max(0, aux.next - (start + 4)), 'aux_type', aux.value, `auxiliary type ${aux.value}`),
  ]
}

function parseTransformProperty(
  b: Uint8Array,
  start: number,
  end: number,
  type: string,
  state: AvifItemParseState,
  propertyIndex: number,
): DecodeStep[] {
  if (start + 1 > end) throw new Error(`AVIF ${type} property is truncated`)
  const value = b[start]!
  if (type === 'irot') {
    const angle = value & 0x03
    storeProperty(state, propertyIndex, type, { type: 'irot', angle })
    return [field(type, start, 1, 'angle', angle, `rotate ${angle * 90}° anti-clockwise`)]
  }
  if (type === 'imir') {
    const axis = value & 0x01
    storeProperty(state, propertyIndex, type, { type: 'imir', axis })
    return [field(type, start, 1, 'axis', axis, axis === 0 ? 'mirror top-to-bottom' : 'mirror left-to-right')]
  }
  if (type === 'clap') {
    if (start + 32 > end) throw new Error('AVIF clap property is truncated')
    const values = Array.from({ length: 8 }, (_, i) => be32(b, start + i * 4))
    const [widthN, widthD, heightN, heightD, hOffN, hOffD, vOffN, vOffD] = values as [
      number, number, number, number, number, number, number, number,
    ]
    storeProperty(state, propertyIndex, type, {
      type: 'clap', widthN, widthD, heightN, heightD, hOffN, hOffD, vOffN, vOffD,
    })
    return [
      field(type, start, 32, 'clean_aperture', `${widthN}/${widthD} × ${heightN}/${heightD}`,
        `clean aperture ${widthN}/${widthD} × ${heightN}/${heightD}, offset ${hOffN}/${hOffD}, ${vOffN}/${vOffD}`),
    ]
  }
  if (type === 'pasp') {
    if (start + 8 > end) throw new Error('AVIF pasp property is truncated')
    const hSpacing = be32(b, start)
    const vSpacing = be32(b, start + 4)
    storeProperty(state, propertyIndex, type, { type: 'pasp', hSpacing, vSpacing })
    return [
      field(type, start, 4, 'hSpacing', hSpacing, `pixel aspect ratio ${hSpacing}:${vSpacing}`),
      field(type, start + 4, 4, 'vSpacing', vSpacing, `pixel aspect ratio ${hSpacing}:${vSpacing}`),
    ]
  }
  storeProperty(state, propertyIndex, type, { type: 'unknown', bytes: b.slice(start, end) })
  return [field(type, start, end - start, 'data', `${end - start} bytes`, `${type} property (${end - start} bytes)`) ]
}

/** Parse one AVIF item-table box. Called by the shared ISO-BMFF walker
 *  after it has emitted the box step, so the semantic fields stay in
 *  file order in the timeline. */
export function parseAvifItemBox(
  bytes: Uint8Array,
  type: string,
  payloadStart: number,
  payloadEnd: number,
  propertyIndex: number,
  state: AvifItemParseState,
): DecodeStep[] {
  switch (type) {
    case 'pitm':
      return parsePitm(bytes, payloadStart, payloadEnd, state)
    case 'iinf':
      return parseIinf(bytes, payloadStart, payloadEnd)
    case 'infe':
      return parseInfe(bytes, payloadStart, payloadEnd, state)
    case 'iloc':
      return parseIloc(bytes, payloadStart, payloadEnd, state)
    case 'iref':
      return parseIref(bytes, payloadStart, payloadEnd, state)
    case 'ipma':
      return parseIpma(bytes, payloadStart, payloadEnd, state)
    case 'ispe':
      return parseIspe(bytes, payloadStart, payloadEnd, state, propertyIndex)
    case 'pixi':
      return parsePixi(bytes, payloadStart, payloadEnd, state, propertyIndex)
    case 'colr':
      return parseColr(bytes, payloadStart, payloadEnd, state, propertyIndex)
    case 'auxC':
      return parseAuxC(bytes, payloadStart, payloadEnd, state, propertyIndex)
    case 'irot':
    case 'imir':
    case 'clap':
    case 'pasp':
      return parseTransformProperty(bytes, payloadStart, payloadEnd, type, state, propertyIndex)
    case 'av1C': {
      const parsed = parseAv1C(bytes, payloadStart, payloadEnd)
      const found = findAv1SequenceHeader(
        bytes,
        parsed.config.configObusStart,
        parsed.config.configObusEnd,
      )
      storeProperty(state, propertyIndex, 'av1C', {
        type: 'av1C',
        config: parsed.config,
        sequence: found?.header ?? null,
      })
      return found ? [...parsed.steps, ...found.steps] : parsed.steps
    }
    default:
      if (propertyIndex > 0) {
        storeProperty(state, propertyIndex, type, {
          type: 'unknown',
          bytes: bytes.slice(payloadStart, payloadEnd),
        })
      }
      return []
  }
}

function allProperties(
  properties: AvifProperty[],
  associations: { index: number; essential: boolean }[],
): AvifProperty[] {
  const out: AvifProperty[] = []
  for (const assoc of associations) {
    const property = properties[assoc.index - 1]
    if (!property) continue
    out.push({ ...property, essential: assoc.essential })
  }
  return out
}

/** Resolve the raw item tables into the public item model. Box parsing
 *  is complete at this point, so ipma may legally precede ipco and
 *  iloc may use the idat payload's final location. */
export function finishAvifItems(
  state: AvifItemParseState,
  idatPayloadStart: number | null,
): AvifItemParseResult {
  const properties = state.properties.slice().sort((a, b) => a.index - b.index)
  const items: AvifItem[] = state.infos.map((info) => {
    const location = state.locations.get(info.id)
    const associations = state.associations.find((a) => a.itemId === info.id)?.associations ?? []
    const item: AvifItem = {
      id: info.id,
      index: info.index,
      itemType: info.itemType,
      name: info.name,
      hidden: info.hidden,
      contentType: info.contentType,
      contentEncoding: info.contentEncoding,
      location:
        location &&
        {
          ...location,
          extents: location.extents.map((extent) => ({
            ...extent,
            offset:
              location.constructionMethod === 1 && idatPayloadStart !== null
                ? idatPayloadStart + location.baseOffset + extent.offset
                : location.baseOffset + extent.offset,
          })),
        },
      properties: allProperties(properties, associations),
      references: state.references.get(info.id) ?? [],
      primary: info.id === state.primaryItemId,
    }
    return item
  })
  return {
    items,
    primaryItemId: state.primaryItemId,
    properties,
    idatPayloadStart,
    sequenceBrand: state.sequenceBrand,
  }
}

/** The one alpha auxiliary reference type AVIF defines. */
export const AVIF_ALPHA_URN = 'urn:mpeg:mpegB:cicp:systems:auxiliary:alpha'

export function itemAlphaFor(item: AvifItem, items: AvifItem[]): AvifItem | null {
  for (const other of items) {
    const aux = other.properties.find((p) => p.data.type === 'auxC')
    if (!aux || aux.data.type !== 'auxC' || aux.data.auxType !== AVIF_ALPHA_URN) continue
    if (other.references.some((r) => r.type === 'auxl' && r.toIds.includes(item.id))) return other
  }
  return null
}