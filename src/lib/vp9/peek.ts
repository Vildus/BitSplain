/** A cheap VP9 frame-tag peek: the few bits the container needs for
 *  sample rows and presentation mapping, without touching the
 *  reference-dependent size/header fields. */
import { splitVp9Superframe, type Vp9FrameRange } from './superframe'

export interface Vp9FramePeek {
  profile: number
  showExisting: boolean
  showExistingIndex: number
  frameType: 'key' | 'inter'
  showFrame: boolean
  errorResilient: boolean
  intraOnly: boolean
}

export function peekVp9Frame(bytes: Uint8Array, start: number, end: number): Vp9FramePeek | null {
  if (end - start < 1) return null
  let bit = start * 8
  const read = (n: number): number => {
    let v = 0
    for (let i = 0; i < n; i++) {
      const at = bit++
      const byte = bytes[at >> 3]
      if (byte === undefined) return v
      v = v * 2 + ((byte >>> (7 - (at & 7))) & 1)
    }
    return v
  }
  if (read(2) !== 2) return null
  let profile = read(1)
  profile |= read(1) << 1
  if (profile > 2) profile += read(1)
  const showExisting = read(1) === 1
  if (showExisting) {
    return {
      profile,
      showExisting: true,
      showExistingIndex: read(3),
      frameType: 'inter',
      showFrame: true,
      errorResilient: false,
      intraOnly: false,
    }
  }
  const frameType = read(1) === 0 ? 'key' : 'inter'
  const showFrame = read(1) === 1
  const errorResilient = read(1) === 1
  const intraOnly = frameType === 'inter' && !showFrame ? read(1) === 1 : false
  return {
    profile,
    showExisting: false,
    showExistingIndex: -1,
    frameType,
    showFrame,
    errorResilient,
    intraOnly,
  }
}

/** Every coded frame a sample block carries (a superframe's members
 *  or the block itself). */
export function vp9SampleFrameRanges(
  bytes: Uint8Array,
  start: number,
  end: number,
): Vp9FrameRange[] {
  return splitVp9Superframe(bytes, start, end)
}

/** The sample-level facts a container row needs. A superframe's
 *  visible member decides display; a block with only hidden members
 *  is reference-only. */
export function peekVp9Sample(bytes: Uint8Array, start: number, end: number): {
  ranges: Vp9FrameRange[]
  first: Vp9FramePeek | null
  shown: boolean
  showExisting: boolean
  showExistingIndex: number
} {
  const ranges = splitVp9Superframe(bytes, start, end)
  let first: Vp9FramePeek | null = null
  let shown = false
  let showExisting = false
  let showExistingIndex = -1
  for (const range of ranges) {
    const peek = peekVp9Frame(bytes, range.start, range.end)
    if (!peek) continue
    first ??= peek
    if (peek.showFrame) shown = true
    if (peek.showExisting) {
      shown = true
      showExisting = true
      if (showExistingIndex < 0) showExistingIndex = peek.showExistingIndex
    }
  }
  return { ranges, first, shown, showExisting, showExistingIndex }
}
