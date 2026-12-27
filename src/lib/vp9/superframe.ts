/** VP9 superframes: one WebM block may contain several coded frames
 *  plus a trailing index (hidden alt-ref + visible frame is the
 *  common shape). The index is at the end of the chunk; a normal
 *  frame can end with a byte whose top bits look like the marker, so
 *  the marker is only accepted when the index is self-consistent. */
export interface Vp9FrameRange {
  start: number
  end: number
}

export function splitVp9Superframe(
  bytes: Uint8Array,
  start: number,
  end: number,
): Vp9FrameRange[] {
  if (end - start < 3) return [{ start, end }]
  const last = bytes[end - 1]!
  if ((last & 0xe0) !== 0xc0) return [{ start, end }]
  const sizeLen = ((last >> 3) & 3) + 1
  const count = (last & 7) + 1
  const indexSize = 2 + count * sizeLen
  if (indexSize > end - start) return [{ start, end }]
  const indexStart = end - indexSize
  if (bytes[indexStart] !== last) return [{ start, end }]
  const sizes: number[] = []
  let total = 0
  for (let i = 0; i < count; i++) {
    let size = 0
    for (let j = 0; j < sizeLen; j++) {
      size |= bytes[indexStart + 1 + i * sizeLen + j]! << (8 * j)
    }
    if (size === 0) return [{ start, end }]
    sizes.push(size)
    total += size
  }
  if (total !== indexStart - start) return [{ start, end }]
  const frames: Vp9FrameRange[] = []
  let at = start
  for (const size of sizes) {
    frames.push({ start: at, end: at + size })
    at += size
  }
  return frames
}
