# Format support

BitSplain groups formats by family because containers and codecs are not the
same thing: one MP4 or Matroska file can carry several tracks, and each
supported track opens in its codec's native views. Unsupported tracks stay
visible with an honest capability chip instead of being guessed at.

[← Back to README](../README.md)

## Archives and compression

| Format | Extensions | Decode coverage | Main views |
| --- | --- | --- | --- |
| **gzip** <!-- registry: gzip --> | `.gz` `.gzip` | RFC 1952 members, stored/fixed/dynamic DEFLATE, multi-member files, header/trailer CRC-32 | Overview, Blocks & Codes, Bit stream, LZ77 window, Output |
| **ZIP** <!-- registry: zip --> | `.zip` `.jar` | EOCD and central directory, lazy entries: stored, DEFLATE, bzip2, zstd, LZMA and xz | Files, then the opened entry's codec views |
| **Zstandard** <!-- registry: zstd --> | `.zst` `.zstd` | Frames and blocks, reverse bitstreams, FSE tables/states, Huffman weights, repeat offsets | Blocks & Codes, Literals, Output |
| **LZMA** <!-- registry: lzma --> | `.lzma` | LZMA-alone range decoding and the adaptive probability model | Model, EC, Bit stream |
| **XZ** <!-- registry: xz --> | `.xz` | LZMA2, multi-block/multi-stream files, CRC-32/CRC-64/SHA-256 checks, delta and BCJ filters | Overview, Model, Bit stream |
| **bzip2** <!-- registry: bzip2 --> | `.bz2` `.bz` | RLE1, Burrows–Wheeler transform, move-to-front, RUNA/RUNB, rotating Huffman tables | BWT, MTF & Runs, Blocks & Codes |
| **7z** <!-- registry: 7z --> | `.7z` | Encoded headers, LZMA/LZMA2/Copy folder decode, substream slicing | Files, Blocks & Codes |
| **Brotli** <!-- registry: brotli --> | `.br` | RFC 7932 meta-blocks, context maps, command/distance codes, the static dictionary and word transforms | Contexts, Blocks & Codes, Bit stream |
| **LZ4** <!-- registry: lz4 --> | `.lz4` | Frame/block format, token literals and match lengths, xxhash32 verification | Overview, Blocks & Codes, Bit stream |

## Images

| Format | Extensions | Decode coverage | Main views |
| --- | --- | --- | --- |
| **PNG / APNG** <!-- registry: png --> | `.png` | Chunks and per-chunk CRCs, zlib/DEFLATE, all color types, scanline filters and Adam7; APNG acTL/fcTL/fdAT, lazy frame scopes, source/over blending and none/background/previous disposal | Image, Blocks & Codes, Bit stream |
| **JPEG** <!-- registry: jpeg --> | `.jpg` `.jpeg` | Baseline and progressive scans, DQT/DHT markers, MCUs, Huffman decode, IDCT and upsampling | Image, DCT, Blocks & Codes |
| **GIF** <!-- registry: gif --> | `.gif` | GIF87a/89a, LZW, interlacing, animation, transparency and disposal compositing | Image, LZW, animation player |
| **WebP** <!-- registry: webp --> | `.webp` | RIFF chunks; VP8L transforms, prefix codes and color cache; lossy VP8; ALPH alpha; animated WebP | Image, Blocks & Codes, macroblock/DCT/EC views, animation player |
| **AVIF / AVIF sequence** <!-- registry: avif --> | `.avif` | Item-based ISO-BMFF (`pitm`/`iloc`/`iinf`/`iref`/`iprp`), `av1C`/`ispe`/`pixi`/`colr` properties, still `av01` items through the AV1 decoder, cropped grid composition in YUV (4:2:0 and 4:4:4, including odd 4:4:4 tile origins), `irot`/`imir` display transforms, Exif/XMP metadata items, `avis` pict-track image sequences with frame/playback scopes, and straight or premultiplied alpha auxiliary images/grids/tracks composited from an internal monochrome AV1 decode. Clean-aperture, per-tile alpha and layered/progressive items are named rejections | Item/sequence sidebar, Image (composite + tile decode), Macroblocks, DCT, EC, Playback, Overview metadata |

## Audio

| Format | Extensions | Decode coverage | Main views |
| --- | --- | --- | --- |
| **FLAC** <!-- registry: flac --> | `.flac` | Metadata, frame index, LPC prediction and Rice residuals, lazy segment decode; also MP4 `fLaC` and MKV `A_FLAC` tracks | Audio, Bit stream, Blocks & Codes |
| **MP3** <!-- registry: mp3 --> | `.mp3` | MPEG-1/2/2.5 Layer III: ID3v2/v1, Xing/Info and LAME gapless data, side info, scalefactors, Huffman pairs/quads, stereo, IMDCT and polyphase synthesis; also MP4/MKV tracks | Audio, Spectrum, Blocks & Codes, Bit Reservoir |
| **AAC-LC** <!-- registry: aac --> | `.aac` `.adts` | ADTS and raw access units, AudioSpecificConfig, ICS/window groups, sections, scalefactors, pulse, TNS, M/S and intensity stereo, PNS, spectral Huffman tuples, IMDCT/overlap; also MP4 `mp4a` and MKV `A_AAC` | Audio, Spectrum, Blocks & Codes |
| **Ogg Opus** <!-- registry: opus --> | `.opus` | Ogg pages with CRC verification, OpusHead/OpusTags, packet index, SILK, CELT and hybrid packets, EC/PVQ and synthesis; also MP4 `Opus` tracks (configured by `dOps`) | Audio, packet scopes, CELT/SILK/EC views |
| **Ogg Vorbis** <!-- registry: vorbis --> | `.ogg` `.oga` | Ogg pages with CRC verification, identification/comment/setup headers, stream-defined codebooks, floor 1, residue types 0/1/2, channel coupling, MDCT/window/overlap; also Matroska `A_VORBIS` tracks (three Xiph-laced CodecPrivate headers) | Audio (waveform + exact overlap inspector), Spectrum, Blocks & Codes (AAC-style packet stages + automatic codebook following), packet scopes |

## Video and containers

| Format | Extensions | Decode coverage | Main views |
| --- | --- | --- | --- |
| **MP4 / QuickTime** <!-- registry: mp4 --> | `.mp4` `.m4v` `.mov` | ISO-BMFF box tree, tracks and sample tables, `avcC`, edit lists, codec capability chips; AVC video and AAC/MP3/FLAC/Opus audio scopes. QuickTime `.mov` files with an `ftyp` brand (including `qt  `) are read through their QuickTime layout: the `mdia` media handler wins over the `minf` data handler, and versioned sound sample entries are unwrapped through `wave` to their `esds`/`dOps` config | Track-first sidebar, scope trail, native codec tabs |
| **Matroska / WebM** <!-- registry: mkv --> | `.mkv` `.webm` `.mka` | EBML elements, clusters, lacing, track tables and codec capability chips; AVC/VP8/VP9 video and AAC/MP3/FLAC/Opus audio scopes | Track-first sidebar, scope trail, native codec tabs |
| **H.264 / AVC** | in MP4/MKV | CAVLC and CABAC, intra and inter prediction, multi-slice pictures, motion compensation, deblocking, reference-picture management | Image, Motion, Playback, codes/contexts/DCT |
| **VP8 video** | in WebM/MKV | Keyframes and inter frames, last/golden/alt-ref state, NEAREST/NEAR/ZERO/NEW/SPLITMV motion, sub-pixel compensation, loop-filter deltas, hidden alt-ref pictures | Image, Motion, Playback, Macroblocks/DCT/EC |
| **VP9 video (profile 0)** | in WebM/MKV | 8-bit 4:2:0 keyframes, intra-only and inter frames, eight reference slots, compound prediction, superframes and show_existing_frame, tiles, segmentation, all transform sizes, lossless/WHT, switchable interpolation, loop filter and adaptive frame contexts | Image, Motion, Playback, Macroblocks/DCT/EC |
| **AV1 video (profiles 0/1, 8-bit 4:2:0/4:4:4)** | in MP4/MKV/WebM | `av01`/`av1C` and `V_AV1` CodecPrivate, OBU/sequence-header metadata, and a from-scratch decoder: 4×4 MI units, 128×128 superblocks, all intra modes (CFL, directional, filter-intra, edge filtering), delta-Q/LF, deblocking, CDEF, Wiener/SGRPROJ restoration, single/compound references, skip mode, DRL, switchable interpolation, compound/inter-intra/wedge/diff-weighted masks, local/global warp, OBMC, reference-frame MVs, global motion, TX_MODE_SELECT, non-DCT transforms, sub-8×8 and rectangular partitions, intra block copy, palette prediction, segmentation, quantization matrices, lossless/WHT, multi-tile/tile-group OBUs, super-resolution/scaled references, film grain, multi-frame temporal units and show-existing display events. Byte-exact against aomdec. Profile 1 is 4:4:4, including super-resolution and film grain; profile 2, scalability, standalone monochrome and HDR/BT.2020/high-bit-depth variants are named rejections | Image, Macroblocks, DCT, EC, Motion, Playback; the track/sample scope replaces the container timeline |

### Container codec matrix

<!-- supported-media: aac,av1,avc,flac,mp3,opus,vorbis,vp8,vp9 -->
| Codec | MP4 | Matroska / WebM |
| --- | --- | --- |
| H.264 / AVC | decoded | decoded |
| VP8 | — | decoded |
| VP9 (profile 0) | — | decoded |
| AV1 (profiles 0/1, 8-bit 4:2:0/4:4:4) | decoded | decoded |
| AAC-LC | decoded | decoded |
| MP3 | decoded | decoded |
| FLAC | decoded | decoded |
| Opus | decoded | decoded |
| Vorbis | — | decoded |
| HEVC, AV1 profile 2, VP9 profiles 1–3, MPEG-2/4 Visual | named unsupported | named unsupported |
| ALAC, AMR | named unsupported | named unsupported |
| PCM | — | named unsupported |
| Other / unknown identifiers | named, never guessed | named, never guessed |

Unknown codec identifiers are shown by name and never guessed. AVIF is
claimed by its item-based parser; HEIF/HEIC and bare `mif1` files stay
excluded from both AVIF and MP4 detection rather than being presented as
empty movies.

## Scope limits and named rejections

Unsupported variants fail visibly with the exact method, chunk, filter or
object type named. The important boundaries:

- **AAC:** AAC-LC only. HE-AAC/SBR, HE-AAC v2/PS, Main, SSR, LTP,
  core-coder-dependent scalable AAC, CCE and PCE-defined layouts are rejected
  by name. ADIF and LATM/LOAS are detected and named; ADTS is the raw `.aac`
  transport. Multiple discontinuous MP4 edit segments are rejected rather
  than trimmed incorrectly. Segment seeks are anchored by the preceding
  frame's filterbank tail; PNS noise bands use a freshly seeded generator at
  a seek, and the UI marks such segments as approximate (PNS-free seeks are
  byte-exact with a sequential decode).
- **AVIF:** color still image items and grids, 8-bit 4:2:0 and 4:4:4.
  The container is item-based: `iloc` extents, `dimg` tile order,
  `auxl`/`auxC` auxiliary types, `ipma` property associations and `cdsc`
  metadata links are parsed as real steps. Each still item decodes with
  fresh AV1 state and exactly one sequence header; `ispe` is checked
  against the decoded post-superres dimensions. Grid tiles compose in YUV
  with right/bottom cropping, including full-resolution-chroma 4:4:4
  grids with odd tile origins, and `irot`/`imir` are display-only
  transforms over the coded picture. `avis` image sequences are `pict`
  tracks: frames open through the AV1 track walker, the sequence scope
  replaces the container timeline, and the Playback tab decodes a manual
  window with real tick-to-millisecond timing. An `auxv` alpha track is
  linked to its color track through `tref/auxl` + `auxi` and decoded as a
  monochrome matte, never silently dropped. Alpha still images, grids
  and sequence tracks composite through the internal monochrome AV1
  path; straight and `prem`-referenced premultiplied alpha are supported
  (unpremultiplied in RGB after YUV conversion). Standalone monochrome,
  per-tile alpha, `clap`, layered/progressive (`a1op`/`lsel`),
  HDR/BT.2020 and high-bit-depth items are named rejections; ICC
  profiles are reported but not color-managed.
- **AV1:** profile 0 (8-bit 4:2:0) and profile 1 (8-bit 4:4:4). The
  decoder covers the tool set real files use: all intra modes,
  delta-Q/LF, deblocking, CDEF, Wiener/SGRPROJ restoration,
  single/compound references, skip mode, switchable interpolation,
  compound and inter-intra masks, local/global warp, OBMC,
  reference-frame MVs, global motion, TX_MODE_SELECT, sub-8×8 or
  rectangular partitions, intra block copy (current-frame DVs with
  the separate ndvc context), palette prediction, segmentation,
  quantization matrices, lossless/WHT, multi-tile and separate
  tile-group OBUs, super-resolution/scaled references and film grain.
  Super-resolution and film grain are implemented for both 4:2:0 and
  4:4:4, including odd sizes and combined superres+grain; profile 2,
  scalability, standalone monochrome and HDR/high-bit-depth variants
  stay rejected by name (monochrome is accepted only through AVIF's
  internal auxiliary-alpha path). A
  sample decodes from the nearest keyframe through the target with
  reference slots and frame contexts; a sample may contain several coded
  frame OBUs and show-existing display events, and the last display event
  wins (show-existing re-decodes the referenced sample's picture).
  Profiles 1–2, scalability, monochrome and
  HDR/BT.2020/high-bit-depth variants are named rejections. The
  container chips name the profile/bit-depth and decoded tool set — an
  unsupported sample opens the named error, never a half-decoded picture.
- **MP3:** Layer III only; Layers I/II are rejected. Free-format streams and
  CRC-protected frames are supported. PCM is reference-tolerance, not
  bit-exact, because the implementation uses float64 where the references
  use float32.
- **Opus:** mapping families 1/2 (multistream) are rejected by name instead
  of being decoded as independent channels. SILK, CELT, hybrid and both
  mode-transition redundancy directions are supported.
- **Vorbis:** Vorbis I with floor 1, residue types 0/1/2 and mapping type 0.
  Floor 0, nonzero time-domain transforms and MP4 Vorbis are named
  rejections. Native Ogg and Matroska `A_VORBIS` are decoded; multiplexed
  Ogg streams are rejected rather than mixed. Packet seeks are exact: the
  preceding packet supplies the overlap tail, with no approximation.
  Native Ogg uses the first/last granule for the presented sample range;
  Matroska uses the raw packet timing minus BlockGroup `DiscardPadding`
  (never the container Duration, which can include video or rounded
  milliseconds). The corpus's MKV PCM is sample-for-sample the native
  Ogg decode.
- **APNG:** full animation is supported: all PNG color types/bit depths and
  Adam7 frames, fdAT frames split across chunks, source/over blending and
  none/background/previous disposal. The IDAT image is either frame 0 (its
  steps are reused) or a separate default-image role. Malformed APNG
  structure (bad sequence numbers, frame bounds, missing frame data) is a
  named decode error. 16-bit frames use the same high-byte RGBA8 display
  model as static PNG: source/none is exact, while partial-alpha 16-bit
  OVER is composited at 8-bit display precision and is not claimed as
  16-bit-exact. ffmpeg is the composited-frame oracle; Pillow is the
  default-image oracle because its alpha-over differs from the W3C formula.
- **WebP:** metadata chunks after the image payload (EXIF/XMP/ICCP) are not
  walked. Near-lossless uses the VP8L path but is not part of the verified
  corpus.
- **Brotli:** large-window Brotli (beyond RFC 7932) is rejected; metadata
  meta-blocks are skipped because encoders do not emit them.
- **JPEG:** arithmetic coding, lossless JPEG (SOF3), 12-bit precision,
  RGB/YCCK colorspaces and restart-marker desync recovery are out of scope.
  Truncated files zero-fill and are flagged in the UI.
- **xz:** IA-64 BCJ (filter `0x06`) is not implemented; the other delta/BCJ
  filters are.
- **7z:** one decompressor (LZMA, LZMA2 or Copy) may be followed by
  Delta/BCJ conversion filters; arbitrary coder chains (BCJ2, PPMd,
  Deflate/BZip2-in-7z, AES) are rejected with the method ID named.
  Folder output is shown whole, not as per-file scopes.
- **ZIP:** PPMd (method 98), Deflate64 (9) and encrypted entries are
  rejected. Multi-frame zstd entries decode but have no oracle fixture.
- **AVC:** MMCO 2/3/5/6 long-term reference marking and MBAFF/field pictures
  remain named rejections. Progressive multi-slice streams, B pictures and
  CABAC/CAVLC inter prediction are supported.
- **VP9:** profile 0, 8-bit 4:2:0 only. Profiles 1–3, 10/12-bit, 4:2:2/4:4:4/
  4:4:0, alpha and HDR/color-management paths are named rejections. Reference
  scaling, compound references, superframes, show-existing frames, tiles,
  segmentation and lossless are verified against libvpx/vpxdec; ffmpeg's
  rawvideo agrees on the constant-dimension fixtures except the synthetic
  dimension-changing intra-only/show-existing fixture (its CLI does not
  follow that dimension change), and it auto-scales mid-stream resizes,
  so vpxdec is the oracle for those two.
- **GIF:** compositing follows PIL in the specification's ambiguous corners
  (initial background, disposal-2 fill, first-frame transparency), so a
  browser may differ for files that lean on those corners. Out-of-bounds
  frames are clipped to the logical screen.
- **Detection:** the permissive LZMA probe explicitly excludes JP2/J2K, QOI,
  CAB, tar and ISO 9660 magic. Empty Brotli streams are not claimed by
  detection.

## Size limits

Formats that decode the whole stream up front **opt into** a **10 MiB**
refusal: gzip, zstd, LZMA, xz, bzip2, Brotli, LZ4, static PNG and static
WebP. Everything else — Opus, ZIP, FLAC, GIF, APNG, animated WebP, JPEG,
AVIF, MP3, AAC, Vorbis, MP4, MKV and 7z — has no size refusal because only
the opened payload decodes; above **64 MiB** those formats show a
dismissible note. A separate warning appears when decoded output exceeds **1 MiB**.