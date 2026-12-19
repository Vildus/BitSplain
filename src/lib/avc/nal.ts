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
