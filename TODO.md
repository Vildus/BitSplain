# Known issues & deferred work

## AV1: staged build-out

**Status:** S1 container metadata, the S2/S3 keyframe decoder, and a
broad S4 inter/post-filter decoder are landed in `src/lib/av1/`. The
decoder is byte-exact against aomdec over the generated keyframe,
restricted-inter, post-filter and modern-tool corpora, and over all
11,353 coded frames of a real 1080p WebM, including temporal units
with multiple coded frames and hidden/show-existing display events.
Covered tools: the full intra mode set
(CFL, directional, filter-intra, intra-edge), delta-Q/delta-LF,
deblocking, CDEF, Wiener/SGRPROJ loop restoration, single/compound
references, skip mode, DRL, switchable interpolation, compound
average/distance/wedge/diff-weighted masks, inter-intra, local/global
warped motion, OBMC, reference-frame MVs, global motion, TX_MODE_SELECT,
non-DCT transforms, sub-8×8 and rectangular partitions,
intra block copy, palette prediction, segmentation, quantization
matrices, lossless/WHT, multi-tile frames, separate tile-group OBUs,
super-resolution/scaled references, film grain and multi-frame temporal
units. A container sample may hold several coded
frame OBUs and show-existing display events; the last display event
wins, and show-existing re-decodes the referenced sample's exact coded
frame (tracked by sample and frame ordinal) with its steps, followed by
an `av1:show-existing` step rather than inventing an inter frame.

The UI/lazy stage is landed: `av1-codec-entry.ts` builds the sample
model (decoding the sample's reference chain through the target),
`loadAv1Codec()`/`loadedAv1Codec()` fetch it on demand, MP4 and
MKV/WebM sidebars select AV1 tracks and open samples, the sample
replaces the container timeline (the `ScopeTrail` pops it), and the
full VP9-style video UI is live: Image (final/CDEF/deblocked/
reconstruction/prediction/residual/Y/Cb/Cr, reference chips, temporal
member chips, macroblock-map overlays and motion vectors), Macroblocks
(partition/mode/skip/tx/ref maps), DCT (quant cards, TU coefficient
grids and the prediction→post-filter pipeline), EC (block/partition
symbol tables with full CDF rows re-derived on demand), Motion
(reference map, exact interpolation trace, reference landing) and
Playback (a manual window decoded in one state walk). `av1.supported`
is true with the profile/bit-depth note; an unsupported sample opens
the decoder's named rejection in the sidebar, never a partial picture.
The lazy bundle boundary is `av1-decoder` + `av1-ui`, and
`check:chunks` proves both stay out of startup. Symbol steps use the
core `AV1_SYMBOL_FIELDS` table, so inspector text never loads the
decoder. The sidebars use the other video formats' compact I/P row
badges plus a distinct `ref N` badge for `show_existing_frame`;
`av1/labels.ts` is the core-safe helper. Monochrome is available only
through the internal AVIF auxiliary-alpha path: `isChromaRef` stops the
plane loops after luma, delta-LF reads two values (not four), and the
standalone decoder still rejects monochrome by name. Profile 1 (High)
is 4:4:4:
plane geometry, entropy contexts, post-filter unit sizes, CFL,
palette, prediction and UI plane views are subsampling-parameterized,
with profile 0 = 4:2:0 and profile 1 = 4:4:4 enforced. Super-resolution
and film grain are subsampling-parameterized too, including odd-size
4:4:4 and combined superres+grain fixtures byte-exact against aomdec.
Profile 2, multi-operating-point/scalability and HDR/BT.2020 color are
named rejections alongside monochrome and high-bit-depth variants.

The generated feature corpus covers segmentation, quantization
matrices, lossless/WHT, multi-tile and separate tile-group OBUs,
super-resolution/scaled references, and film grain (including an
odd-size canvas and superres+grain); every frame is byte-exact against
aomdec. Segmentation state follows the primary reference, qmatrix data
is generated from `iwt_matrix_ref`, superres reconstruction/upscale is
aligned and its restoration runs on the upscaled picture, and film
grain is display-only so references stay clean.

**Next:** any UI gaps the corpus fixtures surface. The generated
modern-tools fixture (cpu-used 1) covers inter-intra, wedge/diff-weighted
compound, OBMC, local warp, global motion and reference-frame MVs, and
the intra-block-copy fixture covers current-frame DVs; both are
byte-exact against aomdec. The decoder's CDF, transform, mask,
MV-projection and film-grain Gaussian tables are generated from the
pinned libaom source; normal tests do not need it.

## AVIF: staged build-out

**Status:** color still-image AVIF and `avis` image sequences are
landed. The item-based ISO-BMFF parser (`src/lib/avif/`) reads `pitm`,
`iloc` (v0/v1/v2, file and idat extents), `iinf`/`infe`, `iref` (`dimg`,
`auxl`, `thmb`, `cdsc`, `prem`), `iprp`/`ipco`/`ipma` (8/16-bit property
indices) and the `av1C`, `ispe`, `pixi`, `colr`, `auxC`, `irot`, `imir`,
`clap` and `pasp` properties. Detection claims `avif`/`avio`/`avis` by
brand while HEIC/`mif1` stay unclaimed. Still `av01` items decode through
the existing AV1 decoder with fresh state per item and exactly one
in-band sequence header, and grid items compose their `dimg` tiles in
YUV with right/bottom cropping. Both 8-bit 4:2:0 and High-profile 4:4:4
are supported; 4:4:4 grids may use odd tile origins and MC_IDENTITY
displays as full-range GBR. `irot` and `imir` are display-only
transforms, Exif/XMP `cdsc` metadata renders in Overview, and the item
scope replaces the container timeline with the AV1 steps (breadcrumb
back). Alpha auxiliary still images, alpha grids and alpha `avis` tracks
are decoded through an INTERNAL monochrome AV1 path and composited over
the color picture. `prem` references are honored by unpremultiplying RGB
after YUV conversion; alpha color metadata is ignored. Standalone
monochrome, per-tile alpha, `clap`, layered/progressive (`a1op`/`lsel`),
HDR/BT.2020 and high-bit-depth items remain named rejections; ICC
profiles are reported but not color-managed.

`avis` is a `pict` track: the AVIF sidebar lists the color sequence and
any alpha `auxv` track, frame opens replace the timeline with the real
AV1 decode, and the Playback tab decodes a manual range with track-tick
timing. `tref/auxl` and the `auxi` sample-entry URN link an alpha track
to its color track; the alpha track decodes through the same internal
monochrome path and composites instead of being silently dropped.
Show-existing display events rebuild the
referenced slot's exact frame from its saved pre-state (one frame
decode), so a 445-frame sequence is one state walk rather than
O(samples × distance), and playback does not retain a second copy of
all frame models.

The generated corpus (`scripts/make-avif-corpus.py`) covers still, cropped
2×2 grid, 4:4:4 still/grid, transforms, metadata, alpha, clap, avis
4:2:0/4:4:4 and alpha-avis fixtures. Color planes are byte-exact against
ffmpeg/libdav1d with autorotation disabled, and the sample picker
carries still, grid, rotated, Exif/XMP, High-4:4:4 and sequence samples.
UI tests cover the item sidebar, composite Image tab, tile decode mode,
transform geometry, metadata, sequence frames, Playback and alpha
compositing. The corpus also includes an alpha grid, premultiplied
alpha and an alpha `avis` track; alpha mattes are byte-exact against
libavif's decoded PNG alpha channel.

**Next:** no known AV1/AVIF feature gap in the current scope. Alpha
is decoded through the narrow internal monochrome path (standalone
monochrome stays rejected): the frame decoder runs luma-only, the
alpha item/track is linked by the container's aux references, and the
display path applies straight or premultiplied alpha.

## Ogg Vorbis: staged build-out

**Status:** Vorbis I decodes end to end in the browser, from native Ogg
`.ogg`/`.oga` and Matroska/WebM `A_VORBIS`. The implementation is from
scratch: Ogg page/packet framing with real packet fragments (a packet
spanning pages is assembled from its payload parts, never read through
the intervening page headers), identification/comment/setup headers,
stream-defined codebooks (ordered/sparse/flat lengths, 32-bit codewords,
lookup types 0/1/2), floor 1, residue types 0/1/2, channel coupling,
the inverse MDCT, the Vorbis window and overlap-add. PCM is verified
against libvorbisfile through ctypes (exact sample count/trimming) over
a generated corpus; ffmpeg's native decoder is a secondary cross-check.
Floor 0, nonzero time-domain transforms and MP4 Vorbis are named
rejections. Multiplexed Ogg streams are rejected rather than mixed.

Vorbis packets have no bit reservoir or cross-packet entropy state, so a
segment seek decodes exactly the preceding packet for the overlap tail
and is sample-exact with a sequential decode — no approximation badge.
`warmVorbisTiming` builds the mode/blocksize table at container
load so a seek reads only its own packets plus that one-packet anchor.
The UI has Overview (including comments), Audio (the MP3/AAC
envelope/polyline/sample-stem waveform renderer), Spectrum
(timeline-derived floor/residue/final views) and Blocks & Codes (the
AAC frame-detail treatment: a fixed code-table | stage-context row, a
full-width tree, and automatic codebook following with no manual
selector; the floor/residue/mapping/mode cards live in the no-packet
setup state), plus Bit stream (LSB first). The sidebar uses the MP3/AAC
packet-scrubber selector. The Audio tab's `overlap` toggle opens the
shared three-lane inspector for the packet under the cursor: the exact
previous/current windowed contributions (the same helper the PCM mixer
uses), block-size-aware region bands derived from window support, and
previous/current packet outlines. Traces are re-decoded on demand from
the selected packet plus one preceding audio packet — never stored per
step — so segment seeks keep the exact left overlap, and the first
packet's no-PCM priming role is stated explicitly. There is no separate
Setup tab.
Matroska CodecPrivate uses the same Xiph-lacing helper as
Matroska block lacing; the old one-byte Xiph size bug and the Ogg
page-spanning packet bug were fixed as prerequisites. Matroska's
BlockGroup DiscardPadding supplies the exact presentation trim (the
container Duration is never used as a sample count), and a VP8+Vorbis
fixture proves the MKV PCM is sample-for-sample the native Ogg decode.
The corpus also covers six-channel/multi-submap/coupling streams;
unit tests cover ordered/single-entry/depth-32/lookup-2 codebooks,
residue type 0, and malformed-setup rejection.

## APNG: animated PNG

**Status:** APNG decodes end to end in the browser as an extension of the
PNG model. `acTL`/`fcTL`/`fdAT` are parsed and validated in the container
walk; IDAT decodes once (as frame 0 when the first fcTL precedes it, or as
a separate default image otherwise). fdAT frames decode lazily through the
shared zlib/DEFLATE/unfilter/Adam7 path with file-absolute bit anchors,
and the frame cache is bounded like GIF's. The compositor implements
source/over and dispose none/background/previous, verified byte-exact
against ffmpeg over a generated corpus (Pillow is the default-image
oracle; its alpha-over differs from the W3C formula). 16-bit APNG frames
use the same high-byte RGBA8 display model as static PNG: source/none is
exact, while partial-alpha 16-bit OVER is composited at 8-bit display
precision and is not claimed as 16-bit-exact. The Image tab has
the animated-image player, frame strip, canvas/raw-frame views,
progressive scanline reveal, hover readout and pixel-click jumps; the
sidebar lists frames and the default image; Blocks & Codes and Output
follow the open frame. All PNG color types/bit depths and Adam7 are
supported for frames. No APNG-in-video-container path is needed — APNG
is a PNG file format.

## MP3: accepted scope limits

**Status:** the full Layer III pipeline is complete and verified:
ID3v2/v1 parsing, the frame sync scan with reservoir-as-file-segments
bit anchoring, side info, slen-coded scalefactors (MPEG1 + MPEG2 LSF,
scfsi reuse), the packed-tree Huffman walker with linbits escapes,
count1 quads, MS/intensity stereo, reorder, antialias, IMDCT
(long/short/mixed windows) and the polyphase synthesis filterbank —
every decision a step, lazily per segment (chained through the bit
reservoir + per-channel filter state with snapshotted anchors).
Verified against compiled minimp3 AND the ffmpeg/libmp3lame oracle over
an 8-fixture corpus: ±2 LSB everywhere (98–100% of samples
bit-identical), including the LAME gapless model (delay/padding + the
528-sample synthesis warm-up). The UI covers the Overview, Bit stream
(per-field annotations for the frame header, side info, scalefactors
and the reservoir's main_data_begin/scfsi bits; MSB-first read-order
numbering; a no-bits-read badge for scfsi-reused/slen-0 scalefactor
groups), Blocks & Codes (step-driven stages, the scalefactor dB
staircase, the Huffman codebook), Audio (waveform + play, the gapless
region bracketed), Spectrum (per-granule MDCT lines, live fill, the
scalefactor-floor overlay) and Bit Reservoir (the segment-wide reach
map + the borrow/spend ledger) tabs. Deliberate exclusions:

- **Layers I/II** are rejected with a clear error (they are a different
  scalefactor/bitalloc design, not a small delta on Layer III).
- **Free-format** streams ARE supported (the frame length is derived
  from the next matching header during the scan, and the stream's last
  frame — which has no next header — reuses the established length).
  Verified against the minimp3 oracle over LAME `--freeformat`
  fixtures; ffmpeg's demuxer rejects free-format files, so minimp3 is
  the reference for them.
- **CRC-protected frames** are verified: the MPEG CRC-16 over the
  header's last two bytes + the side info is checked and surfaced as
  an `mp3:crc` step (a mismatch is a visible warning — the decode
  continues, as real decoders do). Notably, ffmpeg's own mp3float
  decoder MISREADS CRC-protected frames (it does not skip the 2 CRC
  bytes before the side info and produces garbage) — verified against
  minimp3 and our decode, which agree bit-exactly. The corpus builds
  CRC fixtures by re-packing a `--nores` encode into 128 kbps slots
  with computed CRCs, plus a corrupted variant gating the mismatch
  path.
- **iTunSMPB** gapless comments (Apple's encoder-delay metadata in an
  ID3 COMM frame) are not parsed — gapless trimming uses the LAME tag
  only. ffmpeg applies iTunSMPB, so such files compare with a raw
  alignment in the shakeout harness (the audio itself decodes
  identically).
- **Bit-exact PCM** is out of reach by construction: the pipeline is
  computed in float64 where minimp3/libmp3lame use float32, and the
  two references disagree with each other by the same ±1–2 LSB. The
  synthesis MAC chains round to float32 (`Math.fround`) to match the C
  arithmetic; the rest is documented as reference tolerance.
- **Reservoir-straddling reads** (a scalefactor group or count1 quad
  whose bits span the boundary between borrowed bytes and the frame's
  own) get a file-bit range that includes the gap — the per-field bit
  annotations then mark the span rather than exact contiguous bits
  (inherent to the reservoir-as-segments file model; rare, and the
  span only ever grows).
- **ID3v2.3/2.4 text encodings**: the full set is handled
  (ISO-8859-1, UTF-16 with either BOM, UTF-16BE, UTF-8), plus v2.2
  3-character frames, whole-tag and per-frame unsynchronization,
  extended headers and footers — all gated by the corpus's hand-crafted
  tag zoo. Raw UTF-16 without a BOM assumes little-endian.

## AAC-LC: accepted scope limits

**Status:** AAC-LC decodes end to end in the browser, from ADTS `.aac`,
MP4 `mp4a` (esds DecoderSpecificInfo + the edit list) and Matroska
`A_AAC` (CodecPrivate = AudioSpecificConfig). The implementation is a
from-scratch port of the ISO/IEC 14496-3 pipeline, with FFmpeg n9.1's
tables/source as the generated-table oracle and ffmpeg's PCM as the
decode oracle: ADTS framing (ID3v2 prefix, protected single/multi-block
frames, position words relative to the first raw_data_block), the
AudioSpecificConfig, raw_data_block elements (SCE/CPE/LFE/DSE/PCE/FIL/END),
ICS window/grouping, section data, scalefactors (including the noise
preamble and intensity positions), pulse escape, TNS, M/S + intensity
stereo, PNS, spectral Huffman tuples with escape magnitudes, the folded
IMDCT (1024/960) and the exact window/overlap state machine. PCM is
replayed from `aac:synthesis` steps. A lazy segment seek decodes only the
preceding frame to restore the filterbank overlap tail, so seek cost is
independent of the file position (no prefix walk); there is NO MP3-style
bit reservoir (ADTS buffer fullness is transport metadata, not a
`main_data_begin`). PNS noise is the one cross-frame generator not
reconstructed at a seek: noise bands use a freshly seeded LCG, the segment
carries `seekPnsApproximate`, and the sidebar/Audio tab mark it visibly.
PNS-free streams are byte-exact against a sequential decode at any seek.

Verified against ffmpeg over the generated corpus: mono/stereo/3/4/5-channel
ADTS, 5.1, forced short blocks, M/S, intensity, PNS, TNS, and 7.1 in MP4;
±2 LSB with a high bit-exact fraction (98–100% on the fixtures). The UI has
the scope-aware Overview cards, the AAC sidebar (segment scrubber, segment
sizes, frame list), Blocks & Codes (sections, scalefactors, TNS, current
spectral tuple), the Audio waveform and the Spectrum tab (the actual
dequantized MDCT coefficient buffer with scalefactor-band shading,
channel/frame selectors and short-window 128-stride rows), plus Bit
stream/inspector annotations for every decision. Container scopes reuse
the same model: MP4 trims encoder priming from the `elst` media time and
segment duration; MKV maps the track's blocks to access units at their
original file offsets.

Deliberate exclusions (named rejections, never a silent LC-core decode):

- **HE-AAC (SBR), HE-AAC v2 (Parametric Stereo), AAC Main, SSR, LTP, and
  core-coder-dependent scalable AAC** — the AudioSpecificConfig check
  names the object type; ADTS SBR is caught when FIL extension type
  0xD/0xE appears (the LC core would be a false picture of the output).
- **CCE** and **PCE-defined channel layouts (channelConfiguration 0)**
  — CCE throws by name; PCE is parsed for framing but does not define
  the output layout.
- **ADIF and LATM/LOAS** — detected and named; ADTS is the only raw
  `.aac` transport this build decodes.
- **Bit-exact PCM** — out of reach by construction (float64 here vs the
  references' float32); the gate is ffmpeg's ±2 LSB, like MP3. AAC has
  no MP3-style bit reservoir view because AAC has no backward reservoir.
  Transport hardening covers the explicit-SBR sync scan (one-bit
  steps), FIL extension walking (SBR after dynamic-range info), pulse
  start bands, scalefactor underflow, stale per-frame ICS reuse,
  protected multi-block position tables, ID3/metadata tails and
  resync-with-warning. The Codes tab is the MP3-style stage view (live
  Huffman trees/tables, window-group anatomy, section and scalefactor
  band maps, with the code table beside the spectrum/band map and the
  Huffman tree spanning both columns below); the Spectrum tab has a
  per-band scalefactor gain lane and the Audio tab's playhead is a
  full-height cursor over the waveform.

## WebP: accepted scope limits

**Status:** all three WebP families decode, pixel-exact and fully
wired — **lossless VP8L** (RIFF chunk walk, the four transforms
(predictor, cross-color, subtract-green, color-indexing with bundled
indices), the five-code prefix groups (simple + normal code-length
reading, spatially-variant meta-huffman, single-leaf codes that read
zero bits), the color cache and 2D-plane LZ77 distances, each as
scrubbable steps), **lossy VP8** (the whole keyframe codec — boolean
decoder, boolean-parsed frame header, per-MB modes with
segment/tref filtering, prediction, the DCT token pipeline with the
spec's per-band probability tables, reconstruction and the in-loop
deblock), and **animated WebP** (ANMF frames, per-frame lossy or
lossless, ALPH alpha channels, blend/dispose compositing, the player
block per the Image-tab precedent). The Image tab paints row by row
(lossless) or per macroblock row (lossy), toggles to the
pre-transform/prediction pipeline views, and shows the prediction
math on hover. Verified against cwebp/PIL (libwebp) + anim_dump over
the lossless, lossy and animated corpora: every fixture
pixel-exact RGBA. Deliberate exclusions:

- **Metadata chunks after the image payload** (EXIF/XMP/ICCP) are not
  walked — the decode stops at the image data, which is all the
  visualizer needs. VP8X-wrapped files (extended format) decode
  fine; the VP8X canvas fields are shown as a chunk step only.
- **Near-lossless** (`-near_lossless`) files decode fine (the format
  is the same VP8L) but are not part of the corpus — the visualizer
  only promises bit-exact lossless.

**Where:** `src/lib/webp/` (+ `src/lib/webp/vp8/` for lossy),
`scripts/make-webp-corpus.py` (lossless, cwebp/PIL),
`make-webp-lossy-corpus.py`, `make-webp-anim-corpus.py`,
`make-webp-groups-corpus.py`.

## Opus: staged build-out (CELT)

**Status:** stages 1–6 are in — the Ogg Opus *container* decodes fully
and step-by-step (pages with CRC-32 verification, lacing, OpusHead/
OpusTags fields, packet index), the *packet layer* (TOC byte with
bit-field coloring, frame packing codes 0–3 incl. Opus padding, the
two-byte length form, DTX zero-frames, the 120 ms limit) decodes lazily
per packet with a bounded LRU, the *EC range coder* decodes with
per-symbol steps, and the full **CELT frame decode** now runs end to
end: coarse/fine energies, the bit allocation, tf changes, PVQ band
shapes (the cwrs table variant the default libopus build uses),
stereo theta/intensity, anti-collapse, and synthesis (denormalise →
IMDCT with overlap-add → decoded postfilter → de-emphasis) producing
int16 PCM. All decoding is in-browser with a step timeline like every
other format. The VBR layout follows libopus exactly: all M-1 frame
lengths contiguous, then all frames.

Verified against ffmpeg/libopus (same 1.6.1 the corpus was encoded
with) over an 8-file corpus — mono/stereo, tones/noise/clicks/
silence, all bandwidths incl. mid-stream switches, 2.5 s–30 s: every
file within **±1 LSB with ≥99.8 % of samples bit-exact** (the float
re-implementation vs libopus's fast approximations and float32
intermediates). Per-band energies, PVQ reads, collapse masks and
synthesis spectra were additionally diffed against an instrumented
libopus build frame by frame during development.

Stage 7 and the UX pass are in: opening a packet REPLACES the
container steps in the timeline (the breadcrumb returns); packets live
in the Overview tab's grid. The Audio tab decodes incrementally in
segments (like FLAC — the CELT state threads through snapshots per
segment) with zoom/pan, a play button, an overview strip and the
per-band energy heat map accumulating as segments decode. A dedicated
CELT tab visualizes the decode itself: the spectrum building band by
band (per-band norm steps), every PVQ codeword's pulse vector, and the
synthesis stages (denormalise → IMDCT → de-emphasis) appearing as the
timeline walks them. Packets decode with the TRUE threaded state —
replayed from their segment's snapshot, not a fresh-state
approximation. The sidebar now carries the MP3/AAC/Vorbis-style packet
scrubber: payload-sized bars, zoom/pan/double-click fit, TOC-derived
hover timing, the open segment highlighted, click-to-open at the
packet's first step, and packets-per-segment buttons. A single-click
open is briefly deferred so the synchronous segment decode cannot
swallow a double-click fit.

**SILK and hybrid are in too** (the earlier CELT-only status is
history): the full SILK decode (gains, LSF, LTP, excitation,
synthesis), hybrid's shared range coder, and both mode-transition
redundancy directions (CELT→SILK and SILK→CELT) — a forced-mode
libopus fixture pins the transition PCM to ±1 LSB. OpusHead output
gain is applied (it was displayed but ignored), and mapping families
1/2 are rejected with a named multistream error instead of decoding
as independent channels. Opus-in-MP4 opens through its `dOps` box.

**Where:** `src/lib/ogg/`, `src/lib/opus/`,
`scripts/make-opus-corpus.py` (ffmpeg/libopus fixtures),
`scripts/make-opus-transition-corpus.py` (forced mode transitions).

## AVC (H.264 in MP4): staged build-out

**Status:** everything through inter-prediction is in — the MP4
container (box tree, classic + fragmented sample tables, avcC),
NAL/Exp-Golomb/SPS/PPS (ffprobe-verified), CAVLC I-slice macroblock
walks (JM-verified bit-exact; one hot `avc:cavlc` step per VLC read +
the Blocks & Codes view), reconstruction + deblocking (every
fixture's I-frame byte-exact with ffmpeg's FULL decode, pre-filter
AND final), **CABAC** (the spec's codIRange/codIOffset engine +
tables generated from JM/ffmpeg by
`scripts/gen-avc-cabac-tables.py`, verified bin-for-bin against JM's
instrumented traces; one hot `avc:cabac` step per residual READ,
each carrying its bins — ctxIdx, states, range/offset, renorms; the
codes tab is the CABAC view with the EC indicator INLINE per the
user's decision, the Contexts tab is the ~460-context drifting grid,
`buildCabacStates`, self-checked by unit test), and
**inter-prediction** (the epic below: P slices complete, B slices
through the spatial direct form, both byte-exact whole-video). The
Image tab paints per macroblock row; the deblocked (final) picture is
the default view. The real-world I-frame shakeout (the user's
bad-examples files used to decode as glitch art) is done — the fixes
are in the epic's war story below: the AC16 cbf=0 zero recorded at
the raw block id, the 8×8 residual record at the 8×8 index, the
8×8 level-scale table regenerated from JM's dequant_coef8 (inner
entries 43/58, not 42/56), the 8×8 intra prediction's up-right
sample replication, the filtered diagonal corner, mode 8's
PredArray[13] boundary, modes 5/6's shifting deep-diagonal triples,
and the 8×8 intra-mode neighbor indexing (the raster groups
{0,1,4,5}, {2,3,6,7}, {8,9,12,13}, {10,11,14,15}).

Remaining, in order:

- ~~**Temporal direct B frames**~~ — landed (act IV below), including
  `direct_8x8_inference_flag = 0` (per-4×4 motion; the corpus
  generator flips that SPS bit and ffmpeg decodes the patched
  fixture as the oracle).
- ~~The S3–S5 UI stages of the inter epic~~ (Motion tab ✓, vectors
  overlay ✓, **S5 playback ✓** — landed, see the epic's tail; the
  interpolation view now unfolds both luma and chroma).
- **MMCO 2/3/5/6** (long-term reference marking) and **MBAFF/field
  pictures** remain named rejections; ordinary progressive streams
  need neither.
- ~~**AAC audio**~~ — landed: AAC-LC in ADTS/MP4/MKV with native
  Audio/Spectrum/Blocks scopes (the player remains video-only and says so
  honestly).

**Where:** `src/lib/avc/`, `src/lib/mp4/`, `scripts/make-mp4-corpus.py`.

## Bit-field annotations: which steps qualify

**Status:** the Bit Stream tab colors a step's bits by field (group →
color, role → fill) for DEFLATE, zstd, PNG (via the shared DEFLATE
decoder), JPEG, LZ4, FLAC and Brotli. The Bit Stream view shows ONE
step at a time, so for the hot per-symbol steps (millions on
real-world JPEGs/PNGs — materialized field objects + label strings
OOMed them) the field layout is **derived on demand**
(`src/lib/bit-fields.ts`) from data the step already carries, plus at
most a couple of stored boundaries (jpeg `codeBitEnd`, zstd
`updateLL/MLBitEnd`). Cold structural steps (block headers, table
descriptions — per block) keep materialized `bitFields`. Measured on a
1.5 MB PNG (2.56M steps): 1303 → 836 MB heap; on a 360 kB JPEG's scan
(603k steps): 581 → 259 MB. The remaining cost is the step log itself
(virtualization is the roadmap fix).

- **zstd:fse-count (count kind)** — the variable-width probability read
  looks like a decision tree + value bits, but the decision is a
  *non-destructive peek* (`peekBits`); the actual read is one contiguous
  value. No sub-meanings to separate.
- **zstd:huffman-weight** — each weight is a single FSE state-update
  read; no extra direct bit follows.

Aggregate steps (whole-block summaries over individually-stepped reads
— `deflate:cl-lengths`, `zstd:fse-table`, `zstd:literals-section`,
`br:command`) are deliberately not annotated: their bits belong to
their per-read steps. bzip2 and GIF have no code-vs-extra-bit split
anywhere (pure Huffman / LZW codes); LZMA/xz cannot participate (range
coder — bits not addressable).

**Where:** `src/lib/*/decode-*.ts`, `src/utils/bit-palette.ts`.

## ZIP: inner compression methods — scope notes

**Status:** entries compressed with bzip2 (method 12), zstd (93, plus the
deprecated 20), LZMA (14) and xz (95) decode byte-exact — Python 3.14's
zipfile is the oracle for the first three, and the xz-95 archives are
hand-built around real liblzma streams (no mainstream writer emits method
95). Deliberate exclusions:

- **PPMd (98)** and **Deflate64 (9)** are rejected with a clear error —
  PPMd would be a whole new decoder, Deflate64 would touch the DEFLATE
  core shared with gzip/PNG/zlib.
- **Multi-frame zstd entries** decode fine but have no oracle fixture —
  Python's zipfile (like every zip tool) writes and reads exactly one
  frame per entry, so the corpus can't verify the multi-frame path.
- **Encrypted entries** (method 99 / flag bit 0) are rejected — a
  visualizer for password-protected data is a different project.

**Where:** `src/lib/zip/decode-zip.ts`, `src/lib/zip/zip-lzma.ts`,
`scripts/make-zip-methods-corpus.py`.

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

## xz: IA-64 BCJ is not implemented

**Status:** the delta filter and every BCJ architecture except IA-64
(0x06) are decoded byte-exactly (see `src/lib/byte-filters/`), applied
in reverse chain order after the LZMA2 decode with the Check computed
over the post-filter output. IA-64's variable-length bundle format is
the one architecture left out; files using it are rejected with a
clear error naming the filter ID.

**Where:** `src/lib/xz/decode-xz.ts` (the FILTER_NAMES table).

## Resolved (kept for history)

- **Opus files above 10 MiB were refused** — the size policy was an
  opt-out allowlist and Opus (plus ZIP) had been forgotten, so a 12.8 MiB
  `.opus` hit the eager refusal. The policy is now opt-IN: formats
  declare `eagerLimit` only when they decode the whole stream up front
  (gzip, zstd, LZMA, xz, bzip2, Brotli, LZ4, static PNG/WebP); every
  other format, including Opus and ZIP, is unbounded by default with the
  64 MiB lazy note. A registry test pins the opt-in set.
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
- **7z conversion-filter chains are supported** — one decompressor
  (LZMA, LZMA2 or Copy) followed by Delta/BCJ filters, as in the
  `7z-bcj` sample. Arbitrary multi-coder folders (BCJ2, PPMd,
  Deflate/BZip2-in-7z, AES) are rejected with the method ID named.
  Folder output is whole-folder: the Output tab shows the folder's
  bytes, not per-file scopes.
- **7z decoded-header steps anchor to the pack stream** — fields parsed
  out of the encoded end header have no literal bytes in the file, so
  their bit ranges point at the compressed bytes that produced them.
- **JPEG's remaining exclusions:** arithmetic coding, lossless JPEG
  (SOF3), 12-bit precision, RGB/YCCK colorspaces and restart-marker
  desync recovery are rejected or out of scope (baseline and
  progressive — see the SOF2 section above — decode byte-exact with
  libjpeg-turbo's islow IDCT + fancy upsampling + fixed-point color
  conversion, verified against PIL on 21 fixtures). Truncated files
  zero-fill (the half-image) — flagged in the UI, not an error.
- **JPEG channel views show pre-upsampling planes** — the honest
  resolution of each component; the fancy-upsampling smoothing is only
  visible in the RGB view.

## AVC inter prediction — the full-video epic (IN PROGRESS)

**Status:** S1 (P-slices) DONE and committed — every frame of the
78-frame dev-time P test video (a bad-examples file, Main profile)
decodes BYTE-EXACT against the ffmpeg oracle (both GOPs, the
frame_num wraps, ref-list reordering with duplicate slots, weighted
prediction, multi-ref MC, P_8x8 sub-partitions, the sliding
window), and the committed High-profile I+P fixture
(`high-cabac-p.mp4` in the mp4 corpus, `-bf 0`) is byte-exact frame
for frame — it exercises the 8×8-transform inter residual, which the
Main-profile dev sample never does.

**S3.5 (CAVLC inter) landed:** every CAVLC P and B slice now walks
(`src/lib/avc/cavlc-inter.ts`) — the structural mirror of the CABAC
walk over the same motion library, with CAVLC's own slice-data
framing: `mb_skip_run` RUNS instead of per-MB skip flags, `ref_idx`
as te(v) (one inverted bit with exactly two refs), P_8x8ref0 (no
ref reads), the Table 9-4 INTER CBP column (generated from the spec
markdown), and the I-slice body EXTRACTED from parseMbLayer into
`parseIntraMb`/`readMbResiduals` (shared by the I loop and the intra
MBs inside P/B slices). Byte-exact against ffmpeg on the corpus
fixtures (baseline-cavlc P; main-cavlc B spatial; main-cavlc-bt B
TEMPORAL direct; high-cavlc 8×8 transforms) and against JM 19 on
the 725-frame phone video — where ffmpeg itself diverges from JM
(see AGENTS.md's oracle-divergence lesson). The named rejection is
gone; the lazy reference-closure open, the Motion tab, the codes
tab and the reconstruction all work on CAVLC inter unchanged (they
are entropy-blind).

**S2 (B-slices) stage 1 landed:** the B slice header parses
COMPLETELY and bit-exactly (verified against JM's trace; all 241
headers of the B test video parse clean — the 242-frame dev-time
B-frame sample from bad-examples: a B-pyramid with reference-B
slices carrying MMCO, implicit weighted bipred, 8×8 transforms) —
direct_spatial_mv_pred_flag,
both lists' num_ref_idx + reordering, the B-explicit weight table
(both lists; the test video is implicit idc 2 so it reads nothing), and
cabac_init_idc. The sequence state builds LIST 1 (ffmpeg's
add_sorted: futures-nearest-first then pasts — a B frame's list-0
initial order is ALSO POC-sorted, not picNum-desc) with the full
reordering machinery, AvcRefs carries list1, and every reference
frame's finished MotionField is cached on the AvcSeqFrame (the
COLOCATED data the direct modes will read). (At this stage the B
macroblock walk was still rejected by name; the high-cabac corpus
test pinned the rejection — its samples 2/3 are B frames.)

**S2 (B-slices) stage 2 landed — the B WALK is BIN-EXACT:** every
frame of the B test video (242: I, P, B with B_Skip/B_Direct, all 22
B mb_types, all 13 B sub_mb_types, both lists' ref_idx/mvd, spatial
direct with the colocated field) matches JM's arithmetic decoder
bin-for-bin — 10,748,334 bins, ZERO divergences (the B-bin dump from
the instrumented JM with DBGMV E-anchors). (The reconstruction still
rejected list-1/bipred partitions by name at this stage — that was
stage 3, below.)

The S2 walk war story (all found by the bin-diff drill):
1. **The B mb_type table's 14–17 were mis-ordered** (my memory of the
   spec vs ffmpeg's ff_h264_b_mb_type_info — 14/15 = B_L1_Bi, 16/17 =
   B_Bi_L0; a swapped pair desynced every [Bi,L0] MB).
2. **The pre-parse must NOT run the walk** (the stopAfterHeader
   return has to come BEFORE the walkCabacMbLayer call — the walk
   double-read the arithmetic stream).
3. **The direct-predicted markers are PER QUADRANT** (ffmpeg's
   direct_table — a B_8x8 with mixed direct/non-direct subs marks
   only its direct quadrants; a whole-MB MB_DIRECT2 flag over-excludes
   and desyncs), and the current MB's OWN markers are rewritten per
   sub type after the direct fills (a stale marker from the previous
   MB excluded a just-read ref).
4. **Partitions not using a list must ZERO that list's cache area**
   (ffmpeg's else-branch fills — a stale slot poisons the next
   partition's amvd context).
5. **The 8×8-transform gate for B_8x8** reads the flag when every
   sub is 8×8-shaped — for B that's sub types 0..3 (incl.
   B_Direct_8x8), not just type 0 as in P.

**S2 (B-slices) stage 3 landed — THE B TEST VIDEO IS BYTE-EXACT,
ALL 242 FRAMES** (post-deblock, cropped, display-mapped vs the ffmpeg
oracle): bipred MC (implicit weights from the POC distances — JM's
fill_wp_params formula with C truncation semantics; explicit table
weights; the plain average otherwise), single-list L1 prediction,
and the B deblock (ffmpeg's check_mv: the same-list compare, then
the CROSSED pair rescinding; per-4×4 list-1 arrays). The high-cabac
corpus test now pins a real B frame BYTE-EXACT against its oracle.

The stage-3 war story (each found by oracle-hunting with the
instrumented JM — the bS-strength dump, the pre-deblock picture
dump, the MVP-input dump):
1. **The B two-partition types (mb_type 4..21) MUST use the
   directional MVPs** — predictMv16x8/predictMv8x16, exactly like
   the P path (16×8: top takes B on a ref match, bottom takes A;
   8×16: left takes A, right takes the diagonal C). The B path had
   wired the plain median into every shape (the test video's frame
   44, MB 122: mvp (0,0) where A matched at (−3,0) — every
   differing-halves B MB was wrong from there on).
2. **A B_8x8's direct derivation runs for ALL FOUR quadrants** (the
   cache fills feed the other subs' ref contexts) but only the
   DIRECT quadrants may write the picture field — the non-direct
   subs' partition records own their slots. A phantom field write
   left a stale derived mv in the unused-list slots, which the next
   MB's neighbor read used as an MVP candidate (frame 44, MB 684
   read MB 683's list-1-off slot as (1,1) instead of (0,0)).
3. **A bipred sub-partition is ONE record** (primary + l1 twin), not
   two — two separate records covering the same area painted twice
   and the second REPLACED the first instead of the two predictions
   combining (the weighted average).
4. **MMCO (adaptive marking, §8.2.5.4) must be applied to the
   sequence state** — the commands run against the PRE-current
   short-term buffer, the difference subtracted from the CURRENT
   picture's PicNum. The test video's later GOPs mark two pictures
   unused per frame; the unapplied commands left stale pictures in
   every list built after them. MMCO 2/3/5/6 reject by name.
5. **The deblock's ref identity is ONE id space across BOTH lists**
   (list 0's POC 84 and list 1's POC 92 are DIFFERENT references;
   mapping list-1 entries through the list-0 identity array collided
   them and dropped bS to 0 on crossed-list edges).
6. **The bS<4 luma filter follows ffmpeg's exact order** (the
   h264dsp_template): the p1/q1 corrections are computed and applied
   FIRST with the ORIGINAL p0/q0, each applied side INCREMENTS tc,
   and ffmpeg's pix points AT q0 (the p1 slot is base−stride, not
   base−2·stride). A tc of −1 (the 8-bit skip sentinel) aborts the
   line. Chroma stops after the delta (tc0+1).

**S2 remaining, in order:**
1. **Temporal direct: DONE (act IV below).**

**S2 (B-slices) stage 4 landed — TEMPORAL DIRECT, the 2060-frame
dev sample BYTE-EXACT (all 2060 frames)**: §8.4.1.2.3 — the colocated
block's motion, its reference REMAPPED into the current picture's
list 0 (JM's mapped_idx via picture identity; POCs identify pictures
uniquely here), and the mvs scaled by the POC distance (mvL0 =
(scale·colMv + 128) >> 8, mvL1 = mvL0 − colMv; the scale is JM's
mvscale — iTRb/iTRp with C-truncated prescale). A colocated block
with no reference (intra): zero-motion bipred on both slots 0. The
colocated picture's list-0/list-1 POCs at ITS decode time cache on
the sequence frame (the walk threads them); iTRp = 0 copies the
motion unscaled. The B walk is BIN-EXACT over the whole 2060-frame
video (73,329,619 decision bins vs the instrumented JM dump, zero
divergences). `direct_8x8_inference_flag = 0` (per-4×4 motion) is
now decoded too: B_Skip/B_Direct_16x16 follow the colocated MB's
shape (16×16/intra → one whole-MB vector; 16×8/8×16 → per-8×8 RSD
representatives; 8×8-or-smaller → per-4×4), while B_Direct_8x8's
direct subblocks use per-4×4 motion and the 8×8 reference. A patched-
SPS corpus fixture decodes byte-exact against ffmpeg.

The act-IV war story (each found by the bin/motion/picture diff
drill — the walk stayed bin-exact throughout, every bug was pure
computation):
1. **The mv_cache's not-yet-decoded slots keep the PREVIOUS
   macroblock's stale motion** (ffmpeg's fill_decode_caches touches
   only the neighbor rows) — our placeholder ZEROED them, and a
   later sub-partition's C candidate read (0,0) where both oracles
   keep the stale value. The ref_idx stage also writes only the
   THREE non-corner slots of each 8×8 (scan8[4i]+1/+8/+9) — the
   quadrant's corner ref lands at the sub's own mvd turn, and a
   later sub's C candidate lands exactly on that corner (its
   already-read ref there flipped the match count and the median
   rule).
2. **The colocated checks read the RSD representative 4×4 — rasters
   {0, 3, 12, 15} per quadrant, NOT the quadrant origins {0,2,8,10}**
   (JM's RSD(x) = (x&2) ? x|1 : x&~1 — the right column of the top
   row, the bottom row of the left column). An 8×4/4×8-split
   colocated block carries different motion in its halves; reading
   the origin quadrant missed the split (frame 36, MB 275; frame
   1534's residuals).
3. **The per-MB QP accumulation WRAPS MODULO 52, not clamps** — a
   +21 mb_qp_delta at QP 50 lands at 19 (JM's T-dump showed qp=19
   where our clamp sat at 51; ffmpeg: qscale > 51 → −52, < 0 → +52).
   The clamp broke the intra16x16 DC scale for every MB after the
   wrap point.

### The plan (user-approved decisions)

1. **Order:** S1 P-slice decode → S2 B-slice decode → S3 Motion tab →
   S4 Image-tab vectors overlay + reference role chips → S5 playback
   (a bonus, manual "decode frames" request, the audio-segment
   precedent; never eager; capped range + honest note for the
   2060-frame dev sample). — ALL LANDED.
2. **The Motion tab** (a NEW dedicated tab, per the user's sketch):
   partition/vector map (ZoomableCanvas, cursor mirrors timeline) →
   per-MB anatomy (partitions, ref idx, MVP median math with the
   A/B/C candidates, mvd, mv in ¼px and px) → the reference landing
   dual-canvas (the selected MB's partitions on the reference picture
   at exact sub-pel positions, linked hover) → the interpolation view
   (the six Wiener taps with real samples for the exact phase; the
   bilinear for quarter-pel/chroma) → the DPB strip (thumbnails in
   list order, POC labels, sliding-window state; clicking pins the
   ref in the Image tab).
3. **Vector colors:** L0 **amber** (copied from the past — matches
   DEFLATE's amber = match-written), L1 **sky**; arrows at exact
   sub-pel positions, skip dimmed, bipred draws both.
4. **Dual-mode decoding:** reference frames decode SILENTLY (steps
   dropped, only pictures cached — one AvcSequenceState per file,
   WeakMap on the container model); opening a frame re-runs ITS
   decode verbosely against the same references (parity = the
   consistency check).
5. Playback in DISPLAY order (POC); the player block follows the
   WebP/GIF precedent (Image tab top); clicking a frame opens that
   frame's step scope.

### What's implemented (S1, committed)

- `src/lib/avc/motion.ts` (NEW): the picture-wide MotionField (per
  4×4-block mvX/mvY, per-quadrant refIdx, per-block |mvd|, mbType
  flags, cbp, sliceId), the scan8 neighbor-cache model (ffmpeg's
  layout: MB at rows 1–4 cols 4–7, SCAN8 = the 8×8-GROUPED index,
  left col 3, top row 0, topright slot 8, diagonal D slot 3; the
  wrapped (r,8) slots below row 0 stay phantom {ref 0, mv 0}),
  fillMotionCaches (ALWAYS writes every slot — stale slots were a
  real bug), predictMv/predictMv16x8/predictMv8x16/predictMvSkip
  with AvcMvpDerivation records, mcLumaBlock (JM's exact rules: 6-tap
  halves, j = two-stage UNCLIPPED (+512)>>10, quarter samples
  averaged from the two nearest half-grid neighbors), mcChromaBlock
  (eighth-pel bilinear, the luma quarter-pel value used as chroma
  eighth-pels), weightedSample.
- `slice.ts`: the P-slice header (num_ref_idx override, ref list
  reordering, pred_weight_table with per-ref luma-then-chroma pairs,
  MMCO, cabac_init_idc) — VERIFIED bit-exact against JM's trace
  (numRefIdxL0=1, no reorder, no weights for the dev sample's
  frame 1).
- `cabac-slice.ts`: the P branch of walkCabacMbLayer (mb_skip_flag,
  P mb_type binarization, intra-in-P at ctx base 17, partitions:
  ref_idx unary at 54+, mvd UEGk at 40/47 with the amvd context,
  sub_mb_types, the inter CBP, the 8×8-transform flag for inter,
  P_Skip with predictMvSkip) + the inter payload on AvcMb/AvcMbStep
  (partitions with MVP derivations riding the mvd code records).
- `reconstruct.ts`: the inter MC reconstruction branch (weighted MC +
  the I_NxN residual path) and the INTER DEBLOCKING (Table 8-15 per
  EDGE SEGMENT: bS 4 at intra-intra MB edges, 3 at any intra edge,
  2 when either 4×4 has coefficients, 1 on ref/mv difference ≥ 4
  quarter-pels, else 0; chroma filtered only at bS ≥ 2; the chromaH
  segment = 2 samples not 4 — that was a real bug).
- `mp4-model.ts`: the AvcSequenceState (silent decodeFrameSilently,
  POC type 0/2, picNum, the sliding window, buildRefList with
  reordering, openAvcSample accepts ANY sample).
- Generated `CONTEXT_INIT_PB` (spec Table 9-13, P/SP/B share one
  table per cabac_init_idc) via the extended gen-avc-cabac-tables.py
  (ffmpeg n9.1 source at /tmp/opencode/ffmpeg-src/libavcodec —
  fetched from GitHub raw).

### The desync war story (bugs found + fixed, in order)

The method: decode the dev sample's frame 1 (sample 1, P, CABAC, qp
25, 1 ref), diff against JM 19's trace (trace_dec.txt) and a B-bin
dump (instrumented biari_decode_symbol, getenv DBGBINS). All fixed:

1. **mb_skip_flag polarity:** bin 1 = SKIPPED (JM's value1 = bin≠1
   and value1=0 reads no mb_type; ffmpeg branches !bin → skip). The
   first version had it inverted from misreading the trace.
2. **mb_skip ctx inc:** only an AVAILABLE, NOT-skipped neighbor
   contributes 1 (unavailable neighbors contribute nothing).
3. **sub_mb_type first bin:** bin(21) === 1 → P_L0_8x8 (ffmpeg:
   `if (get_cabac(state[21])) return 0`).
4. **mvd first-bin ctx:** amvd<3 → ctx 40 (the BASE), 3–32 → 41,
   >32 → 42 (ffmpeg's (amvd−3)>>31 form = MINUS one per small band;
   JM's slots 5k+{0,2,3} map to the same flat ctxs 40/41/42).
5. **mvd magnitude 0 has NO sign bypass bin** (ffmpeg's early
   return; JM reads the sign only in the magnitude≠0 branch).
6. **intra_chroma_pred_mode must NOT be read for inter MBs** (the
   chroma block wasn't gated — ctx 64 bins were being consumed).
7. **The neighbor caches must ALWAYS write every slot** (an
   unavailable neighbor's slots left STALE values from the previous
   MB — ffmpeg zeroes them; a real desync driver).
8. **The cbf edge default depends on the current MB:** intra MBs
   read unavailable neighbors as coded (0x7CF), inter MBs as empty.
9. **chromaH deblock segments are 2 chroma samples** (not 4).

The S1 finishing war story (the frame-2 walk, then whole-video
byte-exactness; the method stayed the same — bin-level JM diffs,
truth-mbs extractions, ffmpeg-source reading):

10. **ffmpeg's read order per partition shape: ALL ref_idx first,
    THEN all mvd pairs** (a 16×8 reads ref,ref,mvd,mvd — ours
    interleaved them, desyncing frame 2's first 16×8 with two
    different refs).
11. **P_8x8 reads all four SUB-MB refs first, then the
    sub-partition mvds** (sub-mb by sub-mb, partition by partition),
    and **P_L0_4x4 sub-mbs have FOUR partitions** (`sub === 0 ? 1 :
    2` under-read them; the dev sample's frame 2 died at MB 251).
12. **The field's per-quadrant refIdx needs a CONTAINMENT test**
    (the partition covering the quadrant's top-left 4×4 — a plain
    corner-equality + parts[0] fallback stored the WRONG
    partition's ref for unaligned quadrants, e.g. an 8×16's
    bottom-right; the stale quadrant then desynced the NEXT MB's
    ref_idx context through the left-neighbor cache).
13. **The ref-list reordering is INSERT-BY-SHIFT, not
    splice-and-pool** (ffmpeg: find the named picture's slot at ≥
    the command index, shift up, drop the last; the same picture
    can occupy TWO slots — x264's weighted-duplicate trick, the dev
    sample's frame 2 = [f1, f1·weighted, f0]). The arithmetic runs on RAW
    frame numbers mod MaxFrameNum; empty tail slots pad with the
    NEWEST picture (ffmpeg's default_ref).
14. **The deblock's "different reference pictures" compares
    PICTURES, not ref_idx** (JM compares ref_pic pointers, ffmpeg
    its ref2frm buffer identities) — with the duplicate-slot list,
    ref_idx 0 vs 1 can be the SAME picture and the bS must not see
    a difference. The identity map is built per slice and threaded
    into deblockIFrame.
15. **The chroma MC is PER PARTITION** (each partition reads its
    OWN reference — the whole MB's chroma came from
    partitions[0]'s ref before).
16. **transform_size_8x8_flag for inter MBs reads AFTER the CBP and
    BEFORE mb_qp_delta** (§7.3.5.3; ours had it before the CBP,
    where its CodedBlockPatternLuma > 0 guard saw a STALE value and
    never read the flag — every High-profile inter MB with luma
    coefficients desynced instantly. The dev sample is Main
    profile: no 8×8 transforms, the flag never fired).
17. **The inter 8×8 residual scatters the walk's SPLIT sub-records**
    (each 64-coeff 8×8 block is stored as four interleaved
    16-coeff sub-records keyed by raster — the same shape the intra
    path reads; a first version read a 16-entry array as 64).
18. **The inter-t8x8 nnz for the deblock is the OR of the
    quadrant's four sub-records, replicated over
    BLOCK_ORDER.slice(g·4, g·4+4)** — a sub-record alone can read 0
    while the 8×8 carries its coefficients in another sub-block's
    positions (that zeroed the bS and left edges unfiltered), and
    the literal `[0,1,4,5]` index pattern strays into the
    neighboring quadrant.

Also learned the hard way: **a completed CABAC walk proves nothing**
(openAvcSample runs the walk INSIDE parseSlice, BEFORE buildRefList
and the reconstruction — a ref-list throw lands AFTER all the MB
debug prints); **JM's trace prints each frame's slice header one
frame EARLY** (the decoder reads the next picture's header to flush
the current one — map header sections accordingly, e.g. truth rows
for POC N sit after the banner of POC N, with hdr(fn N+1) in
between); **p-decode checked luma and cb but never cr** (a probe
bug that manufactured a whole phantom Cr disaster); and the
**-skip_loop_filter oracle stays invalid for P frames** (it also
un-deblocks the references).

With these, MBs 0–9 of frame 1 decoded EXACTLY per the JM trace
(MB 3 = P_8x8 4 partitions mvd (4,0),(0,0),(0,0),(−1,0) cbp 16
qp −4; MB 6 = 16x16 mvd 12,0 …) — the milestone that ended the
initial desync hunt. (This paragraph and the tools below are
HISTORY: the walk has long since been whole-video bin-exact and the
reconstruction byte-exact; they document how the bugs were found.)

### The dev-time tools (all under /tmp/opencode/bad-mp4/; throwaway —
regenerate as needed; never referenced by committed code)

- `p-decode.mts` — decode the dev sample's frame 1, diff luma+cb+cr
  vs the ffmpeg rawvideo dump (the pre-deblock oracle too).
- `b-verify.mts` — the WHOLE-video byte-exactness check (the B
  sample, all 242 frames, display-mapped by POC rank); `k-verify.mts`
  the same for the 2060-frame temporal sample (P/IDR chain only —
  the B frames reject by name).
- `p-trace.mts` + `DBGP=1` — per-MB debug prints (type, partitions,
  mvd, cbp) from the walk; `DBGB=1` — per-bin prints (ctxIdx, state,
  bin) from our engine.
- `our-bins.mts <sample>` — the bin dump (frame 0's IDR bins then
  frame 1's; frame 1 starts at line 71666 of the dump).
- `truth-mbs.txt` — the JM trace's per-MB syntax values for frame 1
  (extracted from trace_dec.txt; MB labels are 1-indexed).
- JM 19 at /tmp/opencode/jm19fresh — BUILT with the DBGBINS
  instrumentation (B-lines: state+bin; E-anchors in read_skip_flag
  and read_MVD_CABAC_mbaff; the LPS path prints ONCE — a duplicated
  print was a red herring). trace_dec.txt = the full syntax trace;
  jm-out.yuv = the decoded frames (verified == ffmpeg).
- The ffmpeg n9.1 sources for reference at
  /tmp/opencode/ffmpeg-src/libavcodec (h264_cabac.c, h264_mvpred.h,
  h264_slice.c, h264_parse.c, h264dec.h, h264_picture.c).

### Next steps (in order)

1. **S3 stage 1 landed — the Motion tab**: the vector map at frame
   resolution (L0 amber / L1 sky, pixel-true arrows, skip dimmed,
   bipred draws both), the click-to-pin per-MB anatomy (partitions
   with refs + POCs, mv in ¼px, mvd, the MVP rule and A/B/C
   candidates), the DPB strip (both lists with POCs, the current
   picture marked), and the reference-landing view (the pinned MB's
   partitions on the reference picture at their exact sub-pel
   positions, dashed = unselected). The sidebar's inter samples are
   CLICKABLE now (they were disabled spans). **Remaining S3
   depth:** ~~the interpolation view~~, ~~DPB thumbnails~~, and ~~the
   landing canvas's linked hover~~ — all three landed (below);
   what remains is the CHROMA interpolation (the eighth-pel 2×2
   bilinear — the interpolation view names the scope honestly).
   **The perf pass (a user report on the 720p dev video):** the
   vector map pre-renders to an offscreen canvas ONCE per frame
   (the AvcModesPanel mapCanvas pattern) — per-cursor work is a
   row-prefix blit + two outlines, never a re-draw of ~2700
   partitions (the per-cursor re-draw through Vue's reactive
   proxies froze the scrub — the §7 rule, honored the
   straightforward way). The reference-landing canvas mounts with
   `v-if`, never `v-show` (a hidden container measures zero; the
   fit lands on a broken viewport — see AGENTS.md).
   **The visual pass (the follow-up report):** the fills map holds
   ONLY opaque integer-aligned partition fills — no borders, no
   arrows baked into pixels (the first version baked its 0.25-px
   strokeRects and 0.5-px arrows in, and every baked hairline
   antialiased into dark seams when the map rescaled). The arrows
   and outlines are VECTOR overlays per paint, BATCHED into one
   path per color (the pixel-grid precedent — the canvas
   tessellates a batched path in C), with constant SCREEN line
   width (image units / zoom) and screen-sized arrowheads; the
   arrow geometry is flattened once per frame into typed arrays
   (§7 — the paint loop never touches the reactive model). The
   landing picture goes through an offscreen canvas + drawImage,
   never putImageData — putImageData IGNORES the canvas transform
   (device pixels at (0,0)), which was the real "image stuck
   top-left" bug; ZoomableCanvas's own pixel grid is now
   viewport-clipped (it drew every line in the image per paint).
   **The landing/CLS pass (the follow-up report):** the landing
   canvas NEVER unmounts — it follows a STICKY landing (the last
   reference the cursor selected, falling back to the frame's
   first inter MB) and DEACTIVATES when the anatomy is an intra MB
   or the cursor sits on a row/header step: dimmed picture, a note
   naming why (§4.2's "blocks deactivate" rule; the first version
   null'd the landing on intra MBs and v-if-unmounted the canvas —
   extreme CLS, and every remount reset the zoom/pan). Along the
   way: ZoomableCanvas now REFITS on container geometry changes
   (the anatomy table growing below the canvas used to leave the
   viewport fitted to a dead size — cropped map, wrong-MB clicks);
   the CAVLC inter rejection's rose box actually RENDERS now (the
   error was mutated onto the shallow model and the sidebar's
   computed returned the same object identity — Vue skipped the
   update, so failed inter clicks showed literally nothing; the
   error is a store ref, `avcOpenError`); and a successful open
   clears the error.
   **The far-click rework (the freeze report):** opens are LAZY —
   see AGENTS.md's "random-access, and LAZY" decision. The metadata
   simulation + reference closure replaced the decode-every-
   predecessor chain (350 ms a frame, minutes for a far click);
   large closures decode chunked-async with a progress banner (the
   workbench's `avc-decode-progress`), any newer click supersedes.
   The picture cache caps at 96 (eviction re-decodes on demand).
   A new `high-cabac-long` corpus fixture (60 frames) pins the
   chunked path.
   **The S3 depth pass (the interpolation view, the DPB
   thumbnails, the linked hover):** the interpolation view derives
   the SELECTED partition's top-left prediction sample — the
   six-tap Wiener with the real reference samples at the exact
   quarter-pel phase: a 7×7 sample grid (amber = the taps the
   filter reads, the dot = the fractional landing between cells)
   and the worked arithmetic (the taps' weights · samples =
   products, the sums, the +16 >> 5 / +512 >> 10 rounding, the
   quarter-pel lerp's (a + b + 1) >> 1). The trace comes from
   `lumaInterpolationTrace` in the motion library — it mirrors
   `mcLumaBlock`'s dispatch and is pinned against it by a unit
   test over all 16 phases, so the view cannot lie about the
   decode's math. The DPB strip paints the real reference pictures
   (luma thumbnails, the refs this frame's partitions read ringed
   amber/sky). The landing canvas's hover is LINKED: the cursor
   over a landing rect selects that partition — the same selection
   the anatomy table's hover drives, both directions. The whole
   panel now SCROLLS with a fixed-height canvas (the tab's content
   outgrew the column and squeezed the flex-1 canvas to zero — see
   AGENTS.md's layout lesson). Remaining: the chroma interpolation
   (eighth-pel 2×2 bilinear — the view names the scope honestly).
    **The polish pass (the user's four reports):** the interpolation
    dot is anchored at the landing sample's CENTRE (it sat on the
    cell's top-left corner and never visibly moved); the landing
    cell is ringed with a caption explaining it is the phase-0/main
    tap (the (2,2) the user asked about — correct by construction,
    now labeled). The vector map KEEPS ITS ZOOM across view
    switches (the canvas is v-show-mounted; ZoomableCanvas ignores
    zero-size observations — see AGENTS.md's amended rule). Frames
    are labelled with their real picture kind — `peekSliceType`
    (nal.ts) reads slice_type from a 24-byte peek per sample, and
    the sidebar and the Overview count I/P/B (oracle: ffprobe's
    pict_type, in the corpus as .types/.pkt-order sidecars). The
    open sample is AMBER in the sidebar (it used to look exactly
    like an I-frame's blue). The Image tab gained the FRAME STRIP:
    every sample as a chip with its kind letter, the open one
    filled sky, chunked opens outlined while running — click to
    open (see AGENTS.md's recorded decision for why there is no
    auto chip and why the order is the sample table's, not
    presentation order).
    **The sub-block pin (the mid-read collapse):** the Motion tab's
    partition selection was hover-only with index 0 as the fallback —
    scrolling moved the mouse off the row, the selection snapped to
    sub-block 0, and when 0 was a phase-0 copy the tall 7×7-grid
    form collapsed to three lines and threw the reader back up.
    Now rows and chips PIN (§4.1: auto previews the hover and
    defaults to the first sub-block with a prediction; the pin is
    tied to its macroblock and releases when the anatomy moves),
    the interpolation slot never unmounts on an inter macroblock
    (a sub-block without a derivation deactivates it with the
    §8.4.11.2 LIST_NOT_USED → 128 note), and the slot body, the
    four-row table minimum and the intra branch's matching
    min-height keep the card's height constant (an e2e measures
    the real render — jsdom can't).
    **S4 (landed): the Image tab shows where the picture came
    from.** The ref-role chips: `frame` (the open picture) plus one
    chip per reference-list slot (L0 amber, L1 sky — the Motion
    tab's colors), no auto chip (explicit selection only). Clicking
    pins that reference as the Image tab's view WITHOUT leaving the
    step scope — the deblocked final motion compensation reads,
    every row present from step 0; the view switcher and the
    macroblock-map column deactivate in a ref view (a silently
    decoded reference has no pipeline stages and none of this
    frame's modes), and the hover readout gives its raw samples.
    The ▸ segment on a chip opens the reference SAMPLE's own
    decode instead. The Motion tab's DPB thumbnails got the same
    pin (click → the Image tab with that reference). The vectors
    overlay: the motion arrows over the decoded picture — list
    tints at a third strength, pixel-true arrows (mv/4) drawn as
    REAL canvas vectors through PixelCanvas's new `overlayPaint`
    hook (constant screen width, batched paths, screen-sized
    arrowheads — the Motion tab's exact treatment; the first
    version baked them into the pixels and the user rejected it),
    skip dimmed, intra a faint slate; an I frame's option
    deactivates. The refs model entries carry their sampleIndex
    now (threaded from the sequence state).
2. **S5 (playback) — LANDED, then reshaped per the user's
   feedback into its own TAB:** the Playback tab
   (`AvcPlaybackPanel`) exists as soon as the file has an AVC video
   track — no sample needs to be open — and carries the manual
   range/decode controls, the big canvas (the current playback
   picture), the play/scrub machinery, and a THUMBNAIL GRID: one
   small rendered thumbnail per decoded display frame, clicking one
   OPENS that frame's decode (the sidebar's video-samples behavior)
   and jumps to the Image tab. The first version was a player block
   inside the Image tab; the user moved it out ("takes too much
   space") and asked for the thumbnails ("so I can see the frame I
   want decoded"). The container now parses
   ctts (composition offsets — read SIGNED regardless of the box
   version: v0 boxes with negative bit patterns are in the wild and
   ffmpeg's demuxer sign-extends unconditionally; a real file's
   −1001 read unsigned shuffled the whole display order — the
   `ctts-negative` corpus fixture pins it), and the track model
   carries `presentationOrder` (verified sample-for-sample against
   ffprobe's pts join on every B-frame fixture). The decode is
   MANUAL and SILENT: a range selector (start + length, the default
   fits a ~160 MiB picture budget) and a decode button; the request
   decodes display frames through `ensureAvcPicture` (the lazy-closure
   machinery minus the step records — non-reference B pictures
   included, which never enter the reference cache), chunked with a
   progress state, newer requests superseding, pictures surviving
   opens and the cache's eviction cap. Playing walks the display
   order at each frame's REAL duration (the ctts gap to the next
   frame), loops within the window, and the timer lives in the panel.
   The tab's caption names the display frame and its sample; the
   Image tab carries NO playback state (its canvas sources are the
   open frame and the pinned reference only). A FAILED open never
   touches the playback display. Video-only, honestly captioned.
   (The committed B-frame fixtures are DONE — the high-cabac corpus
   fixture pins a spatial-direct B byte-exact, and high-cabac-bt
   (libx264 direct=temporal) pins the temporal form.)

### Multi-slice pictures — the ER hunt (DONE, committed)

**The report:** a dev file (a 4-slice-per-picture broadcast stream)
decoded as "the first frame loads only to about a quarter, looping,
cropped from the top", and clicking frame 6 threw "FLAC bitstream
read past the end of its data" (the shared MSB reader's copy-pasted
FLAC message — now format-labeled at every construction site). A
second file showed I frames missing the blue keyframe highlight on
exactly every other IDR — its stss lists only half the IDRs, and
the sidebar's highlight keyed on the container hint instead of the
bitstream.

**The fixes (each verified byte-exact against BOTH ffmpeg and JM —
the two oracles agree on this file):**
1. The CABAC walk now receives `firstMb` (every slice decoded from
   MB 0, stacking four slices onto rows 0–7 — the "quarter").
2. Cross-slice neighbours are unavailable in the CABAC nnz/cbf
   contexts — read as the intra edge default (coded), never as
   "zero coefficients".
3. CAVLC's nC excludes them from the average (the 64-sentinel
   rule; `readMbResiduals` takes `firstMb` — same-slice skips are
   available-with-zero but absent from the slice-local map).
4. Intra prediction and the intra4x4 MPM treat them as picture
   edges (`Construction.sliceOf`, `derive4x4Mode`/`derive8x8Mode`
   slice-gated) — the I_16x16 "128 − 127 = 1" DC trick.
5. `predictMvSkip`'s zero-motion rule: an unavailable (picture edge
   OR cross-slice) left/top forces the skip MV to (0,0) — the last
   ±0.1% drift, found by instrumenting JM (a `skip_macroblock`
   print of every partition's pred/mvd/mv).
6. `parseSlice` honors `stopAfterHeader` on the CAVLC I path (the
   header simulation used to walk whole keyframes).
7. The keyframe highlight keys on `peekIsIdr` (the bitstream), with
   the stss disagreement named in the tooltip; the Image tab's strip
   tint follows.

**Corpus:** `multi-slice-cabac`/`-cavlc` (x264 `slices=4`, B frames)
pin the decode byte-exact; `stss-subset` (a generated keyframe file
whose stss is thinned to every other IDR by box surgery — the box
size kept, so no offsets move) pins the IDR-vs-sync labeling.

**Oracle note:** Magik_trik and krouzek diverge from ffmpeg but are
byte-exact against JM (the reference decoder) — both are
ffmpeg-vs-JM splits like the phone video; a three-way (us, ffmpeg,
JM) is now the first move when a real file "diverges". JM 19 builds
from the Fraunhofer GitLab mirror with `-fcommon` and TRACE=1
(`ldecod/trace_dec.txt`; headers print one picture early — see
AGENTS.md §8).

## The container revolution — tracks, codecs, breadcrumbs (STAGES 1–2 LANDED)

**The vision (user-approved decisions):** decoding a container shows
ALL its tracks — video and audio — each labeled with its codec and
whether WE decode it. A supported track is clickable and decodes into
its own scope; an unsupported one carries an honest badge and becomes
clickable the moment its decoder lands. Containers and formats are
separate things, navigated via a GLOBAL breadcrumb bar
(`file › container › track › sample`). MKV/WebM is the next container:
a WebM with AV1 video (the decode-preview chip) and Opus audio
(supported — clickable into the existing Opus decoder) is the headline demo.

The decisions behind it: WebM demo first (Matroska container + Opus
decodable; H.264-in-MKV and FLAC-in-MKV wire as v2 steps); a global
breadcrumb bar above the tab area replacing the per-sidebar back
buttons; a track-first sidebar (tracks section, then the selected
track's samples); a track-aware Playback tab (playing the selected
video track).

### Stage 1 — the capability core (MP4) — LANDED

- **The codec registry** (`src/formats/media-codecs.ts`, NEW):
  `MediaCodecFamily` ('avc' | 'hevc' | 'av1' | 'vp9' | 'aac' | 'opus'
  | 'flac' | 'mp3' | 'vorbis' …) and `CODEC_INFO` — label, media
  kind, `supported`, an honest note for the unsupported ones
  ("not decoded yet" for planned codecs, "rejected" for out-of-scope).
  Per-container mappers: MP4 sample-entry fourcc → family (avc1/avc3
  → avc, av01 → av1, hvc1/hev1 → hevc, mp4a → aac, fLaC → flac,
  'Opus ' → opus, '.mp3' → mp3); MKV CodecID → family (stage 2, the
  same module). Every container maps onto the same `MediaTrackView`
  (kind, codec capability, dimensions/sampleRate, sample count,
  duration) — MP4 and MKV render identically, and supporting a codec
  later is a one-line flip that makes every container's chip
  clickable.
- **Track-first sidebar** (Mp4Sidebar): a TRACKS section on top — one
  row per track: `#1 · video · [H.264 — decodable] · 12.3s · 566
  samples`; unsupported tracks carry a `[AV1 — not decoded yet]`
  badge and an honest note. Clicking a supported track SELECTS it
  (a new `activeAvcTrackIndex` in the store); the sample list below
  is the selected track's.
- **Global breadcrumb bar** (`ScopeTrail.vue`, above the tab area):
  `‹file› › MP4 › Video track #1 (H.264) › sample 5`. Built from
  store scope state; clicking a crumb pops scopes (sample → track →
  container). Replaces Mp4Sidebar's "back to container" button;
  other formats' back buttons migrate onto it incrementally. The
  bar must not shift layout per scope (§4.2 — fixed height, crumbs
  change content only).
- **Track-aware player**: `openAvcSampleAt` /
  `decodeAvcPlayRange` / the Playback tab operate on the SELECTED
  video track (single-track files behave exactly as today). —
  LANDED. The AVC model functions take an optional track (defaulting
  to the first AVC video track — the historical single-track
  behavior), and the sequence/sim caches key on the TRACK object
  (two AVC tracks of one file must never share sequence state). The
  trail carries the codec's registry label
  (`Video track #1 (H.264 / AVC)`).

### Stage 2 — MKV/WebM — LANDED

- **EBML/Matroska parser** (`src/lib/mkv/mkv-model.ts`): the
  `mkv:element` step style — EBML header (DocType webm/matroska),
  Segment → Info (TimestampScale, Duration) → Tracks (TrackEntry:
  number, type, CodecID, CodecPrivate, name/language, Video/Audio),
  Clusters as ONE framing step each (their blocks live in the sample
  table). Sample tables built from the clusters (the fragmented-mp4
  precedent): byte ranges + ms timestamps + keyframe flags, lacing
  (xiph/fixed/EBML) expanded to per-frame ranges, block relative
  timecodes read SIGNED. Unknown-size and 8-byte size vints handled
  (the 0xff-everywhere regression pinned by a synthetic test).
- **CodecPrivate gold**: the AVC CodecPrivate parses as avcC through
  `parseAvcCRecord` (reused byte-for-byte) — `openAvcSample` already
  serves an MKV track (AvcTrackLike); the Opus CodecPrivate IS an
  OpusHead (`parseOpusHeadInfo`, LE) and `mkvOpusModel` builds a real
  OpusFileModel whose packets are the blocks' byte ranges — the whole
  opus machinery (segment decode, EC steps, Audio tab) serves it
  unchanged, `totalSamples` estimated exactly from the TOCs.
- **The headline demo**: the frozen `sample-webm.webm` (VP9 video
  chip honestly unsupported + Opus audio clickable into the full
  Audio tab), e2e-tested through the sidebar, the trail and the
  scope pop.
- **Follow-up fixes (the user's Zidi.webm probes):** the Overview is
  scope-aware (an MKV audio scope showed the Matroska cards — the
  opus computed now reads the scope model, the zstd/bz precedent);
  and the per-file scope reset: `loadBytes`/`reset()` clear
  `activeMediaTrackScope` + `activeMkvAudioTrackIndex` + the opus
  machinery + the AVC error/progress state, and the loader resets the
  view store's tab — a new file begins at the subfile selection (a
  stale scope once presented the NEXT webm "as decoded").
- **Corpus** (`scripts/make-mkv-corpus.py`): webm-vp9-opus,
  mkv-avc-opus (B frames — the signed timecodes + the I/P/B peeks
  verified), mkv-two-video (the track-first multi-track shape); the
  ffprobe `-show_packets` oracle pins every sample table packet for
  packet (pos/size/keyframe/pts). 16 unit + 4 component tests, the
  mkv e2e.

### The VP8 epic (NEW — the WebM video track)

- **Stage A — keyframes only — LANDED:** `V_VP8` supported; the WebP
  lossy frame decoder serves the MKV track's frames
  (`webp/vp8/video-frame.ts`, byte-exact against ffmpeg/vpxdec I420);
  the VP8 video scope (`activeVp8Sample*`, `activeVideoKind`, the
  exclusive-scopes rule); the Image tab's `Vp8VideoPanel` (strip,
  pipeline views, hover, pixel jump); Modes/DCT/EC re-gated on the
  video scope; the frozen `sample-vp8.webm`; the I420 frame-hash
  oracle in the mkv corpus.
- **Stage B — inter frames — LANDED:** the inter frame header
  (refresh last/golden/altref, sign bias, entropy persistence), the
  3-buffer model, the inter MB modes + MV decode (nearest/near
  contexts, clamping, SPLITMV per-4×4), 6-tap and bilinear inter
  prediction with edge emulation, golden/altref modes + sign bias,
  the loop-filter inter deltas (persistent ref/mode deltas, INTER
  hev table), version 1/3 filter semantics (bilinear, no loop filter
  for versions 2/3, full-pel chroma for version 3), and the UI depth:
  the AVC-order pipeline views (final/pre-filter/prediction/residual/
  Y/Cb/Cr, shared with lossy WebP), reference-role chips
  (last/golden/alt-ref with sample provenance), the motion-vector
  overlay (reference-colored block tints + full-strength arrows;
  skip has its own map), a Motion tab (reference-colored map, 1/8-pel arrows,
  SPLITMV anatomy, reference strip, a VP8 explanation card,
  click-again/auto pin feedback, the reference landing view and the
  interpolation trace — 6-tap 6×6 / bilinear 2×2, pinned against the
  real predictor), and a Playback tab (a manual decode window,
  shown-frame thumbnails, real frame durations). The EC tab is the
  AVC-style TWO-SUBTIMELINE view: a semantic value table (per-MB
  segment/skip/reference/mode/MV, one row per B_PRED sub-block and
  per SPLITMV sub-block MV; per-token rows for a token step; the
  field row for a header field) over the selected value's bool
  decoder. The decoders record `Vp8ValueRow` bool ranges with
  `Vp8ValueRecorder` (inferred values keep an empty range and
  deactivate the bit decoder); token bools stay re-derived on demand
  from the row snapshot. Fixed value/anatomy/bit slots, pinned by an
  e2e that measures them across MB/token switches. Far frame opens
  walk the state chain ASYNC with a progress banner (VP8 has no
  AVC-style random-access dependency closure). State is threaded
  silently from the keyframe (bounded per-frame cache); the decode
  oracle is vpxdec/ffmpeg I420 for EVERY frame of five fixtures (P
  frames, 4 DCT partitions, hidden alt-ref, bilinear, full-pel),
  including the invisible alt-ref's dependents.

### The VP9 epic (NEW — the WebM/MKV VP9 track) — LANDED

**Scope: VP9 profile 0, 8-bit 4:2:0, end to end.** `src/lib/vp9/` is a
from-scratch decoder with its own 8×8-MI/64×64-partition model; the
VP8 code is untouched. Generated tables/transforms come from pinned
libvpx v1.17.0 (`scripts/gen-vp9-tables.py`,
`gen-vp9-transforms.py`); normal tests never need the source.

- **Decoder:** bool decoder, uncompressed/compressed headers,
  superframes, keyframes, intra-only and inter frames, all partition
  shapes, segment/skip/tx/intra/inter modes, NEAREST/NEAR/ZERO/NEW,
  sub-8×8 MVs, single and compound references, eight reference slots,
  switchable interpolation, high-precision MVs, reference scaling,
  all transform sizes/types, lossless WHT, loop filter, frame-context
  adaptation/reset and `show_existing_frame`. Every decision is a
  `vp9:*` step with honest bit ranges; rows are steps; hot token bools
  are re-derived on demand by a single-block replay.
- **Container/store:** `V_VP9` is supported (profile 0), the MKV
  sample table carries VP9 frame-type/show/profile/superframe facts,
  presentation order is the samples with a display event (no VP9
  reordering), and the vp9-prefixed scope state mirrors VP8's lazy
  state walk with a bounded cache and async progress. `activeVideoKind`
  is AVC → VP8 → VP9; new loads/resets clear every VP9 ref.
- **UI:** VP9-specific Image (final/pre-filter/prediction/residual/
  Y/Cb/Cr + reference-slot chips + vector overlays), Macroblocks
  (8×8 MI partition/mode/segment/skip/tx/ref maps), DCT (quant,
  scan-ordered coefficients, TU selectors), EC (semantic values over
  the selected value's bools), Motion (reference-colored map, MV
  arrows, anatomy, reference landing) and Playback (manual shown-frame
  window, hidden/show-existing dependencies, thumbnails) tabs.
- **Oracles:** `scripts/make-vp9-corpus.py` generates keyframes,
  inter, frame-parallel-disabled adaptation, alt-ref, superframes +
  show-existing, 2×2 tiles, segmentation, lossless, odd 94×62 and
  dynamic 1280×720→640×360 resize fixtures. vpxdec I420 is the pixel
  oracle; ffmpeg rawvideo is checked byte-identical on every
  constant-dimension fixture. The ffmpeg CLI auto-scales a mid-stream
  resolution change, so vpxdec is the resize oracle (documented in
  docs/formats.md). Profile 1/2 fixtures are named rejections.
- **Gates:** `tests/unit/vp9-corpus.spec.ts` (every displayed frame),
  `vp9-ec-replay.spec.ts`, `mkv-vp9-async-open.spec.ts`,
  `Vp9Panels.spec.ts`, the VP9 step-audit coverage and the VP9 e2e.

Deliberate exclusions (named rejections): profiles 1–3, 10/12-bit,
4:2:2/4:4:4/4:4:0, alpha and HDR/color-management paths.

### Stage 3 — the remaining wiring (each verified independently)

- H.264-in-MKV — LANDED end to end: the avcC reuse (`openAvcSample`
  serves an MKV track), the frozen `sample-mkv-avc.mkv`, and e2e
  coverage for the Image tab (frame strip, reference views, vectors),
  the Motion tab (anatomy/interpolation/DPB), the codes tab and the
  player. The scope is the same AVC decode MP4 uses, not a
  second-class variant.
- MP3-in-MP4/MKV and Opus-in-MP4 — LANDED: MP4's `esds` object type
  distinguishes MP3 from AAC, MP3 frames are concatenated so the bit
  reservoir survives, and Opus's `dOps` box is byte-swapped into an
  OpusHead. Both open native MP3/Opus scopes (the MP3 PCM is pinned
  byte-identical to the native source decode).
- FLAC-in-MKV and FLAC-in-MP4 — LANDED: the CodecPrivate gold
  (`flacStreamFromTrack`: `'fLaC' + the metadata + frames` into the
  existing decoder; both muxer marker forms, the last-flag forced),
  Mp4Track.flacC from the dfLa box, the store's FLAC audio scope
  (activeMediaTrackBytes + the scope-aware FLAC machinery, the
  AudioPanel and FlacSidebar scope-aware), both sidebars' audio
  rows open it, frozen samples + e2e for both containers; the PCM
  oracle is ffmpeg's raw s16le (byte-exact).
- AAC audio — LANDED: `A_AAC`/`mp4a` are supported registry entries;
  the same AAC scope serves ADTS, MP4 (esds AudioSpecificConfig + edit
  list) and MKV (CodecPrivate), with PCM pinned to ffmpeg's decode.
