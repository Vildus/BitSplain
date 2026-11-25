# Exploded View

A web app that takes compressed files apart — **decompression step by step**,
for 13 lossless and lossy formats: every bit, every decision, every table.

Load a `.gz`, `.zip`, `.zst`, `.png`, `.lzma`, `.xz`, `.flac`, `.bz2`,
`.gif`, `.7z`, `.jpg`, `.br` or `.lz4` file and watch it decode in
front of you:
gzip header fields, the zip End Of Central Directory and central directory
listing, stored/fixed/dynamic DEFLATE blocks, Huffman tables being constructed
from code lengths, literals, LZ77 back-references, zstd's reverse bitstreams
and FSE state machines with repeat offsets — the whole process as a scrubbable
timeline of decoder steps.

> Supported: **gzip**, **ZIP** (stored + DEFLATE entries), **Zstandard**
> (Huffman + FSE, checksums), **PNG** (chunks, zlib, scanline filters,
> Adam7), **LZMA** (.lzma), **XZ** (LZMA2, CRC32/CRC64/SHA-256 checks,
> multi-block, multi-stream), **FLAC** (RFC 9639: metadata, LPC + Rice
> residuals, an audio waveform tab), **bzip2** (RLE1 + BWT + MTF +
> RUNA/RUNB + rotating Huffman tables, with dedicated BWT and MTF tabs)
> and **GIF** (GIF87a/89a: LZW, interlacing, animation with disposal —
> decoded lazily frame by frame, pixel-exact against PIL). The format
> layer is a plugin registry.

## Quick start

```sh
npm install
npm run dev        # start the dev server
```

Open the app, drop a compressed file on it (or pick a built-in sample) and use
the timeline: `←`/`→` step, `space` plays, the scrubber jumps, and the filter
checkboxes hide/show step categories.

**PNG works like a real image decoder**: chunks with per-chunk CRC
verification, the IDAT zlib stream decoded by the shared DEFLATE engine, and
then — interleaved with the decompression steps, exactly like a streaming
decoder — per-scanline filter steps (None/Sub/Up/Average/Paeth). The **Image
tab paints the picture scanline by scanline as you scrub the timeline**, with
a color-coded filter strip alongside and a hover inspector showing each
pixel's filter math (the a/b/c neighbors and the predictor formula). Adam7
interlacing shows the seven passes filling in at their true positions.

**ZIP archives work like a real unzip tool**: loading a zip only lists it
(EOCD + central directory walk — no decompression). Clicking a file entry
decodes *that* entry on demand; the timeline then walks its steps, and the
breadcrumb (`container › file.txt`) switches between the listing scope and
the entry's decode scope. Only what you open gets decompressed — like in
reality.

## What you can see

- **Overview tab** — the gzip header field by field (magic, CM, FLG flags,
  MTIME, XFL, OS, FEXTRA/FNAME/FCOMMENT/FHCRC), trailer CRC-32/ISIZE
  verification, and a table of all blocks with their stats. For zips: the
  EOCD summary, or — when an entry is open — its local header compared
  field-by-field against the central directory (placeholders from streamed
  entries stand out).
- **Files tab** (zips) — the central directory as a table (name, method,
  mtime, CRC, sizes, offsets) with per-entry decode buttons; the listing
  pass is annotated like `unzip -l`.
- **Literals tab (zstd)** — the block's decoded literals buffer, with a
  cursor on the literal currently being decoded, the consumed segment
  highlighted when a sequence executes, and a read cursor showing where
  the next sequence will read from.
- **Blocks & Codes tab (zstd)** — per block: literals section, the Huffman
  table with real codes, meanings and a tree view (both highlight the
  current literal's code; the row being weighed lights up during weight
  decoding, along with the weight-compression FSE grid), and the three FSE
  tables as **state grids**: every state is a cell (symbol, nbBits,
  baseline) colored by symbol, the grid starts empty and fills in as the
  normalized counts are read step-by-step, and the live FSE states light
  up as sequences decode — with a transition strip showing the state →
  read bits → next-state arithmetic. Literal decoding is per-symbol (one
  timeline step per Huffman code, badged LITERAL vs SEQUENCE), and the
  Huffman-weight stream and FSE table descriptions are walked
  step-by-step too. In the Output tab, sequences color their
  literal-copied bytes blue and their match-written bytes amber (with
  the green copy source); idle bytes are tinted by origin.
- **Bit stream tab** — the exact bits the current step consumes, shown in
  DEFLATE's read order (LSB-first within bytes — a classic source of
  confusion, made visible), plus a hex dump that follows the timeline.
- **Blocks & Codes tab (DEFLATE)** — the block-centric view: header bits (BFINAL /
  BTYPE), per-block stats, and for dynamic blocks the full three-stage table
  construction: the 19-symbol code-length alphabet (HCLEN × 3 bits), the
  HLIT+HDIST code lengths as a color-coded grid, and the final canonical
  tables as both code tables and SVG trees. Fixed blocks show the RFC 1951
  §3.2.6 tables; stored blocks show LEN/NLEN.
- **LZ77 window tab** — the 32 KiB window as a map with the current match's
  source and destination ranges, plus the copied text and the overlap trick
  when `length > distance`.
- **Model tab (LZMA/xz/7z)** — the adaptive probability model as living grids:
  `is_match` (12 states × 16 pos_states), the rep decisions, `is_rep0_long`,
  the literal tree for the active context (0x300 cells), the distance coder
  (pos_slot, spec_pos, align) and the length coder. Cells are colored red
  (bit 1 likely) ↔ blue (bit 0 likely), drift as the model learns while you
  scrub the timeline, and the current decision's cell is outlined. The state
  machine, rep distances and lc/lp/pb readout sit in the header.
- **Audio tab (FLAC)** — the decoded segment as a per-channel waveform,
  painted progressively as the timeline walks the sample steps (every
  frame, not just the first). Scroll or the +/− buttons zoom toward the
  cursor; drag pans; a slim overview strip shows the whole segment with
  the viewport rectangle. Zoomed out the lanes draw a solid min/max
  envelope, medium zoom a connected polyline, and zoomed in an
  Audacity-style sample view — center-line stems with one dot per sample.
  When the current step is a residual sample, the prediction story is drawn
  on the lane: a violet trail marks the history samples the predictor read
  (tap-weighted), a hollow marker shows the predicted value, and an amber
  connector spans the prediction error — with a numeric readout
  (predicted → actual, residual) beneath. The zoomed-in view follows the
  decode position on timeline shifts and playback (a follow checkbox
  toggles the Web Audio playhead scroll). Hover a sample — decoded or not,
  the whole segment is decoded and the timeline just hasn't reached it —
  for its exact value plus the prediction math of the step that produced
  it; click to jump to that step. A ▶ play button plays the
  segment through Web Audio with a playhead over the lanes.
- **Image tab (GIF)** — the composited logical screen, painted
  progressively: undecoded pixels stay dimmed while the LZW codes decode
  (interlaced frames visibly fill in their four row passes), the current
  code's pixels glow amber. A frame scrubber navigates the animation and
  a ▶ button plays it with the real per-frame delays, honouring
  transparency and disposal methods.
- **LZW tab (GIF)** — the dictionary filling in as codes decode
  (literals, Clear/EOI and the growing entries, hover for each entry's
  string), the code under the cursor in binary with its pixel expansion,
  and a code-width-over-time plot where the dictionary resets stand out
  in red.
- **Files tab (7z)** — the archive listing: name, size, the folder each
  file lives in, its coder method and CRC-32; opening a file decodes
  that folder (if needed) and jumps to its slice.
- **Blocks & Codes tab (7z)** — the folder as a sandwich diagram: pack
  stream → coder chain → substream slices, with the proportional
  substream strip showing how the folder's output is cut back into files.
- **Model tab (LZMA/xz/7z)**
- **BWT tab (bzip2)** — the Burrows-Wheeler Transform as the classic diagram:
  a heat map of the whole sorted rotation matrix (blocks up to 2 KB — the
  original rotation outlined in sky at `origPtr`, the current walk row in
  amber, hover for a row preview), F/L column strips around the current row,
  and the inverse walk readout building the run-length-coded stream byte by
  byte as you scrub.
- **MTF & Runs tab (bzip2)** — the move-to-front list replayed live at the
  cursor (front byte highlighted — that's what runs repeat), the RUNA/RUNB
  run coder's bijective base-2 math spelled out (`1·2^0 + 2·2^1 + …`), and a
  position-over-time plot showing why bzip2 works: after the BWT the bars hug
  the floor, and the active Huffman table is badged per 50-symbol group.
- **Blocks & Codes tab (bzip2)** — the symbol map (which of the 256 byte
  values the block uses), the MTF-coded selector schedule as a colored strip
  (one cell per 50 symbols, the current group ringed), and each Huffman
  table's code lengths filling in as the delta-coded `"10"=+1 / "11"=−1`
  steps decode.
- **Image tab (PNG)** — a Photoshop-style zoomable canvas. Wheel zoom steps
  ×1.25 toward the cursor; drag to pan; `fit`/`1:1` buttons; a pixel grid with
  8-pixel chunk lines appears at high zoom; a minimap tracks the viewport.
  The image paints progressively — strictly from completed scanlines, so only
  decoded pixels ever show — with an amber glow on the just-completed
  scanline and a live sky-blue highlight over the pixels the current
  DEFLATE step is writing (a literal lights one pixel; a long match lights
  a strip, across rows when it spans them). Hover any pixel for its RGBA value and the
  filter-math inspector (the a/b/c neighbor swatches and the predictor
  formula it used); click a pixel to jump to its scanline's step. The filter
  strip (one color-coded cell per scanline) and the Adam7 pass map jump to
  their scanline steps on click.

The **member/block tree** on the left navigates the file structure, and the
**step inspector** at the bottom shows the full details of the current step.

## Architecture

```
src/
├── lib/                  # framework-agnostic decoder core (pure TS, no Vue)
│   ├── bit-reader.ts     #   LSB-first bit reader with exact bit positions
│   ├── huffman.ts        #   canonical Huffman construction + decoding
│   ├── crc32.ts          #   CRC-32 (RFC 1952) + FHCRC
│   ├── deflate/          #   shared DEFLATE stream decoder + RFC 1951 tables
│   ├── gzip/decode-gzip.ts   # gzip container: header, member framing, trailer
│   ├── zip/decode-zip.ts     # zip container: EOCD/CD parse + lazy entries
│   ├── zip/zip-model.ts      # ZipFileModel: eager container + per-entry decodes
│   ├── zstd/decode-zstd.ts   # zstd frames, blocks, literals + sequences
│   ├── zstd/fse.ts           # FSE (tANS) engine: counts, spread, state decode
│   ├── zstd/huffman-zstd.ts  # zstd Huffman: weights, ranks, reverse streams
│   ├── zstd/zstd-model.ts    # ZstdFileModel: frames → blocks
│   ├── png/decode-png.ts     # PNG chunks, IHDR, scanline-interleaved filters
│   ├── png/filters.ts        # None/Sub/Up/Average/Paeth reversal
│   ├── png/pixels.ts         # sample unpacking, color types, Adam7 geometry
│   ├── zlib/decode-zlib.ts   # RFC 1950 wrapper (CMF/FLG + Adler-32)
│   ├── flac/               # FLAC: eager container + frame index, lazy segments
│   ├── bzip2/              # bzip2: RLE1 + BWT + MTF + RLE2 + Huffman
│   │   ├── decode-bzip2.ts #   the stream/block decoder (step generator)
│   │   ├── bwt.ts          #   BWT inverse (the tt-vector walk)
│   │   ├── mtf.ts          #   move-to-front + RUNA/RUNB run digits
│   │   ├── rle1.ts         #   the pre-BWT run-length pass
│   │   └── replay.ts       #   cursor replay of MTF/selector state (UI)
│   ├── jpeg/              # JPEG: eager markers, lazy scans (byte-exact libjpeg port)
│   │   ├── markers.ts     #   the marker tree (DQT/DHT/SOF/SOS) + scan walker
│   │   ├── scan.ts        #   the MCU loops — baseline + the four progressive
│   │   │                  #   routines (jdphuff port: spectral selection, EOBn,
│   │   │                  #   successive approximation, refinement bits)
│   │   ├── bit-reader.ts  #   MSB-first with the FF00 stuffing rule
│   │   ├── idct.ts        #   libjpeg's jpeg_idct_islow, ported faithfully
│   │   ├── upsample.ts    #   fancy upsampling + YCbCr→RGB (jdcolor.c)
│   │   └── jpeg-model.ts  #   JpegFileModel: LRU scan cache + pixel pipeline
│   ├── 7z/                # 7z: eager container (encoded-header decode), lazy folders
│   │   ├── header.ts       #   the header tree (property IDs, folders, substreams)
│   │   ├── decode-folder.ts#   folder coder chains over pack streams (LZMA/LZMA2/Copy)
│   │   ├── cursor.ts       #   the UINT64 varint + bit-vector reader
│   │   └── 7z-model.ts     #   SevenzFileModel: LRU folder cache
│   ├── gif/                # GIF: eager container + frame index, lazy frames
│   │   ├── lzw.ts          #   LZW decode + encode (the width-growth asymmetry)
│   │   ├── decode-gif.ts   #   container parse + per-frame step generator
│   │   ├── interlace.ts    #   the four-pass row order
│   │   ├── composite.ts    #   disposal/transparency compositing (PIL-exact)
│   │   ├── gif-model.ts    #   GifFileModel: LRU frame cache + compositing chain
│   │   └── gif-writer.ts   #   deterministic writer (tests/samples, PIL-verified)
│   ├── brotli/            # Brotli: eager meta-blocks (byte-exact RFC 7932)
│   │   ├── decode-brotli.ts#   the WBITS/meta-block/command decoder (step generator)
│   │   ├── huffman.ts     #   simple + complex codes (appearance-order assignment);
│   │   │                  #     tree reads emit per-read sub-steps (scrubbable)
│   │   ├── dictionary.ts  #   the static 122 KB dictionary + 121 word transforms
│   │   ├── tables.ts      #   generated: context LUT, command LUT, dictionary geometry
│   │   ├── replay.ts      #   checkpointed cursor replay of the distance ring
│   │   │   └── brotli-model.ts#   BrotliFileModel + selectable meta-block blocks
│   ├── lz4/               # LZ4: eager frames (byte-exact, frame format v1.6)
│   ├── byte-filters/      # xz/7z conversion filters (liblzma ports):
│   │   └── filters.ts     #   delta + BCJ x86/ARM/ARMThumb/ARM64/PowerPC/
│   │                      #   SPARC/RISC-V, per-conversion written bytes
│   └── xxhash64.ts           # XXH64 for zstd content checksums
│   ├── model.ts          #   gzip model + block aggregation + output replay
│   ├── steps.ts          #   the step model (discriminated union of ~30 types)
│   └── limits.ts         #   size guards (10 MiB hard cap, 1 MiB warning)
├── formats/              # plugin registry (gzip, zip today; zstd/lzma later)
├── stores/               # Pinia: file (model + scopes), timeline (playback),
│                         #        view (tabs/selection)
├── components/           # presentational components + tab panels
└── views/                # LoaderView (drop zone + samples), WorkbenchView
```

Key design decisions:

- **The decoders are generators.** gzip decodes eagerly today, but zip entry
  decoding is already lazy (`openEntry` is the only decompression trigger,
  cached per entry) — a planned streaming/virtualization iteration only
  changes the consumer. Every step is anchored to absolute bit positions in
  the input.
- **The step log is the single source of truth.** Decoded output is
  *replayed* from the steps themselves (`replayOutput`), which doubles as a
  consistency check.
- **Independent implementations are the test oracles**: node's zlib for
  gzip round-trips, Python's `zipfile` for the embedded zip sample, `fflate`
  (devDependency only) for randomized zip/zstd fuzzing, the reference `zstd`
  CLI for a 48-file zstd corpus, and **PIL for a 39-file PNG corpus** (all
  color types × bit depths × interlace, every filter, palette+tRNS) with
  pixel-exact RGBA comparison — plus a byte-precise `ZipWriter` test helper
  for edge cases real tools won't emit, the `flac` CLI for a generated WAV
  corpus, the `bzip2` CLI for a 29-fixture corpus (all levels, long
  runs, random data, multi-block, multi-stream, corruption/truncation
  rejection — every one byte-exact), **PIL for a 14-fixture GIF
  corpus** (static, animated, transparency, disposal mix, interlaced,
  local color tables, forced mid-stream LZW clears) with per-frame
  pixel-exact RGBA comparison — PIL also reads our hand-crafted
  writer's output, a mutual oracle — and **PIL for a 19-test
  progressive JPEG corpus** (SOF2: all four scan routines, every
  subsampling, odd sizes, restart markers, refinement correction
  bits, truncation) with pixel-exact RGBA comparison against
  libjpeg-turbo's jdphuff — and **node's zlib brotli (the
  reference implementation) for a 69-test Brotli corpus**: qualities
  0-11, lgwin 10-24, all modes, dictionary transforms, block
  switching, uncompressed meta-blocks, ~250 randomized fuzz fixtures
  on top — **the reference lz4 CLI for a 50-test LZ4 corpus**, and
  **the xz CLI for a 96-test xz filter corpus** (delta distances,
  every BCJ architecture, multi-filter chains, real x86 machine code):
  every quality and block size, dependent blocks, block/content
  checksums (a ported xxHash32 verifies them all), stored blocks,
  overlapping matches, 255-length extensions, multi-frame files with
  skippable frames, corruption rejection. No third-party decompression
  library ships to production.

## Testing

```sh
npm test              # unit + component tests (Vitest, jsdom, @vue/test-utils)
npm run test:coverage # with V8 coverage
npm run test:e2e      # Playwright browser tests (real build via vite preview)
npm run typecheck     # vue-tsc
```

The suite covers:

- **Decoder core** — bit reader (LSB order, byte boundaries, exhaustion),
  Huffman construction (canonical codes, over/under-subscription, 15-bit
  depth), CRC-32 vectors, the RFC 1951 tables asserted verbatim, round-trips
  vs node zlib (60 randomized fuzz cases), multi-member files, trailing
  garbage/zero handling, corrupted CRC/ISIZE, hand-crafted bitstreams for
  BTYPE=11 / bad NLEN / distance-too-far errors, and step-log invariants
  (bit ranges, output coverage, model tree consistency).
- **Stores** — loading, size guards, warnings, fine-step re-decoding,
  timeline navigation/playback/filters, block selection and auto-follow.
- **Components** — every component mounted and asserted against a real
  decoded fixture.
- **E2E (Playwright)** — loading samples, keyboard navigation, tab panels,
  block selection, filters, playback, file upload, non-gzip rejection, CRC
  mismatch display.

## Roadmap

- Streaming decode + virtualized step log for very large files (the decoder
  API is already shaped for it).
- JPEG follow-ups: restart-marker desync recovery display beyond the
  current step (16-bit DQT fixtures done).
- 7z follow-ups: BCJ2 (the stream-splitting variant needing multi-stream
  folder plumbing); other chained coders beyond the conversion filters.
- bzip2 follow-ups: multi-stream input files with mixed levels.
- GIF follow-ups: zoom/pan + hover inspector on the image canvas (the PNG
  PixelCanvas treatment), plain-text extensions.
- FLAC follow-ups: whole-file MD5 verification (needs a full decode), Ogg FLAC.
- xz BCJ/delta filters (currently rejected with a clear error — see TODO.md).
- Per-step documentation cards linking decisions to RFC sections.

## Limits (v1)

Files are decoded eagerly in memory: the app hard-refuses compressed inputs
above **10 MiB** and shows a dismissible warning when the output exceeds
**1 MiB** (the step log grows with it).
