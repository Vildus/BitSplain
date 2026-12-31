# BitSplain

**Decompression, step by step.** Load a compressed file or media container and
watch it decode one decision at a time — every bit, table, prediction and
match — as a scrubbable timeline.

[![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white)](https://vuejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Vite](https://img.shields.io/badge/Vite-646CFF?logo=vite&logoColor=white)](https://vite.dev)
[![Vitest](https://img.shields.io/badge/Vitest-6DA75D?logo=vitest&logoColor=white)](https://vitest.dev)
[![Playwright](https://img.shields.io/badge/Playwright-89E0FF?logo=playwright&logoColor=black)](https://playwright.dev)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![100% local — no uploads](https://img.shields.io/badge/100%25_local-no_uploads-38BDF8)](#quick-start)

<table align="center" width="100%">
  <tr>
    <td width="50%"><img src="docs/assets/bitsplain_1.webp" width="100%" alt="BitSplain decoding a WebP image, with its bitstream and decode steps" /></td>
    <td width="50%"><img src="docs/assets/bitsplain_2.webp" width="100%" alt="BitSplain decoding a ZIP archive's DEFLATE stream" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/bitsplain_3.webp" width="100%" alt="BitSplain's AVC/MP4 Motion tab showing macroblock motion vectors" /></td>
    <td width="50%"><img src="docs/assets/bitsplain_4.webp" width="100%" alt="BitSplain decoding an Opus CELT packet" /></td>
  </tr>
</table>

BitSplain is a debugger for decoders. It opens archives, images, audio and
video, then replays the decoder's own decisions: header fields, entropy-coded
symbols, probability models, prediction, transforms and output writes. Scrub
to any step and every view shows what the decoder knew at that moment.

**Nothing is uploaded.** There is no backend and no third-party
decompression library in production; every decoder is implemented from
scratch and runs locally in your browser.

## Highlights

- **A real timeline.** Every step is anchored to an exact
  bit range in the input. Step with the arrow keys, play, scrub, or filter
  by category.
- **Views that explain the codec.** Huffman/FSE tables and trees, LZMA
  probability grids, BWT matrices, DCT coefficients, bit reservoirs, audio
  spectra, image pipelines, motion vectors and reference pictures.
- **Containers open into their payloads.** ZIP entries, 7z folders, Ogg
  packets, FLAC/MP3/AAC segments, MP4 samples and Matroska tracks open into
  the native decoder's views; a breadcrumb returns to the container.
- **Honest by construction.** Decoded output is replayed from the step log,
  unsupported variants are rejected by name, and lazy formats decode only
  the parts you open.

## Formats at a glance

| Area | Formats | What you can inspect |
| --- | --- | --- |
| Archives & compression | gzip, ZIP, Zstandard, LZMA, XZ, bzip2, 7z, Brotli, LZ4 | DEFLATE blocks and Huffman tables, FSE state machines, BWT/MTF, adaptive probability models, coder chains, delta/BCJ filters |
| Images | PNG / APNG, JPEG, GIF, WebP, AVIF / AVIF sequences | Scanline filters and Adam7, APNG frame compositing/disposal, DCT/IDCT and progressive scans, LZW and animation, VP8L transforms and lossy VP8 macroblocks, AVIF item graphs, AV1 still/grid decode (4:2:0 and 4:4:4), straight/premultiplied alpha auxiliary mattes, avis pict tracks and display transforms |
| Audio | FLAC, MP3, AAC-LC, Ogg Opus, Ogg Vorbis | LPC/Rice residuals, Huffman and spectral decode, MDCT/IMDCT, SILK/CELT, Vorbis floor/residue codebooks, the MP3 bit reservoir, waveforms, coefficient spectra and exact overlap inspectors |
| Video & containers | MP4 / QuickTime, Matroska/WebM, H.264/AVC, VP8, VP9 (profile 0), AV1 (profiles 0/1, 8-bit 4:2:0/4:4:4, inter + post-filter tools) | Box/EBML trees, tracks and sample tables, CAVLC/CABAC, VP8/VP9/AV1 boolean/arithmetic coding, intra/inter prediction, motion compensation, deblocking and playback |

MP4 and Matroska are track-first containers: supported AAC, MP3, FLAC and
Opus audio tracks open in the same native scopes as their standalone files.
See the [full support matrix](docs/formats.md) for per-format coverage and
named rejections.

## Quick start

```sh
npm install
npm run dev
```

Open the printed local URL, then drop a file onto the page or pick a built-in
sample. The dev command creates any missing sample files first; committed
samples are never overwritten.

| Input | Action |
| --- | --- |
| `←` / `→` | Previous / next decoder step |
| `Space` | Play / pause the timeline |
| Scrubber | Jump to any step |
| Filter checkboxes | Hide or show step categories |
| Click a block, pixel, sample or table row | Jump to the step that produced it |

## How it works

Decoders are generators: each `yield` is one real decoder decision, anchored
to absolute input bit positions. Structural steps aggregate into a file
model, while the timeline replays the complete step log. Scrubbing to step
*N* reconstructs the output, tables, image or waveform exactly as the decoder
saw it then — and replaying output from the steps doubles as a consistency
check.

Payloads decode lazily. Opening a ZIP entry, audio segment, video sample or
container track replaces the container steps with that payload's own decode;
the scope trail returns to the container. See
[architecture](docs/architecture.md) for the step model, stores and caches.

## Documentation

| Document | What it covers |
| --- | --- |
| [Format support](docs/formats.md) | Per-format coverage, container codec matrix, scope limits and named rejections |
| [UI guide](docs/ui-guide.md) | Layout, timeline, inspector, tabs, follow/pin selectors, image/audio/video views |
| [Architecture](docs/architecture.md) | Step model, generator decoders, scopes, stores, rendering and source map |
| [Testing](docs/testing.md) | Test commands, independent oracles, generated corpora and frozen samples |
| [Contributing](CONTRIBUTING.md) | Development setup, workflow, conventions and commit expectations |

## Verification

Lossless decoders are checked **byte-exact** against independent references.
Media decoders are checked against reference pixels or PCM with documented
tolerances (Opus ±1 LSB, MP3/AAC ±2 LSB). Oracles include node zlib, Python
`zipfile`/PIL, the reference `zstd`/`xz`/`flac`/`bzip2`/`lz4` tools, libjpeg-turbo,
libwebp, minimp3, libopus, ffmpeg and the JM H.264 decoder.

Test corpora generate themselves under the gitignored `.corpus/` directory.
A missing reference tool fails the run loudly rather than silently skipping
its checks. See [testing](docs/testing.md).

## Limits

Formats that decode the whole stream up front **opt into** a **10 MiB**
refusal (gzip, zstd, LZMA, xz, bzip2, Brotli, LZ4, static PNG and static
WebP). Everything else — Opus, ZIP, FLAC, GIF, APNG, animated WebP, JPEG,
MP3, AAC, Vorbis, MP4, MKV and 7z — has no size refusal because only the
parts you open decode, and shows a dismissible note above **64 MiB**. A
separate warning appears when decoded output exceeds **1 MiB**.

Unsupported variants are named, never silently mis-decoded: for example
HE-AAC/SBR, PPMd, Deflate64, BCJ2, JPEG arithmetic/SOF3, and AVC field/MBAFF
pictures. The [format matrix](docs/formats.md#scope-limits-and-named-rejections)
lists the details.

## Roadmap

- Streaming decode and a virtualized step log for very large files.
- More containers and codec hardening: ZIP64, MP2/ALAC, and AV1 profiles 1–2 / high bit depth.
- JPEG arithmetic/lossless/12-bit paths, more 7z coder chains, GIF plain-text
  extensions, FLAC whole-file MD5 and Ogg FLAC.
- Per-step documentation cards linking decisions to specification sections.
