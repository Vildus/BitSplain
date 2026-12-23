/**
 * AVC NAL units (H.264 §7.3.1): the samples' length-prefixed chunks.
 * Splitting, the one-byte header (type + ref idc), and emulation
 * prevention removal (00 00 03 → 00 00, the RBSP extraction) — the
 * shared plumbing of every later stage.
 */
import type { DecodeStep } from '../steps'

/** A NAL unit's extent + parsed header. */
export interface AvcNal {
  /** Byte offset of the NAL's first byte (the header). */
  byteStart: number
  byteEnd: number
  forbiddenZero: number
  refIdc: number
  type: number
}

export const NAL_TYPE_NAMES: Record<number, string> = {
  1: 'a non-IDR slice (a video frame)',
  5: 'an IDR slice (a keyframe)',
  6: 'SEI — supplemental enhancement information',
  7: 'SPS — the sequence parameter set',
  8: 'PPS — the picture parameter set',
  9: 'an access unit delimiter',
}

/** Split a length-prefixed NAL stream (a sample, or the avcC's
 *  parameter sets) into NALs. */
export function splitNals(
  bytes: Uint8Array,
  start: number,
  end: number,
  lengthSize: number,
): AvcNal[] {
  const nals: AvcNal[] = []
  let at = start
  while (at + lengthSize <= end) {
    let len = 0
    for (let i = 0; i < lengthSize; i++) len = len * 256 + bytes[at + i]!
    const header = at + lengthSize
    if (len === 0 || header + len > end) break
    const h = bytes[header]!
    nals.push({
      byteStart: header,
      byteEnd: header + len,
      forbiddenZero: (h >>> 7) & 1,
      refIdc: (h >>> 5) & 3,
      type: h & 0x1f,
    })
    at = header + len
  }
  return nals
}

/** The NAL's RBSP: its bytes with emulation prevention removed
 *  (00 00 03 → 00 00). The returned offsets are into a fresh buffer;
 *  the mapping to the file's bits is (approximately) the same byte
 *  index — exact bit ranges for SPS/PPS fields use the ORIGINAL
 *  positions, corrected for the removed 03 bytes by the caller
 *  scanning the RBSP's copy alongside the original. */
export function removeEmulationPrevention(
  nal: AvcNal,
  bytes: Uint8Array,
): { rbsp: Uint8Array; origin: Uint32Array } {
  const out: number[] = []
  const origin: number[] = []
  let zeros = 0
  for (let i = nal.byteStart; i < nal.byteEnd; i++) {
    const b = bytes[i]!
    if (zeros >= 2 && b === 0x03) {
      // The emulation byte — dropped; the origin maps to it so the
      // following bytes stay aligned.
      zeros = 0
      continue
    }
    zeros = b === 0 ? zeros + 1 : 0
    out.push(b)
    origin.push(i)
  }
  return {
    rbsp: new Uint8Array(out),
    origin: new Uint32Array(origin),
  }
}

/** A picture's slice kind, from slice_type (§7.4.3 table 7-7):
 *  0/5=P, 1/6=B, 2/7=I, 3/8=SP, 4/9=SI (5-9 mean every slice of the
 *  picture shares the type). */
export type AvcSliceKind = 'I' | 'P' | 'B' | 'SP' | 'SI'

const SLICE_KINDS = ['P', 'B', 'I', 'SP', 'SI'] as const

/** What each kind means (the sidebar's and Image tab's tooltips). */
export const SLICE_KIND_LABELS: Record<AvcSliceKind, string> = {
  I: 'an I picture — intra-coded, decoded without references',
  P: 'a P picture — predicts from past reference pictures (list 0)',
  B: 'a B picture — predicts from BOTH lists (a past and a future reference — decoded before the later one exists)',
  SP: 'an SP picture (switching)',
  SI: 'an SI picture (switching, intra)',
}

/** Map a raw slice_type to its letter; a missing type (an unparseable
 *  or non-VCL sample) falls back to the container's sync flag — a
 *  sync sample is an I-frame even when the peek failed. */
export function sliceKindOf(sliceType: number | undefined, sync: boolean): AvcSliceKind | undefined {
  if (sliceType === undefined) return sync ? 'I' : undefined
  return SLICE_KINDS[sliceType % 5]!
}

/** Whether a length-prefixed sample's pictures are IDR — the first
 *  VCL NAL is type 5. The BITSTREAM's random-access truth: the
 *  container's sync-sample table (stss) is only a muxer's hint and can
 *  legitimately list a subset of the IDRs, so the UI's keyframe
 *  highlight keys on THIS, with the sync flag as commentary (a real
 *  file ships every-other-IDR in stss and half its I rows lost their
 *  highlight). */
export function peekIsIdr(
  bytes: Uint8Array,
  start: number,
  end: number,
  lengthSize: number,
): boolean {
  let at = start
  while (at + lengthSize <= end) {
    let len = 0
    for (let i = 0; i < lengthSize; i++) len = len * 256 + bytes[at + i]!
    const header = at + lengthSize
    if (len === 0 || header + len > end) break
    const h = bytes[header]!
    if ((h & 0x1f) === 1 || (h & 0x1f) === 5) return (h & 0x1f) === 5
    at = header + len
  }
  return false
}

/** The first VCL NAL's slice_type for one length-prefixed sample —
 *  the SECOND field of the slice header (after first_mb_in_slice),
 *  readable without any parameter sets. Walks the length prefixes to
 *  the first slice NAL (skipping in-band SPS/PPS — x264 puts them
 *  before the IDR), de-emulates only the first 24 payload bytes, and
 *  reads two ue(v) values: microseconds per sample, so a whole track
 *  can be labelled without a header parse. Returns undefined for a
 *  sample with no VCL NAL or a truncated header — callers fall back
 *  to the sync flag. */
export function peekSliceType(
  bytes: Uint8Array,
  start: number,
  end: number,
  lengthSize: number,
): number | undefined {
  let at = start
  let nal: AvcNal | undefined
  while (at + lengthSize <= end) {
    let len = 0
    for (let i = 0; i < lengthSize; i++) len = len * 256 + bytes[at + i]!
    const header = at + lengthSize
    if (len === 0 || header + len > end) break
    const h = bytes[header]!
    if ((h & 0x1f) === 1 || (h & 0x1f) === 5) {
      nal = {
        byteStart: header,
        byteEnd: header + len,
        forbiddenZero: (h >>> 7) & 1,
        refIdc: (h >>> 5) & 3,
        type: h & 0x1f,
      }
      break
    }
    at = header + len
  }
  if (!nal) return undefined
  // De-emulate a small window of the payload (past the 1-byte NAL
  // header) — enough for first_mb_in_slice + slice_type.
  const window: number[] = []
  let zeros = 0
  for (let i = nal.byteStart + 1; i < nal.byteEnd && window.length < 24; i++) {
    const b = bytes[i]!
    if (zeros >= 2 && b === 0x03) {
      zeros = 0
      continue
    }
    zeros = b === 0 ? zeros + 1 : 0
    window.push(b)
  }
  let bit = 0
  const readBit = (): number | undefined => {
    if (bit >= window.length * 8) return undefined
    const v = (window[bit >> 3]! >>> (7 - (bit & 7))) & 1
    bit++
    return v
  }
  const readUE = (): number | undefined => {
    let lead = 0
    for (;;) {
      const b = readBit()
      if (b === undefined) return undefined
      if (b === 1) break
      lead++
      if (lead > 31) return undefined
    }
    let v = 0
    for (let i = 0; i < lead; i++) {
      const b = readBit()
      if (b === undefined) return undefined
      v = v * 2 + b
    }
    return (1 << lead) - 1 + v
  }
  if (readUE() === undefined) return undefined // first_mb_in_slice
  return readUE() // slice_type
}

/** A NAL header step. */
export function nalStep(nal: AvcNal, context: string, lengthSize: number): DecodeStep & { type: 'avc:nal' } {
  const name = NAL_TYPE_NAMES[nal.type] ?? `type ${nal.type}`
  return {
    type: 'avc:nal',
    category: 'avcHeader',
    bitStart: (nal.byteStart - lengthSize) * 8,
    bitEnd: nal.byteStart * 8,
    nalType: nal.type,
    refIdc: nal.refIdc,
    size: nal.byteEnd - nal.byteStart,
    context,
    description:
      `NAL unit: ${name} (${nal.byteEnd - nal.byteStart} B, ` +
      `ref idc ${nal.refIdc})${context ? ` — ${context}` : ''}`,
  }
}
