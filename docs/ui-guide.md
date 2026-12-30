# UI guide

BitSplain is laid out like a debugger: the timeline is docked at the top, the
file/scope tree on the left, the current step inspector on the right, and the
active tab fills the remaining space.

[← Back to README](../README.md)

## The sample picker

The loader's sample picker is a single-select category filter. `all` is
leftmost and selected by default; the other chips are the five broad
groups — gzip & DEFLATE, archives, images, audio and video. Exactly one
chip is highlighted at a time, and clicking the selected chip does
nothing (there is no auto mode and no toggle-unpin). Sample cards keep
their format/variant titles, short descriptions and tags; the IDs and
file names are stable because tests reference them.

## The timeline

Every decoder decision is a step. The timeline shows the steps for the
current scope — the whole file, or the payload you opened.

| Control | What it does |
| --- | --- |
| `←` / `→` | Move one step backward / forward |
| `Space` | Play or pause |
| Scrubber | Jump to any step |
| Category filters | Hide or show step families without changing the decode |
| Scope trail | Return from a payload to its container, track or file |

Opening a payload replaces the container steps rather than appending after
them: you walk that payload's decode, not the framing around it. A failed
open is a named error, never a silent timeline jump.

## The inspector and bit stream

The right-hand inspector describes the current step in plain language and
lists its fields. The Bit stream tab shows the exact bits the step consumed,
in the format's real read order, with a hex view following the timeline.

Annotated steps color their fields: solid fills are table-coded bits,
checkers are raw “+ n” bits, and cross-hatching is structural. Examples
include DEFLATE length/distance codes, zstd's three FSE streams, JPEG
category/amplitude bits, FLAC Rice quotient/remainder, MP3 side info and
scalefactor bands, and AAC syntax fields. Zero-bit reads get a badge instead
of a phantom highlighted bit.

## Blocks, codes and tables

Blocks & Codes follows the format's own structure:

- DEFLATE shows block headers, table construction and canonical code tables.
- zstd shows literals, sequences, Huffman weights and FSE state grids.
- JPEG/AVC/VP8/VP9 show coefficient scans, code tables and entropy state.
- AAC shows element/ICS anatomy, section and scalefactor band maps, the
  current spectral tuple, and the shared code table/tree.
- Vorbis copies that AAC frame-detail layout: packet header/config, a
  `decoding now` stage label, the code table beside the current stage
  context, and the Huffman tree full width below. There is no manual
  codebook selector or auto button — the floor/residue read under the
  timeline chooses the book. Raw floor posts, coupling and synthesis keep
  the last book dimmed with a reason; fixed slots keep step changes from
  moving the page.

Huffman tables use the standard `HuffmanTableView`: **by code** is the
default (length, then code value), and **by symbol** is one click away. The
current code's row is highlighted and scrolled into view inside the table;
the tree below it highlights the same path.

## Follow/pin selectors

Rows and chips that choose an image, frame, table or sub-block follow one
rule:

- **auto** is the leftmost sibling-styled button and is selected by default.
- While following, the chosen row/chip has an outline; a manual choice has
  the full active fill.
- Concrete choices pin; only clicking **auto** returns to following.
- Auto picks the first option that actually has content, not blindly index 0.

## Image views

Image tabs share one layout: optional player, optional image/role chips,
a right-aligned view toolbar, the canvas, a caption, and a hover readout.

- The **final image** is the default (post-filter/deblocked where
  applicable); intermediate prediction/residual stages are opt-in.
- Wheel zooms toward the cursor, drag pans, and `fit` / `1:1` restore or
  inspect at native scale. Zoom survives view switches.
- Hover reports the raw samples (RGBA, Y/Cb/Cr, residual delta) and the
  prediction math where applicable. Clicking a pixel jumps to that pixel's
  own decode step.
- Residual views offer an error tint with an honest auto-gain slider and a
  raw academic mode. Chroma planes are shown at their real resolution.
- Animated GIF/WebP/APNG add a frame scrubber and playback with real frame
  delays, transparency and disposal. APNG also has a `canvas` view (the
  composited frame over the previous canvas, revealed scanline by scanline)
  and a `frame` view (the raw rectangle before compositing). When IDAT is
  not part of the animation, explicit `animation` / `default image` role
  chips keep the static fallback inspectable; opening a frame switches
  Blocks & Codes and Output to that frame's own DEFLATE stream.

## Audio and spectrum views

Audio tabs decode lazily in segments with zoom/pan, an overview strip and a
play button. The full-height amber cursor is the playback position; a
dimmer marker shows the decode position.

Spectrum views show codec data, not a PCM FFT:

- MP3 fills each granule's 576 MDCT lines as Huffman pairs/quads decode, with
  scalefactor-band shading and a scalefactor-floor overlay.
- AAC fills the dequantized MDCT buffer from spectral tuples, then switches
  at synthesis to the exact post-PNS/stereo/pulse/TNS filterbank input. A
  scalefactor lane draws the per-band gain staircase; eight-short windows
  use eight 128-slot rows.
- Opus shows band energies, PVQ pulses and synthesis stages per packet.
  Its sidebar uses the same packet-scrubber selector as MP3/AAC/Vorbis:
  payload-sized bars, zoom/pan, double-click fit, TOC-derived hover timing,
  the open segment highlighted, and click-to-open at the packet's first
  step. Single-click opens are briefly deferred so a double-click fit is
  not swallowed by the synchronous segment decode.
- Vorbis shows the floor curve, the residue vectors and the final
  post-floor spectrum per packet, with channel and packet selectors. All
  three modes are timeline-derived: bins whose vector/floor/coupling step
  has not been reached are "not decoded yet", never zero, and synthesis
  supplies the exact final IMDCT input. Its Blocks & Codes tab follows
  the AAC stage layout and selects codebooks automatically; the
  floor/residue/mapping/mode cards appear only when no packet scope is
  open. Comments live in Overview. The Audio tab uses the same
  envelope/polyline/sample-stem renderer as MP3/AAC, and the sidebar uses
  their packet-scrubber selector style.

The MP3 Bit Reservoir tab is a ledger: a segment-wide reach map, per-frame
`main_data_begin`, and strips showing exactly which earlier bytes each frame
borrowed.

The **overlap inspector** (the Audio tab's `overlap` toggle on AAC, MP3,
Opus and Vorbis) opens the MDCT overlap-add that every one of those codecs
performs between adjacent frames/packets. Three lanes show the previous
frame's windowed contribution (A), the current frame's contribution (B), and
the mixed output (A+B), with bands for the left-context region and the genuine
windowed-overlap region. The traces are computed on demand for the open
frame/packet by replaying its decode, so the step log carries no extra
per-frame arrays.

- AAC derives the previous share with a second, saved-tail-free synthesis
  (the filterbank is linear). The waveform outlines the previous frame
  (amber) and the current frame (sky) instead of tinting the scope — a
  long-to-long overlap spans the whole frame, so a fill would paint
  everything. A segment seek restores the filterbank tail from the
  preceding frame; when the segment carries PNS noise its fresh-seed
  approximation is announced in the sidebar and Audio tab (and the overlap
  inspector says which part is exact).
- MP3 has two explicit views. **PCM** runs the current-only IMDCT through
  the same polyphase QMF history and subtracts the integer PCM, so A + B is
  the mixed waveform exactly. **IMDCT subband** shows one 18-sample subband
  at a time (32 × 18 per granule-channel; short blocks pack three 6-sample
  IMDCTs), auto-picking the first subband with energy. The QMF history is
  named in both views; 32 subbands are never drawn as if they were one
  time-domain signal.
- Opus CELT shows the 120-sample TDAC region at 48 kHz. Adjacent packets
  thread the previous CELT state exactly; a non-adjacent segment seek starts
  from a fresh state, so its first packet's previous-tail lane is honestly
  zero (and the inspector says so). CELT packets paint the waveform frame by
  frame as each frame's PCM synthesis lands.
- Vorbis uses the packet's already-windowed IMDCT outputs directly through
  the same per-sample helper as the PCM mixer, so A + B is the exact float
  mix and converting it to int16 gives the packet's PCM. The region bands
  follow `vorbisWindow` support, not sample magnitudes: long→short leaves a
  left-context region before the short head starts, while short→long's
  previous tail only spans the genuine overlap. The selected packet and one
  preceding audio packet are re-decoded on demand, so seeks stay exact and no
  trace arrays enter the step log. The first audio packet is identified as
  the no-PCM primer instead of showing an empty canvas.

## Video views

Video containers are track-first. Opening a sample decodes that picture with
steps; the Playback tab is a separate manual, picture-level player and never
splices the timeline scope.

- **Frame strip:** sample-table order with I/P/B letters and keyframe
  highlighting. The open row is amber; keyframe blue is reserved for IDRs.
- **Image tab:** final/deblocked picture by default, with pre-filter,
  prediction, residual and plane views. Reference-role chips pin a reference
  picture without leaving the step scope; the ▸ segment opens that sample's
  own decode. AV1 adds its own post-filter stages (CDEF, deblocked,
  reconstruction, prediction, residual; right-to-left reads in pipeline
  order with final leftmost), seven reference types and
  temporal-unit member chips. Intra-block-copy blocks are labelled as
  current-frame copies (DV, not a reference MV) in the hover readout,
  Macroblocks, DCT and Motion views, with their own map tint. Palette
  blocks name their luma/chroma palette sizes in the same readouts. The
  final caption also names super-resolution (coded → upscaled width) and
  applied film grain; grain is display-only, so reference views and later
  inter prediction stay clean.
- **Macroblocks / DCT tabs:** AV1 uses the VP9 treatment with its own 4×4-MI
  geometry: partition/mode/skip/transform/reference maps, a segment map
  with its own categorical palette, quant cards, token-driven
  transform-unit coefficient grids in natural scan order, and the
  selected TU's prediction → residual → reconstruction → deblocked →
  CDEF → final pipeline. The quant card names qmatrix levels and marks
  lossless/WHT blocks.
- **EC tab:** AV1 is a multi-symbol arithmetic view, not a bool decoder.
  The value table lists the block/partition/TU's arithmetic symbols; the
  selected symbol shows its full CDF row, cumulative interval, code
  position, range/dif/cnt state, renormalization bytes and probability
  adaptation. The table stays at block scope as the timeline moves —
  token steps select the symbol that produced them instead of swapping
  in a one-TU table — and the range strip has no animated color
  transition. Full CDF rows are re-derived on demand for the selected
  scope and cached, never stored in the hot step log.
- **Motion tab:** macroblock partitions, motion vectors, reference landing
  and the interpolation derivation. AV1 shows all seven reference types,
  compound pairs, sample cells and the exact 8-tap interpolation trace;
  warp/OBMC/inter-intra blocks keep their parameter/source views with an
  honest derivation note. Intra-block-copy blocks have no reference slot,
  so their landing is the current frame's pre-filter reconstruction with
  the DV rectangle. Pins are explicit and release when the subject moves.
- **Playback tab:** a chosen display-order window, real per-frame durations,
  and a thumbnail grid. Clicking a thumbnail opens that frame's real step
  decode in the Image tab. AV1 decodes the window in one state walk, treats
  hidden pictures as dependencies, and turns only real display events into
  thumbnails. Opening a far AV1 sample also walks its dependent frames
  asynchronously with a progress banner; a newer open cancels the stale one.
- **Vectors overlay:** arrows, outlines and tints are vector paints over the
  picture, not baked pixels, and every element draws at the opacity slider's
  literal value (50% is 50% alpha, 100% is full cover).

## AVIF item views

AVIF is item-first, not track-first. The sidebar lists the primary item,
coded tiles, auxiliary items and metadata items, with the ISO-BMFF box tree
underneath. Opening the primary item replaces the container steps with its
AV1 decode; the scope trail returns to the item graph.

- **Still image:** a single `av01` item opens directly in the normal AV1
  Image panel — there is no composite mode. It has the full
  final/CDEF/deblocked/reconstruction/prediction/residual/plane views,
  macroblock overlays, hover readouts and pixel jumps. Opening an item
  lands on its final decode step so the picture is visible immediately;
  scrubbing backward walks the real decode. Macroblocks, DCT and EC
  inspect the same item steps.
- **Grid:** the composite canvas is assembled in YUV from the `dimg` tile
  order, cropped to the grid `ispe`. Tile chips pin a tile; "tile decode"
  switches to that tile's full AV1 pipeline while the breadcrumb still
  returns to the grid scope. Undecoded tile rows stay checkerboard until
  their steps are reached; the reveal follows each `av1:row` step's real
  64/128-pixel superblock height.
- **Transforms:** `irot`/`imir` are display transforms applied after
  decode and composition. The coded planes, hover samples and pixel jumps
  stay in bitstream coordinates; captions name the transform.
- **Metadata:** Exif and XMP items linked through `cdsc` appear in
  Overview. Alpha auxiliary images, `avis` sequences and `clap` fail with
  named errors instead of a partial or misleading picture.

## Lazy opens and progress

Large payloads open on demand. Far AVC frames decode only their dependency
closure; VP8/VP9 walk the state chain from the nearest keyframe or cached state.
Long opens show progress and can be superseded by a newer click. Closing the
scope, switching tracks or loading a new file cancels the work and clears the
per-file state.