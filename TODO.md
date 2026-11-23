# Known issues & deferred work

## Brotli: accepted scope limits

**Status:** core RFC 7932 decode is byte-exact and fully wired; three
deliberate exclusions:

- **Large-window brotli** (`BROTLI_PARAM_LARGE_WINDOW`, beyond RFC 7932)
  is rejected with a clear error — no fixture generator for it exists in
  node's zlib.
- **Detection can't load an empty `.br`** (output of 0 bytes): any file
  whose first three bits are `0,1,1` parses as a *valid empty* brotli
  stream, so `detect` requires non-empty output to avoid claiming half
  the world's text files (see `src/formats/registry.ts`).
- **Metadata meta-blocks** are skipped (their payload is not modeled as
  steps); encoders never emit them.

**Where:** `src/lib/brotli/decode-brotli.ts`, `src/formats/registry.ts`.

## JPEG: progressive scope notes

**Status:** SOF2 is fully decoded — spectral selection, successive
approximation (all four scan routines ported from jdphuff), EOBn runs
and refinement correction bits, byte-exact with PIL/libjpeg-turbo.
Deliberate exclusions:

- **Scan-script validation is strict** (bad bands, Al≠Ah−1 rejected);
  libjpeg treats some inter-scan inconsistencies as warnings.
- **The coefficient-plane serialized layout** uses the MCU-padded
  block grid for every component (the interleaved convention), so
  non-interleaved-only files carry a few unused columns on the right
  edge — invisible in pixels, visible in the DCT tab's block grid.

**Where:** `src/lib/jpeg/scan.ts`, `src/lib/jpeg/markers.ts`.

## xz: BCJ and delta filters are not implemented

**Status:** deferred (agreed scope was "core": LZMA2 + CRC32/CRC64/SHA-256 +
multi-block/multi-stream). A file using one is rejected with a clear error
step naming the filter ID.

**Where:** `src/lib/xz/decode-xz.ts` (filter chain parse).

**Fix (when wanted):** both are small, symmetrical filters chained *before*
LZMA2 in decode order (LZMA2 output → BCJ/delta → final output):
- delta (ID 0x03): a 1-byte distance property; the stateful XOR loop is in
  the xz spec §5.3.3.1.
- x86 BCJ (ID 0x04): converts CALL/JMP relative targets to absolute, with
  an optional 4-byte start-offset property; the other architectures
  (PowerPC, ARM, …) follow the same shape.
The main plumbing work: the decode pipeline currently feeds LZMA2 straight
into the shared OutputBuffer — a filter chain needs an intermediate buffer
and a `Check` computed over the *post-filter* output. The xz CLI can
generate fixtures for every variant (`xz --x86`, `xz --delta=dist=4`, …).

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
- **bzip2 BWT tab** caps the rotation matrix at 2 KB blocks (the matrix is
  O(n²) to build and render; F/L strips and the walk stay exact for any
  size), and blocks beyond 100k BWT rows collapse their walk into a single
  `bz:bwt-inverse` step (the RLE1 expansion steps still produce the output
  byte by byte).
- **bzip2 rotation-matrix sort** is O(n² log n) (`sortedRotations` with
  linear compares) — a one-time ~100 ms per 2 KB block selection; a proper
  suffix-array Doubling construction would remove it if bigger matrices are
  ever wanted.
- **GIF compositing matches PIL, not browsers** — the two disagree on the
  spec's ambiguous corners. We follow PIL (the test oracle): the canvas
  initializes to palette[0] opaque (or the transparency color at alpha 0
  for transparent first frames), disposal-2 fills prefer the transparency
  index over the background color, and only the FIRST frame writes
  transparent pixels (later frames skip them, keeping what is below).
  Browsers start fully transparent and always skip. The Image tab may
  therefore show a different background than a browser for GIFs that lean
  on those corners.
- **GIF out-of-bounds frames are clipped** to the logical screen
  (malformed per the spec); PIL grows its canvas instead. Frames beyond
  the screen edge simply don't paint outside it.
- **GIF compositing ancestors decode transiently without caching** —
  opening frame N walks back to the nearest cached frame and re-decodes
  the gap via the lightweight indices-only path (no step logs), so the
  LRU holds only frames you actually opened plus frame 0.
- **7z multi-coder folders are rejected** (BCJ+LZMA chains, BCJ2,
  PPMd, Deflate/BZip2-in-7z, AES) with the method ID named — the
  single-coder LZMA/LZMA2/Copy scope covers the CLI's default and
  explicit `-m0=lzma/lzma2` archives. Folder output is whole-folder:
  the Output tab shows the folder's bytes, not per-file scopes.
- **7z decoded-header steps anchor to the pack stream** — fields parsed
  out of the encoded end header have no literal bytes in the file, so
  their bit ranges point at the compressed bytes that produced them.
- **JPEG is baseline-only** — progressive (SOF2), arithmetic coding,
  lossless JPEG, 12-bit precision, RGB/YCCK colorspaces and
  restart-marker desync recovery are rejected or out of scope; the
  decode is byte-exact with libjpeg-turbo's islow IDCT + fancy
  upsampling + fixed-point color conversion (verified against PIL on
  21 fixtures). Truncated files zero-fill (the half-image) — flagged
  in the UI, not an error.
- **JPEG channel views show pre-upsampling planes** — the honest
  resolution of each component; the fancy-upsampling smoothing is only
  visible in the RGB view.
