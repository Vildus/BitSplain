# Known issues & deferred work

## Image tab: per-pixel painting is O(W×H) per frame

**Status:** deferred (fine for the current sample sizes; will matter for
large real-world images).
**Where:** `src/components/PixelCanvas.vue` — `paint()` / `rebuildMask()`.

The canvas rework fixed the old interlace future-pixel leak (the legacy
full-image `putImageData` + cover-undecoded-rows path painted pass-6/7 pixels
of a row long before they decoded). Painting now composes strictly from the
decoded mask — interlace-aware — so only decoded pixels ever show. But the
price is a per-pixel `fillRect` loop over the whole image on every repaint
(every `completedCount` change during playback, every hover, every pan).

**Fix (when performance matters):** cache a composed offscreen canvas keyed by
`completedCount` (rebuild only when it changes; scrubbing backwards recomputes
— bounded by total pixels) and blit it with scale/translate transforms instead
of re-looping pixels. Interlaced images can't use per-row blits (pass pixels
are scattered), so the cache must be whole-image. The pixel grid, amber
current-line, byte cursor, and hover outline stay as overlays on top of the
blit. Consider `createImageBitmap` + `drawImage` with `imageSmoothingEnabled =
false` for the zoomed blit.

Verify while doing this that the amber current-scanline highlight and the byte
cursor still map through `pixelCursor()` for interlaced rows (unit tests for
the geometry exist in `tests/unit/canvas-math.spec.ts`).
