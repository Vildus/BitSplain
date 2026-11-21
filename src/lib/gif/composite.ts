/**
 * Frame compositing: how each frame lands on the logical screen and
 * what survives into the next one.
 *
 * Disposal methods (from the frame's own GCE) say what happens AFTER a
 * frame is shown:
 *  - 0/1 none / do-not-dispose: the canvas keeps the frame's pixels.
 *  - 2 restore-to-background: the frame's rect is reverted — the spec
 *    says to the background color, but every real renderer (browsers,
 *    PIL) reverts to TRANSPARENT; we do the same.
 *  - 3 restore-to-previous: the canvas reverts to the snapshot taken
 *    before this frame was drawn.
 *
 * `shown` is what the viewer sees while the frame is displayed (what the
 * Image tab paints); `after` is the state its successor starts from.
 */

export interface CompositeInput {
  /** Canvas state after the PREVIOUS frame's disposal (RGBA). */
  canvasBefore: Uint8Array
  screenWidth: number
  screenHeight: number
  left: number
  top: number
  width: number
  height: number
  /** Raster-order palette indices for the frame rect. */
  indices: Uint8Array
  /** RGB triples. */
  palette: Uint8Array
  transparentIndex: number | null
  disposal: number
  /** Palette index the disposal-2 rect fills with when no transparency exists. */
  backgroundIndex: number
  /**
   * The FILE's first-frame transparency index, when set: PIL's disposal-2
   * fill prefers the transparency (alpha 0) over the background color —
   * "by convention, attempt to use transparency first".
   */
  firstTransparentIndex: number | null
  /**
   * The file's FIRST frame: PIL writes transparent pixels to the canvas
   * (the canvas is pre-filled with the transparency index anyway);
   * later frames paste with an alpha mask, so they SKIP transparent
   * pixels and keep what is below.
   */
  isFirstFrame: boolean
}

export interface CompositeResult {
  /** The canvas while this frame is shown. */
  shown: Uint8Array
  /** The canvas after this frame's disposal (the next frame's input). */
  after: Uint8Array
}

export function compositeGifFrame(input: CompositeInput): CompositeResult {
  const { canvasBefore, screenWidth, screenHeight, left, top, width, height } = input
  const shown = new Uint8Array(canvasBefore) // copy — canvasBefore stays owned by the caller
  const palette = input.palette

  const paint = (target: Uint8Array, at: number, p: number, alpha: number) => {
    target[at] = palette[p]!
    target[at + 1] = palette[p + 1]!
    target[at + 2] = palette[p + 2]!
    target[at + 3] = alpha
  }

  for (let row = 0; row < height; row++) {
    const screenRow = top + row
    if (screenRow < 0 || screenRow >= screenHeight) continue
    for (let col = 0; col < width; col++) {
      const screenCol = left + col
      if (screenCol < 0 || screenCol >= screenWidth) continue
      const index = input.indices[row * width + col]!
      const at = (screenRow * screenWidth + screenCol) * 4
      if (input.transparentIndex !== null && index === input.transparentIndex) {
        if (input.isFirstFrame) {
          paint(shown, at, index * 3, 0)
        }
        // Later frames: skip (the underlying canvas shows through).
        continue
      }
      paint(shown, at, index * 3, 255)
    }
  }

  let after: Uint8Array
  if (input.disposal === 2) {
    // Restore to background. PIL's rule: prefer the transparency index
    // (alpha 0) whenever the file has one — the frame's own, falling
    // back to the first frame's — and only fill with the background
    // color (opaque) when there is no transparency at all.
    const t = input.firstTransparentIndex ?? input.transparentIndex
    after = new Uint8Array(shown)
    for (let row = 0; row < height; row++) {
      const screenRow = top + row
      if (screenRow < 0 || screenRow >= screenHeight) continue
      for (let col = 0; col < width; col++) {
        const screenCol = left + col
        if (screenCol < 0 || screenCol >= screenWidth) continue
        const at = (screenRow * screenWidth + screenCol) * 4
        if (t !== null) paint(after, at, t * 3, 0)
        else paint(after, at, input.backgroundIndex * 3, 255)
      }
    }
  } else if (input.disposal === 3) {
    // Restore to previous: the state before this frame was drawn.
    after = new Uint8Array(canvasBefore)
  } else {
    after = shown
  }

  return { shown, after }
}
