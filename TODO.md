# Known issues & deferred work

## Resolved (kept for history)

- **Interlaced PNG future-pixel leak** — fixed by the PixelCanvas rework:
  painting composes strictly from completed scanlines (interlace-aware),
  no full-image `putImageData` remains.
- **Image tab per-pixel painting (the "2 fps" bug)** — fixed by the layered
  canvas architecture: the decoded image is composed once per decode progress
  into an offscreen canvas (typed-array ImageData writes, incremental forward
  updates with dirty-rect `putImageData`), and each frame is a single
  `drawImage` blit plus overlay strokes. 1080p plays at a full 60 fps with
  zero long tasks. A regression test (`tests/components/ImagePanel.spec.ts`,
  "op-count regression") fails if per-pixel painting is reintroduced.

## Remaining, accepted costs (revisit only if needed)

- **Backward scrubbing** recomposes the full image once per direction change
  (O(W×H) typed-array writes, ~10–20 ms at 1080p) — a one-off per scrub
  direction, not per frame. Fine for 1080p; 4K might warrant caching a few
  composed snapshots by `completedCount`.
- **The filter strip** caps at 2048 cells; taller images don't show every
  scanline in the strip (the canvas remains exact).
