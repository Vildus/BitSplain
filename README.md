# Unzipped

**Decompression, step by step.** Load a compressed file and watch it decode one
decision at a time — every bit, every table, every branch — as a scrubbable
timeline of decoder steps.

[![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white)](https://vuejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Vite](https://img.shields.io/badge/Vite-646CFF?logo=vite&logoColor=white)](https://vite.dev)
[![Vitest](https://img.shields.io/badge/Vitest-6DA75D?logo=vitest&logoColor=white)](https://vitest.dev)
[![Playwright](https://img.shields.io/badge/Playwright-89E0FF?logo=playwright&logoColor=black)](https://playwright.dev)
[![100% local — no uploads](https://img.shields.io/badge/100%25_local-no_uploads-38BDF8)](#)

How does gzip actually work? What does the zip central directory contain? Why
does zstd read its bitstream backwards? What does the Burrows–Wheeler
Transform *look like*? Unzipped answers all of that interactively: it decodes
20 format families — lossless ones bit-exact, lossy ones down to the
last rounding — and replays every internal decision of the decoder as a
step you can inspect, filter and scrub through, like a debugger for
decompression.

> **Nothing is ever uploaded.** Every decoder runs locally in your browser —
> there is no backend. Drop a file, and it never leaves your machine.

## The 20 formats

| Format | Extensions | What you can watch |
| --- | --- | --- |
| **gzip** | `.gz` `.gzip` | Header fields, stored/fixed/dynamic DEFLATE blocks, Huffman tables, LZ77 window, CRC-32 |
| **ZIP** | `.zip` `.jar` | EOCD + central directory, lazy per-entry decode — stored, DEFLATE, bzip2, LZMA, zstd and xz entries, each opening its codec's views |
| **Zstandard** | `.zst` `.zstd` | Reverse bitstreams, FSE state machines, Huffman weights, repeat offsets |
| **PNG** | `.png` | Chunks with per-chunk CRC, zlib stream, scanline filters, Adam7 — image painted scanline by scanline |
| **LZMA** | `.lzma` | The adaptive probability model as living grids, drifting as it learns |
| **XZ** | `.xz` | LZMA2, multi-block/multi-stream, CRC32/CRC64/SHA-256, delta + BCJ filters |
| **FLAC** | `.flac` | Metadata, LPC prediction + Rice residuals, decoded as an audio waveform; also opens from MP4 `fLaC` and MKV `A_FLAC` tracks |
| **bzip2** | `.bz2` `.bz` | RLE1 + BWT matrix + move-to-front + RUNA/RUNB + rotating Huffman tables |
| **GIF** | `.gif` | LZW dictionary filling in, interlacing, animation with transparency + disposal |
| **7z** | `.7z` | Encoded headers, folder coder chains, substream slicing, Delta/BCJ filters |
| **JPEG** | `.jpg` `.jpeg` | Baseline + progressive scans, DQT/DHT markers, MCUs, the IDCT |
| **Brotli** | `.br` | Context maps, meta-blocks, the static 122 KB dictionary + word transforms |
| **Ogg Opus** | `.opus` | Ogg pages with CRC verification, OpusHead/OpusTags fields, the packet index from the lacing table, and the full CELT decode — EC range coder, band energies, PVQ, stereo, synthesis — with an Audio tab (waveform + band-energy map); verified against libopus to ±1 LSB |
| **LZ4** | `.lz4` | Frame + block format, token literals/lengths, xxhash32 verification |
| **MP4 / AVC** | `.mp4` `.m4v` | The ISO-BMFF box tree, sample tables, the avcC record; the full H.264 decode — CAVLC and CABAC, intra and inter prediction, motion compensation, the deblocking filter — with an Image tab (pipeline views, macroblock maps), a Motion tab (vectors, partitions, DPB, chroma interpolation) and a Playback tab with a thumbnail grid; verified against ffmpeg's decode and the JM reference decoder. FLAC, MP3, AAC and Opus audio tracks open as native scopes; ALAC is named unsupported |
| **VP8 video** | `.webm` `.mkv` | Keyframes and INTER frames through the same boolean coder, mode trees, tokens and reconstruction the WebP lossy image uses — the inter frame header/state (last/golden/alt-ref, persistent probabilities), NEAREST/NEAR/ZERO/NEW/SPLITMV motion, sub-pixel motion compensation, inter loop-filter deltas — with the Image tab (frame strip, AVC-order final/pre-filter/prediction/residual/Y/Cb/Cr views, reference-tinted motion-vector and reference views, async far-frame opens with progress), Macroblocks/DCT/EC tabs, a Motion tab (explanation, reference landing, interpolation trace) and a Playback tab; byte-exact against libvpx and ffmpeg for every frame of the inter corpus, including the hidden alt-ref |
| **Matroska / WebM** | `.mkv` `.webm` `.mka` | The EBML element tree (variable-length IDs and sizes, unknown-size elements), track tables from the Clusters with the ffprobe packet list as the oracle, codec capability chips per track; AVC, VP8, Opus, FLAC, MP3 and AAC tracks open their native decoders (AVC/VP8 Image/Motion/Playback, Opus/FLAC/MP3/AAC Audio) |
| **MP3** | `.mp3` | MPEG-1/2/2.5 Layer III: ID3v2 tags, the Xing/Info frame and its LAME gapless fields, side info, scalefactors (scfsi reuse included), every Huffman pair and count1 quad, per-granule MDCT spectra, mid/side + intensity stereo, the IMDCT + polyphase synthesis — with an Audio tab (waveform), a Spectrum tab and a Bit Reservoir ledger; verified against minimp3 and ffmpeg to ±2 LSB. MP4/MKV MP3 tracks open the same scope (the frames are concatenated so the bit reservoir survives) |
| **AAC-LC** | `.aac` `.adts` | ADTS framing + raw_data_block syntax: AudioSpecificConfig, ICS/window/grouping, sections, scalefactors, pulse, TNS, M/S + intensity stereo, PNS, every spectral Huffman tuple, and the IMDCT/window-overlap filterbank — with an Audio tab (waveform), a Spectrum tab (the actual dequantized MDCT coefficients, scalefactor bands and short-window rows), and Blocks & Codes (sections, scalefactors, TNS, the current tuple). ADTS, MP4 `mp4a` (esds + edit-list trimming) and MKV `A_AAC` (CodecPrivate) scopes; verified against ffmpeg to ±2 LSB. HE-AAC/SBR, PS, Main/SSR/LTP, CCE, PCE-defined layouts, ADIF and LATM are named rejections |
| **WebP** | `.webp` | RIFF chunks, the VP8L header, all four transforms (predictor, cross-color, subtract-green, color-indexing with bundled indices), prefix code groups, the color cache, and 2D LZ77 distances — the image painted row by row with the prediction math on hover |

Every decoder is an independent from-scratch implementation, **verified
byte-exact against a reference** (node's zlib, Python's `zipfile`/PIL, the
`zstd`/`xz`/`flac`/`bzip2`/`lz4` CLIs, libjpeg-turbo's decoder ported for
JPEG, cwebp/PIL for WebP lossless, minimp3 + ffmpeg for MP3/AAC to ±2 LSB).
No third-party decompression library ships to production.

## Quick start

```sh
npm install
npm run dev        # start the dev server
```

Open the app, drop a compressed file on it (or pick a built-in sample) and use
the timeline: `←`/`→` step, `space` plays, the scrubber jumps, and the filter
checkboxes hide/show step categories.

The app is a **player for decompression**: the decoder records every decision
it makes — every bit read, every table entry, every match copied — into a step
log, and the UI replays it. Scrub to any point and the whole view (output
bytes, tables, images, waveforms) is reconstructed exactly as the decoder saw
it at that moment. Decoded output is itself *replayed from the step log*, which
doubles as a consistency check.

## What you can see

- **Overview tab** — the gzip header field by field (magic, CM, FLG flags,
  MTIME, XFL, OS, FEXTRA/FNAME/FCOMMENT/FHCRC), trailer CRC-32/ISIZE
  verification, and a table of all blocks with their stats. For zips: the
  EOCD summary, or — when an entry is open — its local header compared
  field-by-field against the central directory (placeholders from streamed
  entries stand out).
- **Files tab (zips)** — the central directory as a table (name, method,
  mtime, CRC, sizes, offsets) with per-entry decode buttons; the listing
  pass is annotated like `unzip -l`. **ZIP works like a real unzip tool**:
  loading only lists it, and clicking a file entry decodes *that* entry on
  demand — only what you open gets decompressed, like in reality. Entries
  compressed with bzip2, zstd, LZMA or xz open into **that codec's world**:
  the sidebar, blocks and format tabs switch to the entry's codec (the BWT
  tab for a bzip2 entry, the FSE state grids for zstd, the adaptive
  probability model for LZMA), while the timeline still walks the zip's
  framing steps around the inner stream — the breadcrumb returns to the
  listing.
- **Literals tab (zstd)** — the block's decoded literals buffer, with a
  cursor on the literal currently being decoded, the consumed segment
  highlighted when a sequence executes, and a read cursor showing where
  the next sequence will read from.
- **Blocks & Codes tab (zstd)** — per block: literals section, the Huffman
  table with real codes, meanings and a tree view (both highlight the
  current literal's code; the row being weighed lights up during weight
  decoding, along with the weight-compression FSE table shown as TWO
  stacked state grids — one per interleaved state stream, the live one
  bright, the sibling parked at its last state — plus a region strip
  showing what the tree description's header byte covers), and the three FSE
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
  Annotated steps get **per-field coloring**: a DEFLATE match shows its
  length code (blue solid), length extra bits (blue checkerboard),
  distance code (amber solid) and distance extra bits (amber
  checkerboard); a zstd sequence colors the three FSE state machines
  (literal-length, match-length, offset) so the interleaved reads become
  visible; JPEG shows category code vs amplitude bits, LZ4 the token's
  nibbles and match offset vs extension bytes, FLAC the Rice quotient vs
  remainder, Brotli the distance code vs extra bits. MP3 annotates its
  whole bit grammar: the 13-field frame header (sync, version, layer,
  bitrate index…), the side info field by field (part2_3_length,
  global_gain, table_select, regions…), each scalefactor value labeled
  with its band, and the reservoir step anchored on the actual
  main_data_begin + scfsi bits in the side info. Zero-bit reads (scfsi
  reuse, slen 0) show a badge instead of a phantom highlighted bit.
  Solid fill = table-coded bits, checker = raw "+ n" bits, cross-hatch =
  structural bits — with a legend explaining the current step's colors.
- **Blocks & Codes tab (DEFLATE)** — the block-centric view: header bits
  (BFINAL / BTYPE), per-block stats, and for dynamic blocks the full
  three-stage table construction: the 19-symbol code-length alphabet
  (HCLEN × 3 bits), the HLIT+HDIST code lengths as a color-coded grid,
  and the final canonical tables as both code tables and SVG trees.
  Fixed blocks show the RFC 1951 §3.2.6 tables; stored blocks show
  LEN/NLEN.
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
  painted progressively as the timeline walks the sample steps. Scroll or
  the +/− buttons zoom toward the cursor; drag pans; a slim overview strip
  shows the whole segment with the viewport rectangle. Zoomed out the lanes
  draw a solid min/max envelope, medium zoom a connected polyline, and
  zoomed in an Audacity-style sample view — center-line stems with one dot
  per sample. When the current step is a residual sample, the prediction
  story is drawn on the lane: a violet trail marks the history samples the
  predictor read (tap-weighted), a hollow marker shows the predicted value,
  and an amber connector spans the prediction error — with a numeric readout
  (predicted → actual, residual) beneath. Hover a sample — decoded or not —
  for its exact value plus the prediction math of the step that produced
  it; click to jump to that step. A ▶ play button plays the segment
  through Web Audio with a playhead over the lanes.
- **Audio tab (MP3)** — the decoded segment's waveform (zoom/pan/play,
  like FLAC's) with the LAME gapless region bracketed: green dashes mark
  the encoder delay at the head and the padding at the tail that players
  trim. The **Spectrum tab** shows the current granule's 576 MDCT lines
  filling in live, one Huffman pair or count1 quad at a time — the lines
  the timeline just decoded glow amber, scalefactor bands are shaded,
  and a granule selector jumps straight to any granule's decode. A
  toggleable **scalefactor floor** overlays the per-band quantization
  staircase: each band's smallest representable nonzero magnitude
  (scf[b]), building group by group as the scalefactors are read. The
  **Blocks & Codes** tab is step-driven: side info → scalefactors (a dB
  staircase chart, per band, colored by group, scfsi-reused groups
  hatched) → the actual Huffman codebook (the packed tree with the
  current code's path highlighted, plus the full code list) → granule
  summary → stereo → synthesis, with the decode explained at every
  stage. The **Bit Reservoir tab** is the ledger of MP3's borrow/spend
  trick: a segment-wide reach map showing every frame's main-data
  window on one byte axis (borrowed reaches teal, own bytes sky, click
  to jump) with a live read cursor — the byte the current step consumes,
  as a full-height amber line on the map and in the strips of every
  affected row, so the borrow is visible in real time — plus one row
  per frame with main_data_begin, bytes taken from earlier frames, and
  a strip showing exactly which byte ranges on the file each frame's
  main data reached back into.
- **Audio tab (AAC)** — the synthesized waveform (zoom/pan/play) of the
  current lazy frame segment, with a full-height amber playback cursor over
  the waveform (mapped through zoom/pan, plus a dimmer decode-position
  marker), and the edit-list priming trim marked when the container carries
  one. The **Spectrum tab** shows the AAC coefficient buffer itself, not a
  PCM FFT: as the timeline walks a frame it fills with the dequantized MDCT
  lines each spectral Huffman tuple wrote, and at the frame's synthesis step
  it becomes the exact post-PNS/stereo/intensity/pulse/TNS filterbank input.
  A scalefactor lane draws the per-band gain staircase (noise/intensity bands
  marked distinctly), with the current band outlined and a toggle that
  deactivates in place. Eight-short windows appear as eight 128-slot rows
  (960-sample frames use 120 lines per row, the reference's 128-stride
  layout). **Blocks & Codes** follows the decode stage by stage: element and
  window-group anatomy, section band maps, scalefactor and spectral Huffman
  trees with the current code path/row highlighted, pulse, TNS, stereo and
  synthesis. The Codes stage is a two-column grid: the code table beside
  the spectrum/band map on row 1, and the Huffman tree spanning both
  columns below. Long windows are labelled “long window” instead of a
  meaningless group 0; short groups name their window ranges. ADTS and the
  MP4/MKV AudioSpecificConfig steps anchor to their real bytes.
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
  **PNG works like a real image decoder**: the image paints progressively —
  strictly from completed scanlines, so only decoded pixels ever show — with
  an amber glow on the just-completed scanline and a live sky-blue highlight
  over the pixels the current DEFLATE step is writing (a literal lights one
  pixel; a long match lights a strip, across rows when it spans them). Hover
  any pixel for its RGBA value and the filter-math inspector (the a/b/c
  neighbor swatches and the predictor formula it used); click a pixel to jump
  to its scanline's step. The filter strip (one color-coded cell per
  scanline) and the Adam7 pass map jump to their scanline steps on click.
- **Contexts tab (Brotli)** — the context LUT as a live heat map with the
  current insert/copy command's context ringsed, plus meta-block and
  distance-ring sidebars.
- **Image tab (WebP)** — a Photoshop-style zoomable canvas (the PNG
  treatment: wheel zoom, pan, pixel grid, minimap) where the image paints
  **strictly from completed rows** — every inverse transform is row-local,
  so a finished residual row means a finished final row. A toggle switches
  between the final image and the **pre-transform residual** (what the
  entropy coder actually coded — palette indices, predictor residuals), and
  another renders the **alpha channel alone** as grayscale; transparency is
  composited over the checkerboard, so transparent, semi-transparent and
  opaque black are three different things. View chips switch between the
  main image and the **sub-images** the decoder walked first — the
  predictor map (colored by prediction mode), the color map, the entropy
  image (colored by prefix code group) and the palette — with an *auto*
  mode that follows whichever image the timeline is decoding. The current
  step's pixels glow sky-blue (a literal lights one pixel; a copy lights a
  strip across rows). The right-hand column superimposes the maps onto
  the final image at a chosen opacity — the predictor map (colored by
  prediction mode, with a legend of the modes in use), the color map,
  or the entropy image (colored by prefix code group) — with block
  sizes that account for palette packing. Hover any pixel for its RGBA
  value and the **prediction math**: the L/T/TR/TL swatches, the
  predictor formula it used, and the predicted + residual = final
  arithmetic; hover a map cell to have its meaning explained (the
  prediction mode and the main-image region it governs, the color
  multipliers, the code group, the palette entry). Click a pixel to
  jump to its row's step. In Blocks & Codes,
  the five code tables per group highlight the symbol being decoded (the
  selection follows the spatially variant groups as you scrub pixels),
  the code-length grid fills in as the table is read, and every table
  sorts by code or by symbol with its SVG tree beside it.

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
│   │   └── brotli-model.ts#   BrotliFileModel + selectable meta-block blocks
│   ├── lz4/               # LZ4: eager frames (byte-exact, frame format v1.6)
│   ├── webp/              # WebP lossless (VP8L): eager image + transforms
│   ├── mp3/               # MP3 (Layer III): eager container + frame index,
│   │   ├── decode-mp3-container.ts #   ID3v2/v1, frame sync scan, Xing/Info + LAME tag
│   │   ├── decode-mp3-core.ts       #   side info, scalefactors, Huffman, stereo, IMDCT
│   │   │                            #     + polyphase synthesis (a faithful minimp3 port)
│   │   ├── decode-mp3-segment.ts   #   the segment driver: reservoir + filter state
│   │   ├── tables.ts                #   verbatim minimp3 tables (sfb bands, Huffman)
│   │   └── mp3-model.ts             #   Mp3FileModel: LRU segments + state anchors
│   ├── aac/               # AAC-LC: ADTS framing + raw access units,
│   │   ├── config.ts                #   AudioSpecificConfig / ADTS config + named rejections
│   │   ├── syntax.ts                #   elements, ICS, sections, scalefactors, PNS/TNS/stereo
│   │   ├── huffman.ts               #   generated scalefactor + 11 spectral codebooks
│   │   ├── filterbank.ts            #   folded IMDCT, KBD/sine windows, overlap state
│   │   ├── aac-model.ts             #   AacFileModel: lazy segments + state snapshots
│   │   └── aac-spectrum.ts          #   the Spectrum tab's coefficient-buffer view
│   │   ├── decode-vp8l.ts #   the RIFF walk + image-stream decoder (step generator)
│   │   ├── prefix codes   #   via the shared Huffman machinery + simple/
│   │   │                  #     normal code reading, single-leaf zero-bit codes
│   │   ├── transforms.ts  #   predictor / cross-color / subtract-green /
│   │   │                  #     color-indexing inverses (all row-local)
│   │   ├── constants.ts   #   the 120-entry 2D distance map, code-length order
│   │   └── webp-model.ts  #   WebpFileModel: chunks, groups, rows, pixel replay
│   ├── byte-filters/      # xz/7z conversion filters (liblzma ports):
│   │   └── filters.ts     #   delta + BCJ x86/ARM/ARMThumb/ARM64/PowerPC/
│   │                      #   SPARC/RISC-V, per-conversion written bytes
│   ├── xxhash64.ts        #   XXH64 for zstd content checksums
│   ├── model.ts           #   gzip model + block aggregation + output replay
│   ├── steps.ts           #   the step model (discriminated union of ~30 types)
│   └── limits.ts          #   size guards (10 MiB hard cap, 1 MiB warning)
├── formats/              # the plugin registry: detection + per-format models
├── stores/               # Pinia: file (model + scopes), timeline (playback),
│                         #        view (tabs/selection)
├── components/           # presentational components + tab panels
└── views/                # LoaderView (drop zone + samples), WorkbenchView
```

Key design decisions:

- **The decoders are generators.** Every decode is a lazy step generator —
  zip entry decoding, 7z folders, FLAC segments, GIF frames, JPEG scans,
  Brotli meta-blocks, MP3 segments and AAC segments all decode on demand,
  cached LRU (MP3 segments chain through the bit reservoir and the
  per-channel filter state; AAC segments chain the filterbank overlap and
  PNS generator state, snapshotted per segment index). Every step is anchored
  to absolute bit positions in the input.
- **The step log is the single source of truth.** Decoded output is
  *replayed* from the steps themselves (`replayOutput`), which doubles as a
  consistency check.
- **Independent implementations are the test oracles**: node's zlib for gzip
  and Brotli round-trips (the reference implementation), Python's `zipfile`
  for the zip samples, `fflate` (devDependency only) for randomized
  zip/zstd fuzzing, the reference `zstd` CLI for a 48-file zstd corpus, PIL
  for a 39-file PNG corpus (all color types × bit depths × interlace, every
  filter, palette+tRNS) with pixel-exact RGBA comparison, the `flac` CLI for
  a generated WAV corpus, the `bzip2` CLI for a 29-fixture corpus, PIL for a
  14-fixture GIF corpus and a 19-test progressive JPEG corpus (all four SOF2
  scan routines, every subsampling, odd sizes, restart markers, refinement
  bits), the reference `lz4` CLI for a 50-test LZ4 corpus, and the `xz` CLI
  for a 96-test xz filter corpus (delta distances, every BCJ architecture,
  multi-filter chains, real x86 machine code), and **Python 3.14's zipfile
  for a 12-fixture zip inner-methods corpus** (bzip2, LZMA and zstd entries,
  data-descriptor variants, the deprecated zstd method 20 — spliced, since
  no writer emits it — and hand-built xz-95 archives around real liblzma
  streams), and **cwebp + PIL for a 22-fixture WebP corpus** (all four
  transforms, pixel bundling at 1/2/4 bits, color caches, meta-huffman
  entropy images, single-leaf zero-bit codes, tiny/odd/aspect-extreme
  sizes, and −z 0/6/9 effort variants). No third-party decompression
  library ships to production.

## Testing

```sh
npm test              # unit + component tests (Vitest, jsdom, @vue/test-utils)
npm run test:coverage # with V8 coverage
npm run test:e2e      # Playwright browser tests (real build via vite preview)
npm run typecheck     # vue-tsc
```

**The oracle corpora generate themselves.** On the first run every corpus
builds under the gitignored `.corpus/` directory (later runs hit the cache)
— nothing is expected to pre-exist anywhere. That needs the reference tools
on PATH (`zstd`, `7z`, `xz`, `bzip2`, `lz4`, `flac`, `lame`, `ffmpeg`,
`cwebp`, `python3` with PIL, `cmake` + `gcc` for the Opus and minimp3
oracles, which are cloned and built automatically); a missing tool fails
the run loudly instead of skipping the gates.

**The built-in samples are frozen.** `npm run samples` only ever creates
*missing* files — the committed bytes in `public/samples/` are canonical, so
every machine runs identical fixtures regardless of its local toolchain
versions (the generators are the reference implementations themselves, so
their output drifts by version). Re-pin deliberately with
`npm run samples -- --force`.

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
  block selection, filters, playback, file upload, unsupported-file
  rejection, CRC mismatch display.

## Roadmap

- Streaming decode + virtualized step log for very large files (the decoder
  API is already shaped for it).
- More codec epics: VP9, APNG, ZIP64, MP2/ALAC, then AV1; the
  container registry already names their unsupported chips honestly.
- JPEG follow-ups: arithmetic coding, lossless JPEG (SOF3), 12-bit and
  RGB/YCCK colorspaces (restart resynchronization already has steps).
- 7z follow-ups: BCJ2 (the stream-splitting variant needing multi-stream
  folder plumbing), Deflate/BZip2 folders, and other chained coders.
- GIF follow-ups: plain-text extensions (zoom/pan + hover already use
  ZoomableCanvas).
- FLAC follow-ups: whole-file MD5 verification (needs a full decode), Ogg
  FLAC.
- Per-step documentation cards linking decisions to RFC sections.

## Limits (v1)

Formats that decode the whole stream up front are hard-refused above
**10 MiB** compressed. The lazily-decoded formats (FLAC, GIF, animated WebP,
JPEG, MP3, AAC, MP4, MKV, 7z) have **no size refusal** — only the parts you open
decode — and show a dismissible note above **64 MiB**. A separate warning
appears when decoded output exceeds **1 MiB**. The step log runs lean: hot
per-symbol steps carry no materialized descriptions or code strings (both
derive on demand — ~105 B/step on a photo PNG, roughly a third of the
pre-diet cost), so multi-million-step files stay well inside the envelope
that the virtualized step log (roadmap) will eventually lift entirely.
