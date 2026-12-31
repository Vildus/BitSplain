# Testing and verification

Every decoder is written from scratch and checked against an independent
oracle. Lossless formats must be **byte-exact**; media formats are compared
against reference pixels or PCM with an explicit tolerance. No third-party
decompression library ships to production.

[← Back to README](../README.md)

## Commands

| Command | What it runs |
| --- | --- |
| `npm test` | Unit and component tests (Vitest + jsdom + @vue/test-utils) |
| `npm run test:watch` | Vitest in watch mode |
| `npm run test:coverage` | Vitest with V8 coverage |
| `npm run test:e2e` | Playwright browser tests against a real production build |
| `npm run typecheck` | `vue-tsc --noEmit` |
| `npm run build` | Sample check, typecheck and Vite production build |
| `npm run samples` | Create missing frozen samples only |

For a fast loop, run one suite:

```sh
timeout 120 npx vitest run tests/unit/<file>.spec.ts
```

Before a commit, run the full Vitest suite, `npm run typecheck`, and the full
Playwright suite. A TypeScript error in tests can surface as “webServer not
able to start” because the e2e build typechecks the test tree too. If e2e
behaves strangely, check for a stale preview server on port 4173 before
debugging the app.

## Test layers

- **Unit:** bit readers, tables, decoder cores, step invariants, generated
  table spot-checks, format detection and scope behavior.
- **Component:** panels mounted against real decoded fixtures — tables,
  trees, canvases, selectors, inspectors and lazy scopes.
- **Store:** loading, size guards, timeline navigation/playback/filters,
  block selection and auto-follow.
- **E2E:** real browser runs for samples, uploads, keyboard navigation, tab
  layouts, playback, error paths and geometry/CLS regressions.
- **Docs:** `tests/unit/docs.spec.ts` checks that local Markdown links
  resolve and that the format matrix covers every registered format and
  supported container codec.

## Independent oracles

| Format family | Oracle | Comparison |
| --- | --- | --- |
| gzip / zlib / DEFLATE | node zlib | Byte-exact output and round-trips |
| ZIP | Python `zipfile` | Entry listing and extracted bytes |
| Zstandard | reference `zstd` CLI; `fzstd`/`fflate` for fuzzing | Byte-exact output |
| PNG | Python PIL | Pixel-exact RGBA across color types, depths, filters and Adam7 |
| LZMA / XZ | `xz` CLI and liblzma streams | Byte-exact output, including filter chains |
| FLAC | `flac` CLI and ffmpeg | Byte-exact decoded samples |
| bzip2 | reference `bzip2` CLI | Byte-exact output |
| GIF | Python PIL | Pixel-exact composited frames |
| 7z | 7-Zip CLI | Folder/file bytes |
| JPEG | PIL / libjpeg-turbo behavior | Byte-exact decoded pixels, baseline and progressive |
| Brotli | node zlib | Byte-exact output |
| LZ4 | reference `lz4` CLI | Byte-exact output |
| WebP | `cwebp`, PIL/libwebp, `anim_dump` | Pixel-exact RGBA, lossless/lossy/alpha/animation |
| MP3 | minimp3 and ffmpeg | PCM within ±2 LSB, high bit-exact fraction |
| AAC-LC | ffmpeg; FAAC fixtures and FAAD2 as secondary references | PCM within ±2 LSB, high bit-exact fraction |
| Ogg Opus | ffmpeg/libopus, including an instrumented development build | PCM within ±1 LSB, ≥99.8% bit-exact on the corpus |
| Ogg Vorbis | libvorbisfile (`ov_read`, exact granule trimming); ffmpeg native decoder as a secondary cross-check | PCM within ±1 LSB on the generated corpus; exact sample counts/trimming, sample-exact segment seeks, and byte-identical Matroska-vs-Ogg PCM via DiscardPadding |
| H.264 / AVC | ffmpeg and JM 19.0 | Byte-exact frames; JM is the reference when the two disagree |
| VP8 video | ffmpeg raw I420 and `vpxdec --i420` | Byte-identical frames, including hidden alt-ref dependencies |
| VP9 video | `vpxdec --i420` + ffmpeg raw I420 on constant-size fixtures | Byte-identical profile-0 frames: inter/compound, superframes, show-existing, tiles, segmentation, lossless, odd sizes, dynamic reference scaling, MI-edge token contexts and compressed-header NMV sign updates; VP9 prediction/interpolation traces, panel parity, shared superframe member pin, EC bool strings, and DCT slot-stability layout |
| AV1 video | `aomdec --rawvideo` (native I420/I444), with ffmpeg/libdav1d as a secondary check | Byte-identical profile-0 8-bit 4:2:0 and profile-1 8-bit 4:4:4 keyframes and inter/post-filter/modern-tool corpora; all 11,353 coded frames of a real 1080p WebM, including hidden frames, multi-frame temporal units and show-existing display events; generated 4:4:4 High-profile keyframe/inter/chroma-edge fixtures, segmentation, qmatrix, lossless/WHT, multi-tile/tile-group, super-resolution/scaled-reference and film-grain fixtures (including odd-size and superres+grain); literal frame-header and libaom arithmetic-coder traces, global symbol names, lazy sample scopes, Image/Macroblocks/DCT/EC/Motion/Playback panels, temporal member pins, EC CDF replay/block-scope stability, interpolation-trace parity, inter-intra/wedge/OBMC modern-tool coverage, palette prediction, intra-block-copy current-frame DVs, async dependent-frame opens and named tool rejections |
| AVIF | ffmpeg/libdav1d raw YUV (4:2:0 and native 4:4:4) with autorotation disabled; `avifdec` PNG/alpha and libavif metadata as secondary references | Byte-identical color planes for still items and cropped 2×2 grids (including 4:4:4 odd tile origins), byte-exact alpha mattes for still/grid/premultiplied/avis alpha, independent per-tile AV1 decodes, item/property/extent parsing, `irot`/`imir` coordinate math and display geometry, Exif/XMP `cdsc` metadata, avis pict-track frame/inter decode and tick timing, show-existing source reuse, and named clap/unsupported-alpha rejections |
| MP4 / Matroska | ffprobe packet/frame listings | Container structure and sample tables |

When two references disagree on a real-world stream, the project matches the
reference decoder and documents the split rather than hiding it.

## Generated corpora

Corpora are generated on demand under the gitignored `.corpus/` directory by
the committed `scripts/make-*-corpus.py` scripts. A missing reference tool
**fails loudly** — a silently skipped oracle is a lie.

Depending on the suite, the tools include `zstd`, `7z`, `xz`, `bzip2`, `lz4`,
`flac`, `lame`, `ffmpeg`/`ffprobe`, `cwebp`/`anim_dump`, `python3` with PIL,
`cmake` + `gcc` for the Opus and minimp3 oracles (cloned and built
automatically), and libvorbisfile (ctypes, for the Vorbis PCM oracle). Local debug files are never used by committed tests; a
regression is pinned with a committed, generated fixture instead.

## Frozen samples

The built-in samples in `public/samples/` are committed bytes. `npm run
samples` only creates **missing** files and never overwrites them, so every
machine runs identical fixtures regardless of local encoder versions. To
re-pin deliberately:

```sh
npm run samples -- --force
```

Samples are fetched over HTTP when selected; they are not embedded in the
application bundle.

## Honesty rules

- A missing oracle must fail, not skip.
- Tables are generated from the specification or reference source, never
  hand-transcribed; tests assert spec spot-rows.
- Step descriptions and inspector rows are audited across every step of
  every sample (`tests/unit/step-audit.spec.ts`).
- Unsupported variants get named rejections, not plausible-looking garbage.
- UI claims are tested too: real window sizes, real plane resolutions,
  honest residual/gain readouts, and no layout shift.