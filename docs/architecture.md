# Architecture

BitSplain is a Vue 3 + TypeScript application with a framework-independent
decoder core. The central idea is that **the step log is the application**:
decoders record what they did, and every view is a projection of that record
at the current timeline position.

[← Back to README](../README.md)

## The step model

A decode is a generator. Each `yield` is one real decoder decision — a header
field, a Huffman symbol, a match copy, a filter choice, a reconstructed row —
anchored to an exact bit range in the input file. `DecodeStep` is a
discriminated union covering every format; `decodeAll` collects the steps and
aggregates structural ones into a `FileModel`.

Two rules keep the model honest:

1. **One step per real decision.** No single-bit filler steps and no
   aggregate step over reads that are individually stepped.
2. **Output is replayed from the steps.** The decoded bytes are not a
   parallel side channel; replaying the log reconstructs them, which doubles
   as a consistency check.

Hot per-symbol steps must stay cheap. Descriptions, bit-field annotations and
code strings for those steps derive lazily from data the step already
carries, rather than being materialized millions of times.

## Scopes: containers and payloads

A container parse is only the first level. Opening a payload — a ZIP entry, a
7z folder, an Ogg packet, a FLAC/MP3/AAC segment, a GIF/WebP frame, a JPEG
scan, an MP4 sample or a Matroska track — **replaces** the container steps in
the timeline with that payload's own decode. The scope trail
(`file › container › track › sample`) is the single breadcrumb back.

This is why large media files are practical: the container index is cheap,
and only the opened payload pays for decoding. Results are cached per scope,
with bounded caches where entries hold whole frames or segments.

## Stores and views

| Piece | Responsibility |
| --- | --- |
| `file-store` | Loaded bytes, detected format, `FileModel`, active payload scopes, lazy decode caches, errors and progress |
| `timeline-store` | Current step, playback, category filters, visible step list |
| `view-store` | Active tab, block/image/frame selection derived from the timeline |
| Panels | Tab bodies: Overview, Bit stream, Blocks & Codes, Output, Image, Audio, Spectrum, Motion, Playback and format-specific views |
| `PixelCanvas` / `ZoomableCanvas` | Image and map rendering: compose once per progress, dirty-rect blits, vector overlays with constant screen width |

Selection is derived from the timeline, never pinned independently: selecting
a block rewinds to its first step, and the block under the cursor is the one
the views highlight. Follow/pin selectors (the “auto” chips) make the same
contract explicit — auto follows the decode, a manual choice pins, and only
auto returns to following.

## Rendering and performance

- Image pixels are composed into an offscreen buffer once per decode
  progress and blitted; per-pixel DOM or canvas painting is forbidden.
- Hairlines, arrows and borders are vector strokes with constant screen
  width, never baked into a bitmap that will be rescaled.
- Zoom survives view switches: a canvas re-fits on geometry changes, not
  when a different pipeline buffer is shown.
- Per-cursor-move work walks raw step objects, not Vue deep proxies. Large
  per-step structures are flattened once into typed arrays and cached
  (the CABAC timeline pattern).
- Async opens (far AVC frames, VP8/VP9 state-chain walks, AV1 sample
  reference-chain decodes and chunk loads) run chunked or token-guarded
  with a visible error/progress state; a newer request supersedes an
  in-flight one.

## Lazy codec bundles

The decoder core is not one startup download. A codec whose decoder and UI
would dominate the bundle (Opus, VP9 and AV1 today) is reached through
`src/formats/lazy-codecs.ts`, whose dynamic imports make Vite emit separate
chunks. The format's sidebar and panels are async components too, so the
first Opus/VP9/AV1 open fetches the decoder and the visible view fetches
its UI.

Three details make the split real rather than cosmetic:

- The static core never imports a codec entry or decoder module. Container
  adapters live in the codec entry (MP4 `dOps`, MKV Opus CodecPrivate), and
  lightweight metadata is separated from decoder tables (Opus `config.ts`,
  VP9 `names.ts`).
- `vite.config.ts` consolidates each codec into exactly one decoder chunk
  and one UI chunk (`opus-decoder`/`opus-ui`, `vp9-decoder`/`vp9-ui`,
  `av1-decoder`/`av1-ui`). The core set is computed from the
  registry/store roots' static import graph, so Rollup cannot absorb a
  shared module into a codec chunk. Panel-only helpers go to
  `workbench-shared`; the tiny shared metadata (Opus's `config.ts`, VP9's
  `names.ts`, AV1's `config.ts`/`obu.ts`/`peek.ts`/`sequence-header.ts`/
  `field-names.ts`/`labels.ts`/`film-grain-params.ts`) rides in core,
  leaving each codec with exactly two files. AVIF reuses that boundary:
  its item parser, item model and sidebar are core, while the AV1 decoder
  and the AVIF/AV1 image panels load on demand.
- `npm run check:chunks` builds with a manifest and sourcemaps, walks only
  static imports from the loader/workbench, and fails if a decoder or codec
  UI module is in that startup graph, if a codec is not exactly one
  decoder + one UI chunk, or if those chunks lack their expected modules.

`file-store` owns the async boundary: `loadBytes` accepts the registry's
sync-or-Promise decode, and generation/track tokens keep a slow chunk from
landing on a file or scope the user has already left. A failed chunk shows a
named error panel with a reload action.

## Source map

```text
src/
  lib/                 framework-independent decoder core (no Vue)
    steps.ts           the DecodeStep union
    model.ts           FileModel and output replay
    step-description.ts, step-fields.ts, bit-fields.ts
                       lazy annotations for hot steps
    limits.ts          size guards
    <format>/          one directory per codec/container family
    byte-filters/      delta + BCJ conversion filters
    audio/             shared audio helpers
  formats/
    registry.ts        detection and format plugins (sync or async decode)
    lazy-codecs.ts     dynamic codec imports + loaded-module accessors
    media-codecs.ts    MP4/MKV codec capability mapping
  stores/              Pinia: file, timeline, view
  components/
    panels/            tab bodies and per-format detail views
    PixelCanvas.vue    layered image renderer
    ZoomableCanvas.vue macroblock/DCT-map renderer
    *Sidebar.vue       per-format navigation trees
  views/               LoaderView and WorkbenchView
  samples.ts           built-in sample registry
tests/
  unit/ components/ stores/ e2e/ helpers/
scripts/               corpus/sample/table generators, lazy-chunk audit
public/samples/        frozen sample files served over HTTP
```

The format directories under `src/lib/` are `7z`, `aac`, `avc`, `brotli`,
`bzip2`, `deflate`, `flac`, `gif`, `gzip`, `jpeg`, `lz4`, `lzma`, `mkv`,
`mp3`, `mp4`, `ogg`, `opus`, `vorbis`, `png`, `webp`, `xz`, `zip`, `zlib` and `zstd`.

## Where the deeper rules live

- [AGENTS.md](../AGENTS.md) — design conventions, UI precedents and the
  format-epic workflow. It is the project's durable design memory.
- [TODO.md](../TODO.md) — current scope notes, accepted limitations and
  in-flight work.
- [Testing](testing.md) — how each decoder is verified against an
  independent oracle.