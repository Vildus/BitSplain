# AGENTS.md — BitSplain

**Decompression, step by step.** A Vue 3 + TypeScript web app that decodes
compressed files entirely in-browser and replays every internal decision of
the decoder — every bit read, every table entry, every match copied — as a
scrubbable timeline of steps. No uploads, no backend, nothing leaves the
browser.

This file is the memory of the project's DESIGN — the rules, conventions
and precedents. It deliberately does NOT track current work state (what
epic is in flight, what is done, what is owed): that lives in TODO.md and
the conversation. AI sessions lose older context (compaction); this file
is what survives. **Read it before designing anything new, and keep it
current when conventions change** (non-negotiable 8).

---

## 1. Non-negotiables

1. **`bad-examples/` is gitignored — NEVER COMMIT IT.** It holds the user's
   real music/photo/video files. Check `git status` before every commit.
   Its files are DEV-TIME DEBUG INPUTS ONLY: never reference them by
   name in any committed file (tests, comments, TODO, scripts) — a
   committed test depending on an uncommitted, churny file is a silent
   skip waiting to lie. Debug with them ad hoc; pin regressions with a
   committed, generated corpus fixture instead.
2. **Nothing may expect state in `/tmp` or mention "opencode"** — corpora
   self-generate under `.corpus/` (gitignored) via `tests/helpers/corpus.ts`,
   which runs the committed `scripts/make-*-corpus.py` generators. A missing
   reference tool must FAIL LOUDLY (no silent skips). Samples in
   `public/samples/` are frozen in git; `npm run samples` only creates
   missing files, never overwrites.
3. **All decoding is local and in-browser.** No third-party decompression
   library ships to production. Every decoder is written from scratch and
   **verified byte-exact against an independent oracle** (see §7).
4. **The UI must not lie.** Real window sizes, honest residual views, honest
   hover readouts, durations with units, slider thumbs showing the truth (see
   §4 — this is the section whose loss has caused repeated regressions).
5. **No Cumulative Layout Shift, ever** (§4.2).
6. **Every step must render a real description and inspector rows** —
   pinned by `tests/unit/step-audit.spec.ts`, which walks EVERY step of
   EVERY sample. "68785 of WHAT?" must be answered in the description.
7. The user checks step honesty closely — every parse bug found so far was
   found by their probing. When in doubt, be more explicit, not less.
8. **AGENTS.md is design, not state — and it must stay current.** Any
   change that alters a precedent, introduces a NEW design choice, or adds
   another example of an existing one REQUIRES an AGENTS.md edit in the
   same change, and the user must be told what was edited (in the summary
   of the work). Current epic/roadmap state lives in TODO.md and the
   conversation, never here.

---

## 2. Architecture map

```
src/
  lib/            one directory per format (gzip, zstd, png, jpeg, webp,
                  mp4 + avc, ogg + opus + vorbis, mp3, aac, flac, lzma, xz,
                  bzip2, gif, 7z, brotli, lz4, zip, deflate [shared], byte-filters,
                  vp9 [profile 0, 8-bit 4:2:0], av1 [profiles 0/1, 8-bit
                  4:2:0/4:4:4; container/config core-safe, decoder + tables lazy-bound])
    steps.ts      the DecodeStep discriminated union — every decoder action
                  is one step, anchored to an exact input-file bit range
    model.ts      FileModel: the aggregated structural tree (blocks,
                  members, tables) the sidebars render
    step-description.ts  lazy descriptions for hot per-symbol steps
    step-fields.ts       lazy bit-field annotations (same reason)
    bit-fields.ts        derives per-field coloring for hot steps
    limits.ts     size guards (opt-in 10 MiB eager refusal etc.)
  formats/registry.ts  format detection (decode may be async for a
                   lazily-loaded codec)
    lazy-codecs.ts  the ONLY static entry to the dynamic codec imports;
                   loadedOpusCodec()/loadedVp9Codec() are the sync
                   accessors for code reachable only after the load
  stores/         Pinia: file-store (model + scopes), timeline-store
                  (cursor, playback, category filter), view-store (tabs,
                  block selection — derived from the timeline, never pinned)
  components/
    panels/       tab bodies (Overview, Bit stream, Blocks & Codes, Image,
                  Audio, …) — ImagePanel dispatches to the per-format image
                  panels (PNG/JPEG/GIF/WebP/AVC/VP8/VP9) by file kind
    PixelCanvas.vue    layered-canvas image renderer (compose once per
                       progress; dirty-rect blits — NEVER per-pixel painting)
    ZoomableCanvas.vue macroblock/DCT-map renderer (viewport never moves in
                       the paint callback)
    *Sidebar.vue  per-format sidebar (block/member tree)
tests/
  unit/  components/  stores/  e2e/  helpers/corpus.ts
scripts/  corpus + sample generators, table generators (AV1 CDFs,
            inverse transforms, VP9 transforms), av1-entropy-oracle.c,
            check-lazy-chunks.mjs (the bundle-boundary audit)
public/samples/  real committed files fetched over HTTP on demand
```

**The step model is the app.** Decoders are generators: each `yield` is one
step. `decodeAll` collects them and aggregates structural ones into
FileModel. Scrubbing to step N means every view (output, tables, image,
waveform) is reconstructed exactly as the decoder saw it at that moment.
Hot per-symbol steps (millions per real-world file) must NOT materialize
descriptions, bit-fields, or code strings — they derive lazily from data the
step already carries (the memory diet; see TODO.md "Bit-field annotations").

---

## 3. Development workflow

- **Test discipline:** run targeted tests with
  `timeout 120 npx vitest run tests/unit/<file>.spec.ts` (some suites need
  more). The FULL suite (`npx vitest run`), `npx vue-tsc --noEmit`, and the
  full e2e (`npx playwright test`) only before commits. After changing a
  lazy codec boundary, `npm run check:chunks` walks the built import graph
  and proves the decoder is still outside the startup bundle (§5.1).
- **E2E gotcha:** Playwright's webServer is `npm run build && npm run
  preview` on port 4173. A TS error in TESTS breaks the build and shows up
  as "webServer not able to start". Also beware a stale preview server on
  4173 being reused (`reuseExistingServer`) serving an old build.
- **Docs:** README is a short landing page; durable detail lives in
  `docs/` (formats, architecture, UI guide, testing) and
  `CONTRIBUTING.md`. `tests/unit/docs.spec.ts` checks local Markdown
  links and that the format matrix covers every registry plugin and
  supported media codec. Update the docs with format changes.
  Screenshots are user-supplied under `docs/assets/` — never commit a
  rendered reference to a missing image.
- **Netlify deploy:** `netlify.toml` builds with `npx vue-tsc --noEmit
  -p tsconfig.json && npx vite build` and publishes `dist`. Do NOT use
  `npm run build` there — it runs `npm run samples`, which needs the
  local reference tools; the samples are committed and Vite copies
  them into `dist/samples`. Hash routing needs no SPA redirect. After
  a deploy, verify `.gz`/`.br` sample bytes (curl `--compressed` vs
  the local sha256) before trusting the samples.
- **Commits** follow the repo style: a titled commit describing the WHAT and
  the WHY (often the bug story), full body prose, counts of tests at the end
  during hunts. Look at `git log` before writing one. Commit completed work
  by default unless the user says otherwise; never push without asking.
- **Questions** to the user go through the question API, never assumptions
  about scope.
- **Oracle hunts:** when a decode mismatches, build an INSTRUMENTED reference
  (printf traces in the oracle or reference decoder) and diff traces against
  an instrumented copy of ours — this found the BETA-table shift and the bS=4
  clause (see §8). Never hand-transcribe constant tables: GENERATE them from
  the spec markdown or the reference source (e.g.
  `scripts/gen-avc-cavlc-tables.py`, TC0/ALPHA/BETA from JM's headers) and
  assert spec spot-rows in tests.
- **The user wants visible, testable app changes** — not just library-level
  work. Every stage lands with its UI (tabs, views, steps wired into the
  timeline) and tests for that UI.

---

## 4. UI conventions — THE RULES

> This section exists because UI regressions repeated after context
> compaction (view switchers drifting to the wrong side, wrong default
> views, layout shifts reintroduced). When touching any panel, re-read it.
> **When adding a new view/panel, MIRROR the existing formats — do not
> invent a new layout.** Find the richest existing implementation of the
> same thing and copy its structure (see §5 for the index).
>
> **Before shipping a precedent-following panel, run a feature-by-feature
> AUDIT of the precedent** — every column, toggle, hover readout, click
> behavior, legend and tab gate — and either implement each or record in
> TODO.md why not. "Similar spirit" is not parity: the AVC Image tab
> initially shipped without the macroblock-map overlay, without the
> pixel-click jump, and with a foreign hover toolbox before an audit
> caught all three. Do the audit as a checklist against the precedent's
> template, not from memory.

### 4.1 Global layout

- Timeline docked **top**, step inspector docked **right**; the tab area is
  the remaining space. Sidebar on the left inside the tab area.
- Tabs live in `view-store.ts` (`TABS`); a format only shows its relevant
  tabs. Panels swap per format: `ImagePanel.vue` dispatches by file kind to
  PNG/JPEG/GIF/WebP/AVC sub-panels; the same pattern exists for audio.
- **Follow/pin selectors (the auto chip):** the auto button looks EXACTLY
  like its siblings in the row (never a foreign style/size) and its label
  is just "auto" — never an appended "auto · X" (the width change is CLS;
  the highlight shows what auto picked). While auto follows, the followed
  chip carries an **outline highlight** (border + text, no fill); a
  manual selection is the **full fill**; the auto button itself carries
  the standard active fill (`bg-sky-600 text-white`) while following.
  Concrete chips always pin (never toggle-unpin) — clicking auto is the
  only way back. Chips carry a permanent transparent border so the
  outline state never changes their size. The same pattern applies to
  TABLE ROWS as chips (the Motion tab's sub-block selector: pinned row
  = full fill, auto-followed = inset ring) — hover is only ever a
  PREVIEW that applies while auto follows. **Auto's default picks the
  first option that actually has content, never index 0 for its own
  sake** — a default that lands on the empty option makes the very
  first click a confusing one. A pin is tied to the identity of the
  thing it was pinned on (the Motion tab's partition pin carries the
  macroblock index): when the subject moves elsewhere the pin
  releases, and a new scope (sample, file) clears it outright — a pin
  on an object it no longer belongs to would be a lie.
- **Sample-picker chips:** the loader's sample picker is a
  single-select category filter, not a follow/pin selector: `all` is
  leftmost and selected by default, then the five broad groups (gzip &
  DEFLATE, archives, images, audio, video). Only the selected chip is
  highlighted (full sky fill); idle chips keep a slate outline; clicking
  the selected chip does nothing (no toggle-unpin, no auto mode). Chips
  are `rounded-full` with permanent borders. Sample ids and file names
  are stable (tests reference them); metadata lives in `src/samples.ts`
  with a group, a short description and tags, and the picker shows one
  group or all of them.
- **The MP4 sample list is virtualized** (`Mp4SampleList.vue`): the
  scrollbar covers every sample, but only the visible window plus
  overscan exists as DOM (fixed row height, stable props). Timeline
  steps, zoom and hover never re-render it — only scrolling or a new
  active sample does. The video Image tabs (AVC and VP8) have NO
  frame strip; the sidebar is the single sample selector (a 136k-chip
  strip in the one panel that repaints every step was the lag).
- **ZIP method badges:** the sidebar names every known method through
  the shared `methodName` (never a bare `method N`) and colors it with
  `isZipMethodSupported`: stored teal, DEFLATE sky, inner codecs
  (bzip2/LZMA/Zstandard/XZ) violet, unsupported methods red. The Files
  panel, Overview and breadcrumb already read `methodName`.
- **Colors:** active toggle = `bg-sky-600 text-white`; pipeline-view chips =
  `border-sky-500 bg-sky-950/40 text-sky-200` on
  `rounded border px-2 py-0.5 text-[11px]`; idle =
  `border-slate-700 text-slate-400 hover:bg-slate-800`. The image-selector
  chips (multi-image files) use `rounded-full` chips with sky-400 borders.
  Amber/sky = the error-tint pair for residual views. Blue = literal/copied,
  amber = match-written bytes in Output. In the video track's lists amber
  also marks the OPEN sample (the Motion tab's "this picture" language) —
  sky stays reserved for keyframes, so an open row can never look like an
  I-frame; the picture-kind letters are I = sky, B = violet, P = slate
  everywhere (sidebar, player).

### 4.2 No Cumulative Layout Shift — the exact mechanics

- **Appearing controls grow LEFT of stable buttons.** One right-aligned
  (`ml-auto`) group per toolbar, ordered so the leftmost items appear
  conditionally: (slider · auto) — (error/raw switcher) — residual view —
  alpha view. The residual and alpha buttons never move under the mouse
  (commit 04e5bfd is the canonical reference).
- **Blocks deactivate — they never disappear.** When a step has no meaning
  for a block, dim it and show a placeholder naming why ("raw bits have no
  interval/probability"), like the Opus EC tab (8814be5). The same holds
  one level up: a CARD whose subject can go inert (the Motion tab's
  anatomy on an intra macroblock) keeps ONE frame with the deactivated
  body inside it — swapping in a separate shorter box collapses the
  scroll root mid-read and throws the reader back up.
- **A region whose content swings between a three-line form and a tall
  one carries the TALL form's min-height** (the Motion tab's
  interpolation slot: a phase-0 copy is three lines, a 2D six-tap the
  full 7×7 grid — the slot body is `min-h`-ed to the grid form so
  switching sub-blocks never moves what sits below). Related: a table
  whose row count varies with the selection (1–4 partitions) gets a
  four-row minimum; the rare 16-row shape grows past it — honest data
  the user explicitly walked to. Tune the min-heights against a real
  render and PIN the result with an e2e that measures the section
  (jsdom cannot measure layout).
- **A REGION's deactivation set must be COMPLETE:** when a view
  shows something the panel's other controls don't apply to, EVERY
  such control deactivates (dimmed, a note naming why) — the AVC
  Image tab's reference-picture views dim the view switcher AND the
  macroblock-map overlay column (a silently decoded reference has
  no pipeline stages and none of the open frame's modes), not just
  one of them.
- Caption lines that can be empty are always rendered (an empty span) so
  appearing captions don't push the canvas down.
- Variable-height content (e.g. "what it means") goes at the BOTTOM of a
  stack so its growth doesn't shove siblings around.

### 4.3 Image tab layout — the exact template

Look at `WebpImagePanel.vue` first; it is the richest. The layout of a
single-image panel is:

```
┌────────────────────────────────────────────────────────────┐
│ [player block: animated files only, above everything]       │
│ [image-selector chips — ONLY when the file has multiple      │
│  images/roles (auto · canvas · main · alpha …), LEFT-aligned │
│  rounded-full chips]                                         │
│ [toolbar row: view switcher RIGHT-ALIGNED (ml-auto group)]   │
│ [canvas: PixelCanvas, flex-1]                                │
│ [caption line: what the view shows]                          │
│ [bottom toolbox: hover readout, rounded-xl bordered box]     │
└────────────────────────────────────────────────────────────┘
```

The rules that were violated and must not be again:

- **View switcher buttons go on the RIGHT** (`ml-auto` group in the toolbar
  row above the canvas), next to — not below — the info caption. They sit on
  the LEFT only when the file has multiple images/roles (the image-selector
  chip row: auto-follow + canvas/main/alpha selector — WebP's
  `webp-view-chips`, GIF's frame selector). A single-image panel has no
  left chip row at all. Role chips that OPEN rather than SELECT carry NO
  auto chip — nothing but an explicit click moves the selection (the AVC
  reference-role chips: `frame · L0 0 · POC 0 · ▸`, where the frame chip
  is the default and the ▸ segment opens the reference sample's own
  decode).
- **The FINAL image is the default view** — the post-loop-filter picture,
  what a decoder actually outputs (WebP lossy's `final`, AVC's `deblocked`).
  Intermediate stages (pre-filter reconstruction, prediction, residual) are
  opt-in pipeline views.
- **Zoom must not reset on view switches.** PixelCanvas re-fits only on
  GEOMETRY changes; buffer changes (view/overlay/gain switches) repaint at
  the current zoom (0a68e76).
- Buttons have tooltips explaining what each view IS (what stage of the
  pipeline, what the color means). Constant labels — the label never changes
  on click (feb3eba).
- The hover toolbox reports the RAW sample values (Y/Cb/Cr, ARGB, the
  residual delta — never just display RGB), plus the prediction math where
  applicable, and which stage the samples are from. Clicking a pixel jumps
  the timeline to THAT pixel's own decode step (the view's own rows, not
  another image's — 47de778).
- Residual views: error tint (amber/sky at an auto-gain with a slider +
  auto button) vs raw mode (the academic near-black/near-white view) —
  both from `src/lib/residual-view.ts`. The auto button parks the slider
  thumb at the auto gain's position (the control always shows the truth).
- **Overlay opacity is LITERAL everywhere:** the slider's percent is the
  actual alpha (0..1) applied to every element of every overlay — baked
  map blends, vector block tints, outlines and arrows. No hidden
  readability multipliers (`t * 0.35`, `t * 0.5`), no offset alpha
  (`t + 0.25`), and no second alpha hidden in an `rgba()` color while
  `globalAlpha = t` multiplies it again. If one element should look
  dimmer than another, encode it in the base COLOR (a darker slate for
  skip arrows), never in alpha. 0% paints nothing, 50% is 50%, 100% is
  full cover — matching the baked WebP/VP8 maps. Pin it with component
  tests that drive the paint closure at 50% and 100% and assert
  `globalAlpha` and solid color strings.
- Chroma/subsampled planes are shown at their REAL resolution (upsampled
  for display, honestly labeled "the real half-resolution samples").
  Window sizes are real (never a lying "32 KiB" — c3fd519).

### 4.4 Timeline & steps

- Steps scrub with `←`/`→`, space plays, filter checkboxes hide/show
  categories. Opening a payload (zip entry, Opus packet, FLAC segment, MP4
  sample, GIF/WebP frame) **REPLACES the container steps in the timeline**
  — the user walks THAT payload's decode, not the whole file's framing
  around it. A breadcrumb in the sidebar returns to the container (the
  Opus lesson, restated for MP4 in 42d52b7).
- A failed open must fail VISIBLY (a named error), never jump the timeline.
- Block selection is derived from the timeline position; selecting a block
  rewinds to its first step (they can never disagree — 236bff8).
- One step per real decoder decision — no single-bit filler steps (513ac2d),
  no aggregate steps over individually-stepped reads.

---

## 5. Precedent index — "who do I copy?"

| You are building… | Copy | Notes |
| --- | --- | --- |
| An image tab for a new codec | `WebpImagePanel.vue` | pipeline views, right toolbar, hover toolbox, over-canvas toggle for animations |
| A simpler image tab (PNG-like) | `ImagePanel.vue` | residual/alpha toggles in the info line's right group |
| Channel/plane views (JPEG-like) | `JpegImagePanel.vue` | right-aligned channel buttons in the header row |
| An animated-image player | `WebpImagePanel.vue` / `GifImagePanel.vue` / `ApngImagePanel.vue` | frame scrubber, play button, placement/blend/dispose flags; APNG adds a separate default-image role, a frame/raw-canvas switch, progressive scanline reveal over the composited canvas, and lazy fdAT frame scopes |
| An entropy-coder tab | `LzmaEcPanel.vue`, `OpusEcPanel.vue`, `Vp8EcPanel.vue`, `Vp9EcPanel.vue`, `Av1EcPanel.vue` | interval bar, probability block, deactivation on raw-bit steps, read-direction strip showing ACTUAL regions. VP8/VP9 are the TWO-SUBTIMELINE form: a semantic value table (MB/header/token) over the selected value's bool decoder. AV1 is the multi-symbol form: a STABLE block/partition symbol table over the selected symbol's CDF row + arithmetic interval, with full CDF rows re-derived on demand by `av1/ec-replay.ts` (never stored per step). Token steps select the symbol that produced them; they never swap the table for a one-TU list (the old 26 → 2 → 26 jump). The range strip has no color transition — cursor moves are immediate. AVC CABAC is the EXCEPTION: the EC view sits INLINE in the codes tab (`AvcCabacEc.vue` inside `AvcCabacDetail.vue`) — the user's decision, since it changes per substep |
| A codes/tables tab | `AvcCavlcDetail.vue`, `AvcCabacDetail.vue` (CABAC — entropy-mode dispatch), `BlocksPanel.vue` (zstd) | table anatomy with matched entry highlighted, local code cursor walking the step's own codes; CABAC's "table" is the context-init set |
| A sortable Huffman code table | `HuffmanTableView.vue` | the shared table for every fixed/canonical codebook: default by code (length, then code value), switchable to symbol order; alphabet-specific meaning column; `data-current-code` marks the highlighted row for a panel's auto-scroll. AAC spectral/scalefactor use the `aac-spectral`/`aac-scalefactor` alphabets (the `codebook` prop supplies the vector/tuple mapping) |
| A stream-defined codebook/setup view | `VorbisBlocksPanel.vue` + `VorbisCodebookView.vue` | the AAC frame-detail treatment: packet header/config, a "decoding now" stage label, a fixed code-table + stage-context row and the Huffman tree full width below; there is NO manual codebook selector or auto button — `vorbisCodebookUseAt` follows the floor/residue read under the timeline and highlights its path and row; raw floor posts and other no-code steps keep the last book dimmed with an explicit reason, and fixed slots + internal-only row scrolling keep step changes from moving the page; floor/residue/mapping/mode cards live only in the no-packet setup state; VQ vector meanings come from `codebookValues` |
| An audio tab | `OpusAudioPanel.vue`, `Mp3AudioPanel.vue` | zoom/pan, play, overview strip, incremental segment decode |
| A packet-scrubber sidebar | `Mp3Sidebar.vue`, `AacSidebar.vue`, `FlacSidebar.vue`, `VorbisSidebar.vue`, `OpusSidebar.vue` | canvas packet bars sized by payload bytes, zoom/pan/double-click fit, hover timing, active-segment highlight, click-to-open; Opus defers a single-click open briefly so the synchronous segment decode cannot swallow a double-click, and derives hover times from TOC durations (fragment-aware for page-spanning packets) |
| A coefficient-spectrum tab | `AacSpectrumPanel.vue` + `aac-spectrum.ts` | the actual dequantized MDCT buffer, scalefactor-band shading, channel/frame selectors, short-window 128-stride rows, timeline-only fill |
| An MDCT overlap inspector (previous tail A + current head B → A+B) | `MdctOverlapInspector.vue` + `src/lib/audio/overlap-view.ts` | three contribution lanes (windowed A + B = mixed exactly), left-context/TDAC region bands, computed ON DEMAND for the open frame/packet (never stored per step); MP3 has a PCM view (the current-only IMDCT through the same QMF history, mixed = the waveform) and a one-subband IMDCT view, never 32 subbands concatenated as if they were time; AAC/MP3/Vorbis outline previous/current frames/packets instead of tinting the scope |
| A living-model view (adaptive state) | `LzmaModelPanel.vue` | grids that drift as the model learns, context browsing |
| A macroblock/DCT map | `Vp8ModesPanel.vue`, `Vp8DctPanel.vue`, `DctPanel.vue`, `Av1ModesPanel.vue`, `Av1DctPanel.vue` | ZoomableCanvas, block cursor mirroring the timeline; AV1 uses a 4×4-MI map with partition/mode/skip/tx/ref views and a token-driven TU pipeline |
| VP9 image/modes/DCT/EC/motion/playback | `Vp9VideoPanel.vue`, `Vp9ModesPanel.vue`, `Vp9DctPanel.vue`, `Vp9EcPanel.vue`, `Vp9MotionPanel.vue`, `Vp9PlaybackPanel.vue` | VP9's own 8×8-MI / partition-tree model (never VP8's 16×16 types); profile-0 scope state is vp9-prefixed in the store; generated tables/transforms from pinned libvpx; token bools re-derived on demand by a single-block replay |
| AV1 image/modes/DCT/EC/motion/playback | `Av1ImagePanel.vue`, `Av1ModesPanel.vue`, `Av1DctPanel.vue`, `Av1EcPanel.vue`, `Av1MotionPanel.vue`, `Av1PlaybackPanel.vue` | AV1's 4×4-MI / 128×128-superblock model, seven reference types and temporal-unit members; stage planes + references are captured only for UI opens (`captureUi`), token steps carry raw level + dequant, and EC CDF rows are replayed on demand; the raw Blocks & Codes table was replaced by the VP9-style tab set. The Macroblocks/Image overlay includes a segment map with its own palette; the final caption names super-resolution and applied film grain; the DCT quant card names qmatrix levels and lossless/WHT |
| A container sidebar + breadcrumb | `Mp4Sidebar.vue`, `ZipSidebar.vue`, `OpusSidebar.vue` | clickable tree, scope breadcrumb |
| Lazy payload scopes | `file-store.ts` (zip entries, opus packets, flac/gif/jpeg/mp4) | REPLACES container steps; breadcrumb back |
| Residual/error views | `src/lib/residual-view.ts` | shared auto-gain + tint math |
| A substep scrubber (a panel-local cursor's slider) | `SubstepScrubber.vue` | the main-timeline-style range slider + counter, right of the prev/next buttons; stateless — the parent owns the cursor; every substep walk (EC bits, MB codes, future CABAC bins) uses it |
| A follow/pin selector (tables, images, views) | `AutoFollowChip.vue` + `DctPanel.vue` / `AvcCavlcDetail.vue` / `WebpImagePanel.vue` / `AvcMotionPanel.vue` (rows as chips) / `Av1MemberChips.vue` (temporal-unit coded frames) | the §4.1 auto-chip rule: sibling-styled "auto" leftmost and selected by default; auto-following = outline on the followed chip, manual = full fill; pins never toggle-unpin — auto is the only way back; auto's default is the first option with content; a pin releases when its subject moves |
| Step bit-field coloring | `src/lib/bit-fields.ts`, `bit-palette.ts` | derived on demand for hot steps |
| A codec too big for the initial bundle | `src/formats/lazy-codecs.ts` + the Opus/VP9 codec entry modules | dynamic `import()` in the loader, a codec entry re-exporting runtime + container adapters, `lazyPanel()` for the format's UI; `npm run check:chunks` proves the boundary |
| A big per-step state view over a huge step log | `src/lib/avc/cabac-views.ts` (`cabacTimeline`) | the §7 deep-proxy-tax rule: `toRaw(steps)`, one-time typed-array flatten, WeakMap-cached on the raw array; per-move work = a tight loop |

### 5.1 Lazy codec chunks — the bundle boundary

A codec whose decoder + UI would dominate the bundle (Opus, VP9 and
AV1 are the pilots; JPEG XL is the reason) lives behind a dynamic
`import()` and is downloaded only when its format/track/tab opens.
`manualChunks` alone is NOT enough: a static import anywhere in the
core graph still forces the browser to fetch the "separate" file at
startup. The rules:

- **`src/formats/lazy-codecs.ts` is the only static entry to a lazy
  codec.** It holds the `import('@/lib/<codec>/<codec>-codec-entry')` calls and
  caches the module. Core code must never `import` the codec entry or
  its decoder modules directly. `loaded<Codec>()` is the synchronous
  accessor for code reachable only after the load (an open scope, its
  Audio/Image tab); it returns null before that, never a fallback
  decoder.
- **The codec entry owns the container adapters.** MP4 `dOps` and MKV
  CodecPrivate Opus models moved into `opus-codec-entry.ts`; the MP4/MKV
  models keep only metadata and types. `mkv-model.ts` may still import
  the tiny VP9 frame-tag peek (`peek.ts`/`superframe.ts`) because the
  container needs it at parse time, but the decoder proper stays out.
- **The registry may be async.** `FormatPlugin<Decoded>` defaults to
  `LoadedFileModel`; a lazy format is `FormatPlugin<Promise<…>>`.
  `fileStore.loadBytes` handles both, returns a Promise, and uses a
  generation token so a slow chunk cannot land on a newer file. Sync
  formats still finish their state synchronously before returning.
- **The UI is lazy too.** `lazyPanel(() => import(...))` (never a bare
  `defineAsyncComponent`) wraps every codec-specific panel/sidebar in
  `WorkbenchView`, `EcPanel`, and `ImagePanel`, and supplies the visible
  chunk-load error/reload state. Overview may keep a codec's tiny
  metadata helper (Opus's `config.ts` TOC table, VP9's `names.ts`) —
  never its decoder. Splitting names from tables is what keeps the
  initial bundle free of the 53 KB VP9 constants module.
- **One decoder file + one UI file per codec.** `vite.config.ts` uses
  `manualChunks` only to CONSOLIDATE the lazy modules:
  `opus-decoder`/`opus-ui`, `vp9-decoder`/`vp9-ui`,
  `av1-decoder`/`av1-ui`. The core set is computed from the
  registry/store roots' STATIC import graph (`getModuleInfo`), so a
  shared module cannot be absorbed into a codec chunk;
  Workbench-only panel helpers go to `workbench-shared`. The tiny
  shared metadata (Opus's `config.ts`, VP9's `names.ts`, AV1's
  `config.ts`/`obu.ts`/`peek.ts`/`sequence-header.ts`/`field-names.ts`/
  `labels.ts`) rides in core so each codec is exactly two files; AV1's
  `display.ts` (YUV→RGBA) is a UI-chunk helper, not decoder work. VP9's
  `peek.ts`/`superframe.ts` stay core because the MKV parser needs
  them at container-decode time.
- **Track opens that may need a codec are async and token-guarded.**
  `openMkvAudioTrack`/`openMp4AudioTrack` await the Opus chunk; VP9
  sample opens and `decodeVp9FrameAt` await the VP9 chunk; AV1 sample
  opens await the AV1 chunk. A stale load/open checks
  `audioTrackOpenToken` (and, for AV1, `av1DecodeToken` plus the
  loaded-bytes identity) before touching the scope.
- **`npm run check:chunks` is the proof.** It builds with a manifest +
  sourcemaps, walks STATIC imports from the loader/workbench, and fails
  if a decoder or codec UI module appears there, if a codec's modules
  are not exactly one decoder + one UI chunk, or if those chunks do
  not contain the expected modules. Run it after touching a codec
  boundary.

---

## 6. Format epics — how a new format/stage is built

1. **S1 Container:** parse the framing, byte-exact extraction, the sidebar
   tree, field steps. Oracle: container-tool dumps (ffprobe, unzip -l, …).
2. **S2 Headers/parameter sets:** the format's global state, verified
   field-by-field against the reference.
3. **S3 Entropy + core walk:** the bit reader, tables (GENERATED from spec
   or reference source — §3), one step per real decision. Oracle: the
   reference decoder's trace (JM trace files, instrumented libopus).
4. **S4 Reconstruction:** pixels/samples byte-exact. Two oracles where a
   loop filter exists: pre-filter (`-skip_loop_filter all` style) and the
   full decode.
5. **S5+ UI depth + epilogue:** the Image/Audio tab, codes tab, residual
   views — the WebP treatment.
6. Update: README's format table, `samples.ts` + `scripts/generate-samples.mjs`
   (frozen samples), corpus script, unit + component + e2e tests, the
   step-audit test picks new step types up automatically.

**Oracles (committed vs dev-time):** ffmpeg (including AAC PCM and APNG
composited frames), node zlib, Python zipfile/PIL (the APNG default-image
and raw-frame oracle), the zstd/xz/flac/bzip2/lz4 CLIs, cwebp/anim_dump,
minimp3, FAAC (feature-specific AAC encodes), libopus (instrumented
clone) are the committed oracles (corpus scripts use them). Pillow's
APNG alpha-over is NOT the W3C non-premultiplied formula (it pastes with
an RGBA mask), so ffmpeg is the APNG compositor oracle and Pillow is
secondary for the IDAT/default image. FAAD2 is the secondary AAC oracle. AAC tables are GENERATED from
FFmpeg's source (`scripts/gen-aac-tables.py`), never transcribed. JM 19.0 (reference H.264 decoder) is DEV-TIME for AVC — its traces
are regenerated under `.corpus/` or /tmp when needed; the spec markdown
lives at a path negotiated per session (`h264-spec/`), not in the repo.

### Recorded design decisions (format-specific)

Durable user-decided design choices a new stage must respect. When a new
decision like these is made, append it here AND tell the user (§1.8).

- **AV1 is its own model and its own arithmetic decoder:** the MI grid is
4×4 units, superblocks can be 128×128, and there are eight reference
slots and seven reference types — never reuse VP9's 8×8-MI model.
`config.ts`, `obu.ts`, `peek.ts`, `sequence-header.ts` (container
metadata) and `field-names.ts` (the step log's display vocabulary)
are core-safe; the decoder, CDF tables and UI live behind the
`lazy-codecs.ts` boundary. CDFs are stored in libaom's ICDF
representation (the last real entry is zero, one extra slot is the
adaptation count) and the arithmetic decoder must preserve libaom's
exact normalization and update rate. Default CDFs, scan orders, quant
tables, transform tables, inverse transforms, wedge/inter-intra masks
and the MV-projection multiplier are GENERATED from the pinned libaom
source (`scripts/gen-av1-tables.py`,
`scripts/gen-av1-inv-transforms.py`), never hand-transcribed. Full CDF
traces are re-derived on demand for the EC view rather than stored per
step (the step-log diet). The decoder now covers the profile-0 8-bit
4:2:0 and profile-1 8-bit 4:4:4 tool set real files use, byte-exact
against aomdec:
  - Profile 1 is High 4:4:4, not a label to enable on a 4:2:0 stream:
    sequence parsing forces 4:4:4, and validation requires profile 0 =
    4:2:0 / profile 1 = 4:4:4 (profile 2, 4:2:2, monochrome, 10/12-bit
    and HDR stay named rejections). Plane geometry, entropy origins and
    context grids, loop-filter/CDEF/restoration unit sizes, CFL
    sampling, palette, intra/inter prediction, IBC and the UI plane
    views are subsampling-parameterized (4:2:0 and 4:4:4). The
    intra-edge chroma neighbour rule only applies its sub-2-MI
    adjustment when the corresponding subsampling bit is set — in
    4:4:4 every MI owns chroma, so MI row/column 1 has a real
    above/left neighbour. Super-resolution and film grain are
    subsampling-parameterized too: the normative upscale and the grain
    template/overlap geometry use the sequence's chroma subsampling
    (chroma subblock = 32 >> ss, chroma block pads scale with
    2 >> ss, and the display output is cropped back to visible chroma).
    Odd-size and superres+grain 4:4:4 fixtures are byte-exact against
    aomdec. MC_IDENTITY is displayed as full-range GBR (G=Y, B=Cb, R=Cr),
    never as YUV.
  - Monochrome is an INTERNAL AVIF auxiliary-alpha path only:
    `isChromaRef` returns false for `numPlanes === 1`, so chroma syntax
    and plane loops stop after luma; `delta_lf_multi` reads two values
    (Y vertical/horizontal) rather than four; standalone monochrome
    remains a named rejection.
  - Post filters, in pipeline order: delta-Q/delta-LF, deblocking,
    CDEF, loop restoration (Wiener and SGRPROJ; restoration type values
    are remapped 0=none, 1=switchable, 2=wiener, 3=SGRPROJ), filter-intra
    and intra-edge filtering. CDEF's enable gate tests the first PACKED
    strength entry (primary * CDEF_SEC_STRENGTHS + secondary), so a
    non-zero secondary in the sole entry runs CDEF even with a zero
    primary, and `cdef_bits > 0` enables it. SGRPROJ's intermediate
    `p * s` is uint32_t in libaom: wrap it with `>>> 0` and shift
    LOGICALLY; a signed 32-bit shift turns high-variance products into
    a negative table index. Deblock levels also apply the reference/mode
    deltas when the base level is zero — an early `base === 0` return
    skipped intra edges' `ref_deltas[0]` and left them unfiltered.
  - Inter: single and compound references, skip mode, DRL, switchable
    interpolation, compound average/distance-weighted/wedge/diff-weighted
    masks, inter-intra (including wedge), local and global warped motion,
    OBMC, reference-frame motion vectors, translation/ROTZOOM/AFFINE
    global motion, TX_MODE_SELECT, non-DCT transforms, sub-8×8 and
    rectangular partitions, and chroma prediction from neighbouring luma
    MVs. A plane only uses warp when its own block is at least 8×8
    (`av1_init_warp_params`); chroma of 32×8/8×32 blocks stays
    translational.
  - Intra block copy is a current-frame prediction mode, not a reference:
    `allow_intrabc` forces loop filter, CDEF and restoration off, and an
    IBC block reads the `intrabc` flag plus a full-pel DV. The DV predictor
    uses the INTRA_FRAME MV stack and `av1_find_ref_dv`'s wavefront
    fallback, while the DV difference reads the SEPARATE adaptive `ndvc`
    context (never the ordinary `nmv` state). `av1_is_dv_valid` enforces
    the 256-pixel wavefront/tile bounds before reconstruction. Prediction
    copies from the current plane (luma integer; chroma can be half-pel
    through the 2-tap IBC bilinear phases), and the residual path is the
    inter one. 4x4 inter/IBC blocks read no vartx symbol but MUST still
    update txfm contexts — skipping that left stale contexts that changed
    a later vartx CDF and desynchronized the frame.
  - Palette prediction is screen-content intra prediction: `paletteY`/
    `paletteUv` hold sizes (0 or 2..8), colors are read from the sorted
    above/left cache plus transmitted deltas, and the index map is decoded
    in the wavefront order before transform-size/residual syntax. The map
    is shared by U/V, and reconstruction indexes the per-block map with
    the TU's block-local offset. Filter-intra is only read when the luma
    palette is absent, and palette tokens are read before tx size.
  - Motion-field state: references carry order hints, saved per-8×8
    motion fields and global-motion parameters. Saved MVs follow
    `av1_copy_frame_mvs` — every coded block (including an intra block)
    clears its cells, then the last usable reference wins — and
    projection uses libaom's `MFMV_STACK_SIZE = 3`. Motion-mode syntax
    is gated by `is_motion_mode_switchable` and
    `motion_mode_allowed`: the overlappable-neighbour scan steps over a
    4-pixel neighbour's chroma pair (libaom's OBMC representative), and
    non-translational global-MV blocks read no motion mode.
  - `set_inter_tx_size` fills the whole split region at the finest TU
    resolution (an 8×8 split to 4×4 writes all four cells); recursive
    reconstruction stops at the selected size.
  - Segmentation state follows libaom's PRIMARY REFERENCE buffer, not
    the previous frame in decode order: when the header does not update
    the data, `segfeatures_copy` copies that reference's feature matrix,
    and temporal segment-map prediction uses its map at matching MI
    dimensions. `seg_id_pre_skip` moves segment-id syntax before the
    skip flag; ALT_Q feeds the per-segment qindex (and therefore lossless
    detection), ALT_LF feeds the deblock level, REF_FRAME/SKIP/GLOBALMV
    feed inter mode info. The segment map has its own categorical palette
    in the Macroblocks/Image overlays — never the reference tints.
  - Quantization matrices are generated from libaom's `iwt_matrix_ref`
    into `av1IwtMatrixRef` and applied only to 2D transforms, non-lossless
    segments and qmatrix levels below 15; 1D/identity transforms use the
    flat dequantizer (IDTX is enum 9, not 7). Lossless segments force
    TX_4X4/DCT_DCT and the reversible WHT inverse, disable CfL except for
    4×4 chroma partitions, and use the lossless chroma TX-size rule.
  - Multi-tile frames keep per-tile CDF/entropy/above-context state over
    shared frame planes, segment map, block list and restoration units;
    `context_update_tile_id` supplies the final frame CDF, and a tile's
    above/left availability is TILE-relative (`up_available`/
    `left_available`), not frame-relative. Separate OBU_FRAME_HEADER +
    OBU_TILE_GROUP payloads are paired in stream order (flushed before
    the next frame header), with the same replay path as OBU_FRAME.
  - Super-resolution keeps the coded width (`frameWidth`) and the
    upscaled width (`upscaledWidth`) distinct. Reconstruction is MI-8
    aligned, then loop filter → CDEF → normative 8-tap horizontal upscale
    → loop restoration (libaom's order, restoration on the UPSCALED
    picture with deblocked boundary rows upscaled by the same normative
    filter). Inter prediction uses Q14 reference scale factors from the
    upscaled reference to the coded frame, and a scaled reference forces
    libaom's binary motion-mode syntax and disables warp. References are
    stored at upscaled size, but motion-field projection compares the
    CODED MI dimensions saved with the reference, not its display size.
    The final superres upscale reads the aligned reconstruction padding
    (visible-only CDEF/loop-filter bounds left a right-column mismatch);
    the UI stage planes use the visible-crop variant.
  - Film grain is parsed as frame metadata and synthesized only for
    DISPLAY: the reference picture stays clean, so inter prediction never
    sees grain. `film-grain-params.ts` is core-safe; the decoder chunk's
    `film-grain.ts` ports libaom's LFSR, AR templates, scaling LUTs and
    overlap blending for 8-bit 4:2:0, with the Gaussian sequence
    GENERATED by `gen-av1-tables.py`. Odd visible dimensions are extended
    to the even grain canvas exactly like `extend_even` and cropped back;
    the generated corpus includes odd-size and superres+grain fixtures.
  - Intra block copy has no reference slot, so its Motion "reference
    landing" is the current frame's own pre-filter reconstruction, never
    an empty reference slot. The rectangle is the block origin + DV/8
    (scaled into display space when superres is active) and the caption
    names the DV. The reference thumbnails stay reference-only; IBC's
    landing uses the same canvas/paint path with a distinct IBC tint.
  - A container sample is a temporal unit that may hold several coded
    frame OBUs and show-existing display events, decoded in order; the
    last display event wins. `show_existing_frame` is a display event,
    not a coded picture: the state tracks each reference slot's source
    sample and the coded-frame ordinal within that temporal unit, and
    the target re-decodes that exact frame's model (with its steps,
    followed by an `av1:show-existing` step) instead of inventing an
    inter frame. An empty slot or an
    unknown source is a named rejection. The container peek walks
    EVERY frame OBU in the temporal unit: the sample's frame type comes
    from its first coded picture, while the display facts (shown at
    all, show-existing badge and slot) come from the LAST display
    event, so a coded picture followed by show-existing is labelled as
    the reference display it actually presents. Opening a temporal unit
    with no display event at all still previews its last coded picture;
    a hidden frame never replaces an earlier real display.
The UI stage is the full VP9-style video treatment: `av1-codec-entry.ts`
builds an `Av1VideoSampleModel` (tight visible Y/U/V planes, sequence
color metadata, blocks with pixel geometry + mode-step indices, steps)
and `openAv1SampleAt` loads the chunk lazily. UI opens pass
`captureUi`, which adds the pre-filter/deblocked/CDEF/prediction stage
planes, pre-refresh reference snapshots and coefficient token steps;
the ordinary sequential/oracle path stays lean. Stage capture must keep
the source coordinate space straight: intra prediction is a block-local
buffer (clipped local x/y), while inter prediction is the reconstructed
full plane at the block's absolute plane x/y — reading it with local
rows/left-edge x made every later inter block sample the frame's
top-left and poisoned the residual view; a skip inter block's captured
prediction equals its pre-filter reconstruction (zero residual). Temporal
units are
combined timelines: every coded frame is a member with its own step
range and block indices, the last display event supplies the top-level
picture, and show-existing resolves to its exact source model plus the
`av1:show-existing` step. `av1/model.ts` owns `offsetAv1SampleModel`,
`av1ModelForStep` and `resolveAv1PanelFrame` (the VP9 member-pin
pattern, with AV1's temporal-unit semantics). The sample scope replaces
the container timeline and fails unsupported samples with the
decoder's named error in the sidebar. MP4 and MKV sidebars share the
AV1 track/sample selection, the global `ScopeTrail` pops the scope,
and `av1:symbol` steps carry a stable index into the core
`AV1_SYMBOL_FIELDS` table (never per-sample numeric field ids, and
never a decoder-chunk import from the step inspector).
The Image tab is the VP9 layout with AV1 pipeline stages (final,
CDEF, deblocked, reconstruction, prediction, residual, Y/Cb/Cr), with
the buttons reading right-to-left in pipeline order (reconstruction →
deblocked → CDEF → final, final leftmost),
reference-type chips in the shared AV1 reference tint (slot + source
sample, ▸ opens the source decode), temporal member chips, the
macroblock-map column (mode/
partition/skip/tx/ref/motion/compound views + motion vectors with
literal opacity), residual error/raw auto-gain, raw-sample hover and
pixel-click jumps. Macroblocks paints the 4×4-MI partition/mode map;
DCT shows per-block quant cards, token-driven TU coefficient grids in
natural scan order and the prediction → residual → reconstruction →
deblocked → CDEF → final pipeline; EC is the two-subtimeline arithmetic
view with full CDF rows re-derived on demand by a syntax-only replay
that skips prediction/post-filters and stops at the scope's end
(`av1/ec-replay.ts`); Motion has the reference
map in the same tints, sample-cell derivation (including the exact
8-tap interpolation trace), reference landing and thumbnails; a
`skip tint` switch (off by default) controls whether skipped blocks
are dimmed, so reference colors stay readable; Playback decodes a manual
window in ONE state walk (`decodeAv1TrackRangeAsync`), with hidden
dependencies decoded silently and only real display events becoming
thumbnails. Sample opens use the same async state walk with
`av1DecodeProgress` (done/total/sampleIndex/token): dependent frames
decode with a visible banner and a newer open cancels the stale one.
The reference palette is shared and distinct: last amber, last2 red,
last3 lime, golden sky, bwdref violet, altref2 teal, altref pink. The track chip names the profile/bit-depth and the decoded
tool set, so a clickable AV1 row never claims more than the decoder
handles.
AV1 sample labels use the other video formats' compact row badges:
key/intra-only are `I` (only a key frame gets the sky keyframe
border — the AVC IDR/non-IDR distinction), inter/switch are `P`,
and `show_existing_frame` is a distinct violet `ref N` badge. The
summary and tooltip keep the exact AV1 categories (`key`,
`intra-only`, `inter`, `switch`, `show-existing`); AV1 has no B
frame type, so no B badge is invented. `av1/labels.ts` is the
core-safe helper shared by both sidebars and the virtualized MP4
sample list. A show-existing sample is a DISPLAY EVENT, not a
coded frame: its OBU_FRAME_HEADER can be three bytes (header + a
one-byte payload: show_existing_frame=1, frame_to_show_map_idx=N),
and it displays the referenced slot's picture — never an "inter" row
or a generic tile-group error. Film grain, multi-tile, super-res,
segmentation, quantization matrices, lossless/WHT, separate tile-group
OBUs and scaled references are now decoded and covered by generated
fixtures. Profiles 1–2, scalability, monochrome and
HDR/BT.2020/high-bit-depth variants remain NAMED rejections, never
silent fallbacks.

- **AV1 size legends are geometric, not enum order:** the bitstream's
  `bsize`/`tx_size` enum order is syntax order (extended block sizes
  follow 128×128, and 64×16 follows 16×64), not a visual ordering. The
  Macroblocks/Image-overlay legends sort sizes by area then width and
  assign a monotonic blue→green→orange ramp in that order; the map
  colors use the same rank lookup, so a legend swatch always matches
  its blocks. Transform types keep a separate categorical palette.

- **AVIF is an item graph, not a movie:** still AVIF reuses the AV1
  decoder but never the track/sample model. `src/lib/avif/avif-container.ts`
  parses `pitm`/`iloc`/`iinf`/`infe`/`iref`/`iprp`/`ipco`/`ipma` in the
  shared ISO-BMFF walker's item mode, and `avif-model.ts` resolves item
  extents, properties and references. `decodeAv1Item` (the codec entry)
  requires exactly one in-band sequence header and one coded still frame,
  starts from fresh decoder state per item, and maps multi-extent item
  bytes back to real file bit ranges (the step log never treats
  concatenated extents as physically contiguous). `ispe` is checked
  against the decoded post-superres dimensions; AVIF does not use
  `render_width`/`render_height` for its canvas.
  - A single `av01` item is a normal AV1 picture, not a composite: it
    opens directly in `Av1ImagePanel` with the full pipeline controls.
    `AvifImagePanel` is reserved for real grids (more than one tile),
    where "composite" means the YUV canvas assembled from the `dimg`
    tiles and `tile decode` opens one tile's AV1 pipeline. Opening an
    item lands on its final decode step so the picture is visible
    immediately; scrubbing backward still walks the real decode. Grid items
    are containers, not synthetic AV1 frames: each tile decodes
    independently and the composite is assembled in YUV with
    right/bottom cropping at the grid `ispe`. The combined timeline
    carries per-tile member ranges, and Macroblocks/DCT/EC resolve the
    tile under the cursor. Tile rows stay checkerboard until their
    steps are reached, and the reveal map uses each `av1:row` step's
    `sbSize` (64 or 128 pixels) — never a hardcoded 4-pixel row, which
    left 128×128-superblock pictures blank at timeline 0.
  - Still color items and grids may be 8-bit 4:2:0 or 4:4:4; 4:4:4
    grid composition uses full-resolution chroma and may place tiles at
    odd origins (only subsampled chroma has the even-origin rule).
    Alpha auxiliary still images, grids and `avis` tracks decode through
    the internal monochrome AV1 path and composite with the color
    picture; their alpha planes are byte-exact against libavif. A `prem`
    reference means the coded RGB is premultiplied, so `applyAlphaPlane`
    unpremultiplies AFTER the YUV→RGB conversion (never a Y-plane
    multiply), and `a === 0` has no recoverable color. Alpha `colr` is
    ignored. Standalone monochrome, per-tile alpha, `clap`,
    `a1op`/`lsel`, HDR/BT.2020 and high-bit-depth items are NAMED
    rejections; an alpha-bearing file must never silently display
    opaque color. ICC profiles are reported as present but not
    color-managed. `irot`/`imir` are display-only transforms applied
    after composition in association order; hover/pixel jumps map back
    to coded coordinates.
  - `avis` is a `pict` track, not a movie: `av1VideoTracks` includes
    the AVIF `pict` track (never the `auxv` alpha track), still-item
    and sequence scopes are mutually exclusive, the AVIF sidebar has a
    sequence track/frame list, and the Playback tab reuses the AV1
    range decoder. `tref/auxl` + `auxi` are parsed so an alpha
    auxiliary track is linked to its color track and decoded as a
    monochrome matte (`hasAlpha`/`alphaTrackId`), never silently dropped.
    Straight and `prem`-referenced premultiplied alpha are supported.
    AVIF playback
    timing converts track ticks to milliseconds (512 ticks at
    15360 Hz = 33.33 ms; 1 tick at 2 Hz = 500 ms). Show-existing
    source models are rebuilt from the reference slot's saved
    pre-state in ONE frame decode: `av1RangeModels` keeps a record for
    each live slot (pruned to the current slots) instead of rewalking
    from the seed for every event, so a 445-frame avis playback is one
    state walk, not O(samples × distance). Playback passes
    `retain=false` so the range decoder does not keep a second copy of
    every frame/step log. The AVIF parser/model/sidebar are core, the
    AV1 decoder and AVIF image panel stay lazy, and
    `npm run check:chunks` proves the boundary.
- **Picture-kind labels (I/P/B) come from a 24-byte peek, never a header
  parse:** `peekSliceType` (nal.ts) walks a sample's length prefixes past
  in-band SPS/PPS to the first slice NAL and reads two ue(v)s
  (first_mb_in_slice, slice_type — they need no parameter sets), costing
  microseconds per sample; `Mp4Sample.sliceKind` labels the whole track at
  container decode. The oracle is ffprobe's per-frame `pict_type` joined
  through the decode-order packet list — the sample table is DECODE order
  (stts), and the player's display order is the ctts composition order
  (see the S5 player decision below). The sidebar's sample list is
  therefore the sample-table order, a plain selector with NO auto chip
  (nothing but an explicit open moves the selection — the user's S5
  decision: the playing sample carries a tint, not a follow chip); the
  MP4 sidebar shares the letters and marks the open row AMBER (never
  keyframe blue — the old sky-on-sky made the open row and every I row
  indistinguishable). The video Image tabs have NO frame strip: they
  rendered every sample of the track into the one panel that repaints
  on every timeline step, so the sidebar is the single sample
  selector.
  The KEYFRAME highlight keys on the bitstream IDR (`peekIsIdr`, the first
  VCL NAL's type), NEVER on the container's stss: the sync table is a
  muxer's hint that can legitimately list a subset of the IDRs (a real
  file shipped every other IDR in stss and half its I rows lost the
  highlight); the tooltip names the disagreement ("an IDR the sync table
  does not list") instead of hiding it.

- **The S5 player is its own TAB, picture-level and manual (the
  user's decisions):** the Playback tab (`AvcPlaybackPanel`) exists as
  soon as the file has an AVC video track — NO sample needs to be open
  (the gate is `avcTrackPresent`, a file-level truth). It NEVER splices
  the timeline scope: a decode request warms a picture cache keyed by
  sample index (`ensureAvcPicture`, the lazy-closure machinery minus
  the step records), and playing shows those pictures on the tab's own
  canvas. The Image tab shows NO playback state at all (the first
  version was a player block there; the user moved it out — "takes
  too much space") — its canvas sources stay the open frame's decode
  and the pinned reference ONLY.
  - The DISPLAY order is the container's ctts composition order
    (`presentationOrder` on the track model). Read ctts offsets SIGNED
    regardless of the box version: v1 says signed in the spec, but v0
    boxes carrying negative bit patterns are all over the wild, and
    ffmpeg's demuxer sign-extends unconditionally — we match what
    players show (a real file's −1001 read unsigned shuffled the whole
    display order).
  - The decode window is a RANGE the user picks (start + length,
    display-frame numbering); the DEFAULT length fits a ~160 MiB
    picture budget (the player holds whole planes — a 720p frame is
    ~0.6 MiB). Decoding is chunked with a visible progress state, and a
    newer request supersedes an in-flight one; pictures survive opens
    and the shared cache's eviction cap (the player holds them by
    reference).
  - Playing shows each frame for its REAL duration (the composition-
    timestamp gap to the next display frame — variable frame rates play
    honestly), loops within the window, and the timer lives in the
    PANEL (leaving the tab stops it). The frame on the canvas shows
    for its own duration first — playing never jumps.
  - The THUMBNAIL GRID (the tab's reason to exist, per the user):
    one small rendered thumbnail per DECODED display frame (a
    downscaled compose WeakMap-cached per picture, the DPB-strip
    data-URL precedent), the display-frame number and the picture-kind
    letter in the strip's colors, the shown frame ringed. Clicking a
    thumbnail OPENS that frame's decode (the sidebar's video-samples
    behavior — the "jump") and SWITCHES to the Image tab, where the
    row-by-row decode walks. The scrubber stays for play-position
    control; the thumbnails are for choosing what to open.

- **Multi-slice pictures are the ER hunt's lesson set (slices are
  SELF-CONTAINED):** a picture made of several slice NALs (x264's
  `slices=4`) is the fixture class `multi-slice-cabac`/`-cavlc`, and
  every neighbor consumer has its own cross-slice rule — get one wrong
  and the desync shows as "the frame loads only to about a quarter" or
  a ±1 drift:
  - The CABAC walk starts at `first_mb_in_slice` (`walkCabacMbLayer`
    receives it; every slice used to decode from MB 0, stacking all
    slices onto the top rows).
  - CABAC contexts treat a cross-slice neighbour as UNAVAILABLE, and
    "unavailable" means the INTRA EDGE DEFAULT for the nnz/coded_block_flag
    lookups (coded for an intra current MB, empty for inter — ffmpeg's
    0x7CF top_cbp fill), never "present with zero coefficients".
  - CAVLC's nC derivation EXCLUDES a cross-slice neighbour from the
    average (§9.2.1.1 — one side alone stands; ffmpeg encodes this as the
    nnz-cache 64 sentinel: left+top ≥ 64 → no averaging). `readMbResiduals`
    takes `firstMb` for the membership test because a same-slice SKIP MB
    can be absent from the slice-local map while still being available
    with zero coefficients.
  - Intra prediction borrows NO samples across slices: a cross-slice
    neighbour is a picture EDGE (`Construction.sliceOf`), so an I_16x16 DC
    at a slice's first row predicts 128 — encoders really do use the
    "128 − 127 = 1" DC trick against exactly that.
  - The intra4x4/8x8 most-probable-mode derivation reads a cross-slice
    top as unavailable → MPM = DC (§8.3.1.1's both-contributions rule).
  - The P_Skip motion inference (§8.4.1.3.1): an UNAVAILABLE left or top
    — picture edge OR cross-slice — forces the skip MV to (0,0)
    (`predictMvSkip`'s zero-motion rule), NOT the median over the
    matching left; a real file's slice-boundary skips mispredicted every
    subsequent partition by 2 px through this.
  - The explicit-mvd MVP and the mvd magnitude contexts keep the
    cross-slice neighbours UNAVAILABLE (`fillMotionCaches`' sliceId
    check) — JM and ffmpeg agree on this; only the skip's zero-motion
    rule reads the unavailability as zero.
  The oracle note: the ER dev file is a multi-slice stream where ffmpeg
  and JM agree (both were compared); Magik_trik and krouzek are
  ffmpeg-vs-JM oracle splits (we match JM — byte-exact, pinned against
  JM's own decode), extending the phone-video lesson: ALWAYS run the
  three-way when a real file "diverges".

- **AVC timeline shape:** one hot `avc:cavlc` step per VLC read; the MB's
  own codes (mb_type, mode signals, CBP, qp) ride the `avc:mb` step as
  scrubbable code records; one `avc:row` step per MB row right after the
  row's last VLC code (the Image tab reveals rows with the cursor). CABAC
  reuses the same shape exactly: one hot `avc:cabac` step per residual
  READ (a coded_block_flag, one significant_coeff_flag, one
  last_significant_coeff_flag, or one coefficient's whole level
  magnitude+sign group — the per-READ granularity mirrors CAVLC, not
  per-bin), the MB's header codes on `avc:mb` with their bins (the
  engine trace) riding each code record. The EC view (interval bar,
  probability, renorm) lives INLINE in the codes tab — the user's
  decision: it changes per substep, so it sits with the substepper —
  and the ~460-context drifting grid is the Contexts tab (the
  LzmaModelPanel treatment).
- **AVC inter reading order follows ffmpeg exactly, never the spec's
  prose order:** per partition shape, ALL ref_idx reads first, THEN
  the mvd pairs; P_8x8 reads the four sub-mb refs then the
  sub-partition mvds; inter MBs read coded_block_pattern →
  transform_size_8x8_flag → mb_qp_delta. Both entropy modes walk
  inter: CABAC (S1/S2) and CAVLC (S3.5, `cavlc-inter.ts` — the
  structural mirror of `walkCabacMbLayer` over the SAME motion
  library; the reads are ue/se/me, the framing is CAVLC's own:
  `mb_skip_run` RUNS instead of per-MB skip flags, `ref_idx` is
  te(v) — ONE INVERTED BIT with exactly two references — and
  P_8x8ref0 reads no refs at all).
- **AVC ref lists are ffmpeg's insert-by-shift with DUPLICATE slots**
  (the same picture may occupy two list entries — x264's weighted
  duplicate); matching runs on raw frame numbers mod MaxFrameNum;
  empty tail slots pad with the newest picture. Consequently any
  "different reference" comparison (the deblock's bS 1 rule) compares
  PICTURE IDENTITY, not ref_idx — a per-slice slot→picture-identity
  map threads into the deblock. Chroma MC reads each partition's OWN
  reference (never partitions[0]'s for the whole MB).
- **AVC sample opening is random-access, and LAZY (the reference
  closure):** the sequence state is simulated HEADER-ONLY from the
  target's sync sample (0.2 ms a frame — the sim walks first-slice
  headers, tracking the DPB/POC/PicNum as metadata, cached and
  extended per segment), and only the pictures the target ACTUALLY
  references — recursively, exactly the buffer it was encoded
  against — decode silently (memoized in a capped picture cache; a
  cache miss just re-decodes). The closure is the target's
  DEPENDENCIES, never the target itself: a NON-REFERENCE target (B
  frames are typically nal_ref_idc 0) never enters the picture
  cache, and walking the closure from the target made the chunked
  pre-decode throw "produced no reference picture" — the first
  click of a far B frame failed while the SECOND worked only
  because the failed attempt had cached every dependency (the
  "closure" then collapsed to the target alone, under the sync
  threshold). A far click in a real video (whose P
  frames reference a dozen pictures — the ancestry of a mid-GOP
  frame can be a hundred pictures) runs CHUNKED with a visible
  progress state (never a synchronous freeze), and any newer click
  supersedes an in-flight open. Opening an IDR needs nothing (a
  clean random-access point). The old design decoded every
  predecessor forward — 350 ms a frame on 720p, minutes for a far
  click.
- **B-slice reconstruction precedents (the dev-sample B hunt):**
  the two-partition B mb_types (4..21) use the DIRECTIONAL MVPs
  exactly like P (16×8: top takes B on a ref match, bottom takes A;
  8×16: left takes A, right takes the diagonal C) — never a
  shape-blind median; a bipred sub-partition is ONE record
  (primary + l1 twin — two records over the same area paint twice
  and the second REPLACES instead of combining); a B_8x8's direct
  derivation may fill all four quadrants' CACHES (they feed the
  other subs' ref contexts) but only its DIRECT quadrants write the
  picture FIELD (the non-direct subs' records own their slots); the
  sequence state applies MMCO (§8.2.5.4) against the pre-current
  buffer with the CURRENT picture's PicNum as the difference base;
  the deblock's ref comparison uses ONE picture-identity space
  across BOTH lists (list 0's POC 84 and list 1's POC 92 are
  different references); and the bS<4 luma filter follows ffmpeg's
  exact order (p1/q1 corrections applied FIRST with the original
  p0/q0, each applied side incrementing tc, pix AT q0 — the p1 slot
  is base−stride, not base−2·stride).
- **Temporal direct + cache/QP precedents (the temporal hunt):**
  the mv_cache's not-yet-decoded slots keep the PREVIOUS MB's stale
  motion (never zero placeholders), the 8×8 sub-ref stage writes
  only the three NON-CORNER slots (the corner lands at the sub's
  own mvd turn — a later sub's C candidate lands on that corner),
  the colocated checks read the RSD representative rasters
  {0,3,12,15} (not the quadrant origins — a split colocated block
  carries different motion per half), and the per-MB QP
  accumulation wraps MODULO 52 (a +21 delta at QP 50 lands at 19 —
  never clamp).
- **`direct_8x8_inference_flag = 0` (the per-4×4 direct form):**
  the flag does NOT mean "split every direct MB into 4×4s". For
  B_Skip/B_Direct_16x16 the direct partition SHAPE follows the
  COLOCATED MB's type (ffmpeg's `pred_*_direct_motion`): a
  16×16/intra colocated MB gives ONE whole-MB vector from its
  top-left 4×4; a 16×8/8×16 colocated MB gives per-8×8 RSD
  representatives; only a colocated 8×8-or-smaller MB gives per-4×4
  motion. B_Direct_8x8's direct subblocks are the per-4×4 case.
  The reference is per 8×8 (ffmpeg's `ref_index[4*mb_xy + i8]`);
  only the MOTION varies per 4×4 — the per-4×4 `refIdx4`/`direct4`
  fields on MotionField exist so the direct/colocated paths can
  carry that distinction, while the existing neighbor ref context
  stays per 8×8. A missing colocated reference maps to slot 0
  (ffmpeg's `fill_colmap` memset default), never a throw. The
  fixture generator flips the SPS bit in a temporal-direct MP4
  (x264 always writes 1) and ffmpeg decodes the patched file as
  the oracle — all frames byte-exact, with real 4×4 direct
  partitions inside B_8x8 MBs.
- **The interpolation view derives chroma too:** the luma trace
  (`lumaInterpolationTrace`, the six-tap/average forms) has a
  chroma sibling, `chromaInterpolationTrace` (the 2×2 eighth-pel
  bilinear with real (8−f) weights and (Σ+32)>>6), pinned against
  `mcChromaBlock` for every phase on both planes; the Motion tab
  renders Cb and Cr tap grids beside the luma derivation. The
  old "not unfolded here yet" line is gone.

- **The MDCT overlap inspector is shared, on-demand, and honest about
  its domain:** AAC, MP3, Opus and Vorbis all mix the previous
  frame/packet's tail into the current output, and the Audio tab's
  `overlap` toggle opens the same `MdctOverlapInspector` for all four —
  previous tail (A), current head (B), and the mixed output (A+B), with
  bands for the left-context region and the genuine windowed-overlap
  region. The lanes are CONTRIBUTIONS (windowed A + windowed B = mixed
  exactly), not redrawings of raw waveform. Traces are computed on
  demand for the open frame/packet by replaying its decode — never
  stored as per-step arrays (the step-log diet):
  - AAC runs a second, saved-tail-free synthesis through the linear
    filterbank and subtracts it (previous = actual − current), so the
    decomposition is exact for long, short and transition windows.
    The waveform overlay OUTLINES the previous frame (amber) and the
    current frame (sky) — it never tints the scope (a long-to-long
    overlap spans the whole frame, and a fill would paint everything).
    A frame with no previous energy (the stream start) has no region
    bands in the inspector either.
  - MP3 has TWO explicit views. The PCM view runs the current-only
    IMDCT through the SAME polyphase QMF history and subtracts the
    integer PCM (previous + current = mixed exactly, and mixed IS the
    waveform). The IMDCT view shows ONE 18-sample subband at a time
    (32 × 18 per granule-channel; short blocks pack three 6-sample
    IMDCTs), auto-picking the first subband with energy — never 32
    subbands concatenated as if they were a time signal, which made
    both lanes look tail-masked and mostly flat. The QMF history is
    named in both views, never implied to be absent.
  - Opus CELT traces the 120-sample TDAC at 48 kHz and records the
    windowed contributions alongside the raw tail/head. Its waveform
    paints PER FRAME (CELT packets can carry several frames), matching
    AAC/MP3's per-synthesis-step progressive fill.
  - Vorbis uses the packet's ALREADY-WINDOWED IMDCT outputs directly:
    `vorbisOverlapSample` is the same helper the PCM mixer uses, so
    A + B is the exact float mix and int16(mixed) equals the packet's
    PCM (pinned across the corpus and a Matroska track). Region bands
    come from `vorbisWindow` SUPPORT, never sample magnitudes — a
    silent packet is still overlapped. Long/short transitions are
    asymmetric: long→short leaves a left-context region before the
    current short head starts (448 of 576 samples), short→long's
    previous tail only spans the 128-sample overlap; both are pinned
    with synthetic window tests through `vorbisOverlapRegion`. The
    trace re-decodes the selected packet plus ONE preceding audio
    packet on demand, so segment seeks keep the exact left overlap
    and no arrays enter the step log. The waveform outlines the
    previous/current packets only when they are present in the open
    segment, and the first packet's no-PCM priming role is stated
    instead of drawing an empty canvas.
  Non-adjacent Opus segment seeks start from a FRESH `CeltStreamState`
  (the old clone leaked the last decoded segment's overlap tail into
  the first packet, contradicting the `approximate` badge); adjacent
  segments still thread the previous exit state exactly, and the
  inspector shows the zero previous-tail lane on a fresh seek. AAC/MP3
  segment opens reconstruct their state silently, so their left overlap
  is exact — the inspector notes that instead of showing a false fresh
  badge.

- **The Motion tab's sub-block selection is a PIN, never a hover
  memory (the mid-read collapse):** the interpolation derivation
  follows the pinned sub-block (rows and chips pin, §4.1; auto
  previews the hover and defaults to the first sub-block with a
  prediction), the interpolation slot NEVER unmounts on an inter
  macroblock (a sub-block without a derivation — a DIRECT sub with
  LIST_NOT_USED, refIdx −1 — deactivates the slot with the §8.4.11.2
  note: the prediction is inferred as 128; the decoder's derivations
  currently never produce one, so the branch is pinned by a test that
  synthesizes the state), and the slot's body plus the four-row table
  minimum plus the intra branch's matching min-height keep the card's
  height constant across sub-block switches and inter↔intra scrubs.
  A probe walked every corpus frame plus the dev B clips: 714k
  partitions, every reference slot resolves — the reported collapse
  was purely the phase-0 copy form (three lines) losing the height of
  the tall 7×7-grid form the moment the hover left the row.
- **Reference pictures are Image-tab VIEWS, not sample opens (S4):**
  the ref-role chip row (`frame · L0 0 · POC 0 · L1 0 · POC 6 …`, the
  Motion tab's list colors, no auto chip) pins a reference picture as
  the Image tab's canvas WITHOUT leaving the step scope — the pin
  lives in the file store (`avcRefView`, cleared by every
  open/close/load) so the Motion tab's DPB thumbnails can set it and
  switch tabs (the plan's "clicking pins the ref in the Image tab").
  The row's gate is the TRACK (any inter sample), never the open
  frame: an I frame shows the "references nothing" note instead, so
  nothing below the row moves as the sidebar opens I vs P/B
  samples (§4.2).
  The shown picture is the DEBLOCKED final motion compensation reads,
  composed once per reference (WeakMap on the picture object). The
  view switcher AND the macroblock-map overlay column deactivate in a
  ref view (§4.2: a silently decoded reference has no pipeline stages
  and none of the open frame's modes); every row is present from step
  0 (the reveal walk belongs to the open frame); the hover readout
  gives the raw samples with an honest "no prediction math here". The
  ▸ segment on each chip opens the reference SAMPLE's own decode
  instead (the sidebar sample list's behavior — replaces the timeline
  scope).
  The VECTORS overlay is a VECTOR paint on PixelCanvas (the new
  `overlayPaint` hook: the ctx arrives translated/scaled into image
  units, constant-SCREEN strokes are lineWidth = w / zoom), drawn
  exactly like the Motion tab's map — batched paths per color,
  screen-sized arrowheads, the vectors flattened once per frame into
  typed arrays (§7), the tints one batched fill per kind at a third
  strength, bipred split left/right, skip dimmed, intra faint slate,
  an I frame's option deactivating. The first version BAKED the
  arrows into the pixel buffer like the mode overlays and the user
  rejected it ("it looks like shit") — the §6 hairline rule applies
  to PixelCanvas too, not just ZoomableCanvas: arrows and borders are
  canvas strokes, area fills are the only thing that may bake.
- **A ZoomableCanvas must FIT at a real size — but `v-show` is safe once
  fitted.** Mounting under `display:none` measures a zero-size container
  (`applyFit`), the fit lands on a broken viewport (stuck top-left,
  ignoring zoom/pan) — a canvas that mounts hidden stays `v-if`. A canvas
  that is VISIBLE at mount may switch with `v-show`: the ResizeObserver
  IGNORES zero-size observations (keeping the last non-zero fit, and
  repaint skips while hidden), so hide/show preserves the viewport — the
  Motion tab's vector map keeps its zoom across view switches this way
  (a `v-if` swap would remount and re-fit; the observer's old zero-size
  handling re-fit on every show, resetting the zoom too).
- **A tab whose content outgrows its column SCROLLS (fixed-height
  canvas), never squeezes the flex-1 canvas away.** The Motion tab's
  canvas collapsed to ~1px tall the moment the anatomy grew a
  partition table + the interpolation view: `flex-1` with `min-h-0`
  lets flex take EVERYTHING from the canvas when the fixed-height
  siblings exceed the panel. The pattern: the panel root becomes
  `overflow-y-auto`, the canvas sits in a `flex h-[45vh] min-h-[240px]`
  wrapper, everything below scrolls. (Capping the tall section with
  its own internal scroll instead starves the canvas on small
  viewports — measure, don't guess.)
- **ZoomableCanvas re-fits on GEOMETRY changes** (the PixelCanvas
  rule): its ResizeObserver refits when the container size changes
  and only repaints otherwise. The old repaint-only behavior kept
  the viewport fitted to a container that no longer existed — the
  Motion tab's anatomy table appearing below the canvas shrank it
  mid-walk, the map drew cropped, and clicks mapped through the
  stale fit onto the WRONG macroblock (an e2e pinned one MB and
  "unpinned" a different one).
- **ZoomableCanvas re-hit-tests hover after the VIEWPORT moves:**
  wheel zoom and drag-pan move the image under a stationary cursor,
  but pointermove fires only when the MOUSE moves — so a hover
  outline kept the pre-zoom macroblock (the VP8 Motion white-MB
  glitch). The canvas tracks the last pointer client position and
  re-emits `imageHover` through the CURRENT viewport after wheel,
  pan, fit/1:1/zoom buttons, and viewport changes; leaving the
  canvas clears it. Consumers get correct hover for free — never
  special-case it per panel. The CONSUMER must also repaint when
  its hover-derived selection changes: the VP8 Motion white MB
  outline moved only on zoom/pan because `selectedMb` changed but
  nothing called `zoomable.repaint()` (the e2e now compares canvas
  data URLs across a hover). Hover is a repaint trigger like the
  timeline, not just a data update.
- **`putImageData` IGNORES the canvas transform** — it writes
  device pixels at the given (x,y) regardless of zoom/pan, so a
  pannable picture drawn with it is stuck top-left (the reference
  landing canvas shipped exactly that bug). Pictures that must
  pan/zoom go through an offscreen canvas + `drawImage` (which
  respects the transform). Related: anything hairline-ish (borders,
  arrows) must be VECTOR overlays with constant SCREEN width
  (image units / zoom), never baked into the bitmap — a baked
  hairline antialiases into a dark seam the moment the map
  rescales; batch them into one path per color (the pixel-grid
  precedent — the canvas tessellates a batched path in C). This
  binds PixelCanvas too, not just ZoomableCanvas: its optional
  `overlayPaint` prop (ctx translated/scaled into image units)
  exists so a panel can stroke over the picture per frame — the
  AVC vectors overlay first shipped baked and the user rejected it
  outright. AREA fills may bake (the mode overlays do); strokes
  may not.

- **The container revolution (the multi-track containers):** MP4 and
  MKV/WebM present ALL their tracks with codec capability chips
  (`src/formats/media-codecs.ts`: `CODEC_INFO`, `MediaCodec` — label,
  kind, `supported`, an honest `note`; the MP4 fourcc and MKV CodecID
  mappers live there, unmapped ids go through `unknownCodec(id)`,
  named, never guessed). The sidebar is TRACK-FIRST (tracks, then the
  selected track's samples) and the `ScopeTrail.vue` bar above the tab
  area is the ONE breadcrumb (`file › track › sample`) — clicking an
  earlier crumb pops every later scope; per-sidebar back buttons are
  gone from the container flows.
  - **Track-aware decode:** every mp4-model AVC function takes an
    optional track (`AvcTrackLike` — the structural shape both
    containers satisfy: an `avcC?` config record + a sample table);
    sequence/sim caches key on the TRACK object (two AVC tracks must
    never share sequence state — the WeakMaps key `object` now).
  - **An inner format scope presents as that format** (the zip-inner
    pattern): an MKV Opus track's `mkvOpusModel` builds a REAL
    `OpusFileModel` — the CodecPrivate IS an OpusHead (`parseOpusHeadInfo`,
    LITTLE-endian per RFC 7845), the packets are the track's blocks at
    their file byte ranges, `openOpusPacket` machinery unchanged. The
    scope's kind drives the tabs (`isOpus`/`isFlac` read the SCOPE
    model); `totalSamples` is a TOC-only estimate (exact, no decode),
    NOT 0. `activeMediaTrackScope` + `activeMkvAudioTrackIndex` (its
    own index space — `activeAvcTrackIndex` counts the VIDEO tracks)
    live in the store; opening one track's scope drops any other's.
  - **MKV clocks are milliseconds already** — the model normalizes
    timestamps (cluster timecode + block rel × TimestampScale) so the
    UI reads one clock; mp4 panels branch on `'timescale' in track`.
    Block relative timecodes are int16 SIGNED (a B frame composes
    before its cluster). ffprobe's `-show_packets` is the sample-table
    oracle (pos = the BLOCK payload start; the frames sit
    `3 + trackVintLen` bytes later; the demuxer shifts Opus pts back
    by the CodecDelay — the constant offset IS that shift).
  - **EBML grammar (the lessons):** a vint's length is the count of
    LEADING ZEROS of the first byte + 1 (0xff is the 1-byte all-ones
    form, NOT an 8-byte marker — the canonical 8-byte unknown size is
    `01 ff ff ff ff ff ff ff`); an 8-byte size vint with a real value
    once read as "unknown" and swallowed the whole Segment (the
    unknown check is now EVERY byte being 0xff). EBML lacing sizes 2+
    are SIGNED deltas (two's complement over the value bits), and all
    the size vints come BEFORE the packed frames. Real files pin the
    common shapes; synthetic hand-built EBML pins the exotic ones.
  - **Framing steps are element-level, one step per CLUSTER** — a
    real file carries tens of thousands of blocks and a step each
    would drown the timeline (the mp4 box-level precedent; the sample
    table is separate). `MkvElement.stepIndex` keys the sidebar tree's
    jumps; elements deeper than the walk get −1 and don't lie about it.
  - **A new file begins at the subfile selection — the memory-effect
    lesson:** `loadBytes` AND `reset()` reset EVERY per-file scope
    ref (`activeMediaTrackScope`, `activeMkvAudioTrackIndex`, the
    opus machinery (`opusDecode` is bound to ONE container — the
    `??=` reuse would decode new bytes against the old container's
    state), `avcOpenError`, `avcDecodeProgress`, `avcDecodeToken`).
    A stale scope once presented the NEXT file "as decoded": the
    scope model read the new MKV and returned the old file's opus
    model, and the stale track index lit the wrong row. The loader
    also resets the view store's tab — a tab chosen for one file
    must never resurrect for the next (`effectiveTab` hides an
    invisible tab, but a later matching scope would jump back).
  - **FLAC audio in both containers (the CodecPrivate gold, stage 3):**
    the registry already CLAIMED A_FLAC/fLaC decodable — the decode
    path now exists. The CodecPrivate IS the FLAC metadata blocks
    (the whole 'fLaC'+metadata prefix in ffmpeg's muxer, or the
    metadata alone): `'fLaC' + metadata + the frames` reconstructs a
    native stream (FLAC frames are independent — only the header
    must precede them), with the last metadata block's last-flag
    FORCED so the decoder never reads metadata into the frame bytes.
    The reconstruction COPIES the frames into one buffer (the
    decoder scans the stream; a lazy-range adapter is the
    refinement) — `activeMediaTrackBytes` carries it, the FLAC
    machinery (`openFlacSegmentAt`, `setFlacSegmentSize`, the
    AudioPanel, the FlacSidebar) reads the SCOPE model + the scope
    bytes. MP4 gets `Mp4Track.flacC` from the dfLa sub-box (version/
    flags skipped); the MP4 sidebar's audio row opens the scope
    through `openMp4AudioTrack` (with `openMp4FlacAudioTrack` kept as
    the FLAC-only entry point), and the trail/scope gates treat it
    like the MKV audio scope. The ORACLE is ffmpeg's raw s16le
    decode beside the corpus fixture — the scope's concatenated
    segments are byte-exact.
  - **MP3 and Opus audio in MP4 (the scope adapters):** `mp4a` is a
    CONTAINER, not a codec — the `esds` descriptor's
    objectTypeIndication (0x40/0x66–68 AAC, 0x69/0x6B MPEG audio)
    decides the chip, so MP3-in-MP4 is not labeled AAC (and `mp4v` is
    MPEG-4 Visual, not MPEG-2; `alac` is ALAC, not PCM). MP3 track
    frames are concatenated in decode order into a native stream —
    the frames are independent at the container level but the BIT
    RESERVOIR reaches backward into earlier frames, so the
    reconstruction must preserve those bytes; the existing segment
    decoder then serves the track unchanged (pinned byte-identical
    to the native source decode). Opus-in-MP4's `dOps` box is the
    OpusHead fields big-endian without the magic: byte-swap each
    field (plus the multistream mapping) into a native OpusHead and
    reuse `opusModelFromTrack` (the MKV CodecPrivate adapter). Opus
    output gain is APPLIED (Q7.8 dB, rounded/saturated) — it was
    displayed as applied while ignored — and mapping families 1/2
    are a NAMED rejection (never decoded as independent channels).
    The hybrid CELT→SILK redundancy decodes with the PREVIOUS CELT
    state, then the mode-change reset runs before the main frame
    (SILK→CELT resets before its redundant frame); a forced-mode
    libopus fixture exercises both directions.
  - **Container-hosted FLAC/MP3 scopes index their OWN source bytes
    and container steps (the bit-stream desync hunt):** the rebuilt
    native stream (`activeMediaTrackBytes`) is what FLAC/MP3 segment
    step anchors index, NOT the outer MKV/MP4 file. `timelineBytes` is
    the current scope's byte source (`flacScopeBytes`/`mp3ScopeBytes`,
    else the loaded `bytes`; zip inner steps are already rebased to
    the archive file and AAC/Opus/video steps keep real container
    offsets). Panels that display raw bytes (BitStreamPanel → BitStream
    + HexView) MUST read `timelineBytes`, never `bytes`. The scope's
    timeline is `[...scope.steps, ...segment.steps]` — the scope model's
    own metadata steps, never the hosting container's — so frame/block
    `stepStart` ranges line up; `scopeBlocks` exposes the active
    FLAC/MP3 segment's frames for container-hosted scopes just like
    direct files.
  - **Vorbis is LSB-first with stream-defined codebooks:** the setup
    header carries every codebook, floor, residue, mapping and mode;
    there is no static probability model and no EC/range coder (the
    entropy UI is the codebook tree/table, not the Opus/VP8 EC tab).
    Codebook codewords are assigned in ENTRY order with the `_make_words`
    marker/prune algorithm, not canonical length-sorted order; the
    packed lengths are stored minus one and type-1 VQ entries index the
    quantizer table by their base-`lookupValues` digits (libvorbis
    `_book_unquantize`), never the digit itself. Setup floors, residues
    and mappings are parsed as type-then-config LOOPS (not type arrays);
    mapping has a coupling flag before the coupling count, and a 2-bit
    reserved field. The packet bit reader is LSB-first and packet
    fragments map local bits back to file offsets.
    Ogg packet framing is shared (`src/lib/ogg/packets.ts`): packets
    spanning pages are assembled from payload fragments (page headers
    are not packet bytes), continuation flags and page sequence numbers
    are validated, a zero lacing value on a fresh page ends the packet
    at the previous page's data end, and the selected serial is explicit.
    A continued page with no open packet, or a page that fails to
    continue an open one, is a named framing error; the partial packet
    is kept for inspection instead of being dropped. Bit starts and
    EXCLUSIVE bit ends map separately (`oggPacketBitToFileBit` /
    `oggPacketBitToFileBitEnd`) so an end at a fragment boundary never
    includes the next page's header. Matroska Xiph lacing sizes are
    255-runs (a 300-byte frame is `ff 2d`, not one byte) through the
    shared `readXiphLacedSizes`, which also unpacks Vorbis CodecPrivate.
    MP4 object type 0xDD is labeled Vorbis/unsupported, never AAC.
    Vorbis codebooks are validated before use: zero-dimension/entry
    counts, the 24-bit size guard, unordered length-list bounds, VQ
    multiplicand bounds, the complete-tree Kraft check (with the
    single-entry length-1 extension), and the ordered final run at
    length 32. Setup cross-references (floor books, residue classbook
    and stage books, mapping time transforms) are checked after the
    codebook table exists.
    The Vorbis UI follows the MP3/AAC precedents, not the initial
    standalone-Setup layout: there is no "Setup" tab. Blocks & Codes
    copies `AacFrameDetail`: packet header/config, a "decoding now" stage
    label, a fixed code-table | stage-context row and the Huffman tree
    full width below. There is no manual codebook selector or auto
    button: `vorbisCodebookUseAt` follows the floor/residue read under
    the timeline, and raw floor posts/coupling/synthesis keep the last
    book visible but dimmed with the reason. Fixed table/tree slots and
    internal-only row scrolling keep step changes from moving the page
    (the old `scrollIntoView` behavior is deliberately not copied from
    AAC). The floor/residue/mapping/mode cards live only in the no-packet
    setup state. Comments live in Overview. The Spectrum tab keeps
    floor/residue/final modes but
    derives each from steps at or before the cursor via
    `vorbisSpectrumAt`: unknown bins are distinct from decoded zeroes,
    the current vector is amber, residue vectors are rebuilt from their
    codebook entry without storing per-step value arrays, coupling is
    applied only when reached, and the synthesis step supplies the exact
    final IMDCT input. The Audio tab uses the MP3/AAC three-mode
    waveform renderer (envelope/polyline/sample stems, full-height
    playhead, overview, follow playback) and the sidebar carries the
    MP3/AAC-style packet scrubber plus packets/segment selector. Its
    Audio tab's `overlap` toggle opens the shared three-lane inspector
    for the packet under the cursor, with the exact windowed tail/head
    contributions, block-size-aware region bands and previous/current
    packet outlines; the trace is re-derived on demand and never stored
    per step.
    Vorbis packet EOP is nominal after the mode/window header: floor
    EOP zeroes every channel and skips residue/coupling, residue EOP
    keeps the vectors decoded so far, and reserved packet types are
    ignored. Vorbis has no bit reservoir or cross-packet entropy state:
    a segment seek decodes only the preceding packet's windowed tail
    and is sample-exact; `warmVorbisTiming` builds the mode/blocksize
    table at load so a seek reads only its own packets plus that anchor.
    The first audio page's granule gives the initial PCM offset
    (libvorbis's `_initial_pcmoffset`, clamped at zero); total samples
    are the last granule minus that offset, and reserved packet types
    do not advance the PCM clock. PCM is replayed from
    `vorbis:synthesis` steps. The primary oracle is libvorbisfile via
    ctypes (ffmpeg's CLI does not honor granule trimming); ffmpeg's
    native decoder is a secondary cross-check.
    Matroska `A_VORBIS` has no granule: raw packet timing gives the
    decoded length, and the BlockGroup `DiscardPadding` element trims
    encoder delay/padding to the presented length. Never use the
    container Duration for this — it can be the video's length or a
    rounded millisecond value. The corpus fixture's MKV PCM is
    sample-for-sample identical to its native Ogg source. Page-spanning
    Opus audio packets decode through the same logical-packet model
    (`OpusPacketInfo.data` + packet-local frame offsets), with decoder
    steps remapped to the real file fragments. Opus audio packets are
    not allowed to decode page headers as payload; multiplexed Ogg is a
    named rejection.
  - **AAC-LC transport/config scope (the AAC epic):** AAC-LC is the
    only decoded audio object type; ADTS, MP4 `mp4a` and Matroska
    `A_AAC` share ONE `AacFileModel` over access units at their
    original file byte ranges (no container-only copy of the decoder).
    AudioSpecificConfig and ADTS config are STEPS with bit fields;
    the MP4 config comes from esds DecoderSpecificInfo and the MKV one
    from CodecPrivate, both anchored at their real file offsets. The
    MKV `A_AAC/...` aliases map to the same family. MP4's `elst` media
    time/duration becomes the model's presentation trim (encoder
    priming), so the scope's PCM is what the container presents, not
    the raw decode including priming; multiple media edit segments are
    a NAMED rejection (the trim would be discontinuous).
    ADTS handles ID3v2 prefixes, ID3v1/zero-padding tails, protected
    single/multi-block frames (position words are relative to the
    FIRST raw_data_block and sit before the header CRC), and resyncs
    with a named warning after a damaged frame instead of poisoning the
    valid prefix. FIL payloads are walked by extension length, so an
    SBR extension after dynamic-range info is still caught.
    HE-AAC/SBR, PS, Main/SSR/LTP, core-coder dependency and
    PCE-defined layouts are NAMED rejections — SBR is caught when FIL
    extension type 0xD/0xE appears rather than silently decoding an LC
    core that is not the signaled output. ADIF and LATM/LOAS are
    detected and named (never mislabeled as ADTS). CCE is rejected by
    name. AAC has NO MP3-style bit reservoir: ADTS buffer fullness is
    transport metadata, not `main_data_begin`.
    The Spectrum tab fills with the dequantized MDCT coefficients each
    spectral Huffman tuple wrote (not a PCM FFT); at the frame's
    synthesis step it switches to the exact post-PNS/stereo/pulse/TNS
    coefficient buffer the filterbank reads, with scalefactor-band
    shading, output/coded channel mapping, frame selectors, and the
    eight 128-slot short-window rows (960-sample frames use 120 lines
    per row — the reference's 128-stride layout). A scalefactor lane
    under the spectrum draws the per-band gain staircase (noise and
    intensity bands get distinct markers, never a fake dB value), and
    the audio playhead is a full-height amber cursor OVER the waveform
    (the old 8-pixel strip was not a cursor), mapped through zoom/pan
    with a dimmer decode-position marker.
    The Codes tab is the MP3-style STAGE view, not a static table
    dump: element, ICS/window groups, section band map, scalefactor
    Huffman tree/table + gain lane, spectral Huffman tree/table + mini
    spectrum, pulse, TNS, stereo and synthesis. AAC's spectral and
    scalefactor codebooks use the shared `HuffmanTree` with the current
    path and row highlighted (dense codebooks scroll horizontally at
    natural size), and the shared `HuffmanTableView` for the code table:
    default by code, switchable to symbol order, with the AAC meaning
    column mapping the codebook index to its vector/tuple (spectral) or
    scalefactor delta. A long window is LABELLED "long window" — its raw
    group index 0 is never shown as a mysterious column; short groups
    say `g1 · windows 4–7` (the raw index is not the explanation).
    The Codes stage is a two-column grid: row 1 holds the code table
    beside the spectrum/band map, and row 2 holds the Huffman tree
    spanning both columns — the table is never squeezed under the
    tree, and the tree gets the full width.
    The generated tables (scalefactor bands, all 11 spectral
    codebooks, TNS maps, pow43, channel layouts/orders) come from
    FFmpeg's source via `scripts/gen-aac-tables.py` and are
    spot-asserted in tests; the PCM oracle is ffmpeg, with FAAC's
    forced short/M-S/intensity/PNS/TNS encodes and FAAD2 as secondary
    references.
    **Segment seeks are O(1), anchored by the preceding frame:** AAC-LC
    has no backward bit reservoir, and the filterbank's saved overlap
    tail is written from the current frame's own IMDCT — decoding just
    `frameStart - 1` restores the exact filterbank/previous-window
    state. Never walk from frame 0 or chain cached end states to a
    segment: a prefix walk froze a 64 MB, 91k-frame ADTS file for ~73 s
    on a middle click (the tab was unusable). PNS's LCG is the one
    cross-frame generator the anchor cannot reconstruct; a seek seeds
    it fresh, marks the segment `seekPnsApproximate`, and BOTH the
    sidebar and Audio tab show an amber note (PNS-free streams stay
    byte-exact with the sequential decode). `decodeAacFrameOverlaps`
    uses the same segment anchor, so its mixed lane matches the
    segment's frame PCM exactly.
  - **Detection must not claim what it cannot decode:** AVIF/HEIF
    share MP4's `ftyp` but are item-based image formats — the MP4
    detector excludes the HEIF brand family (major + compatible
    brands) rather than showing a zero-track movie. The permissive
    LZMA probe (first byte ≤ 0xE0, byte 13 zero) excludes JP2/J2K,
    QOI, CAB, tar and ISO 9660 magic so a wrong decoder never opens
    an unsupported file. New formats add their magic/brand exclusion
    BEFORE relying on detectFormat.
  - **VP9 profile 0 is the full profile, not a keyframe subset (the VP9
  epic):** `src/lib/vp9/` is separate from VP8 — its model is a 64×64
  superblock partition tree over an 8×8 MI grid, eight reference slots
  and four frame contexts, never VP8's 16×16 macroblock types. The
  store state is `vp9`-prefixed (`activeVp9Sample*`, `vp9StateCache`,
  `vp9DecodeProgress`, `vp9RefView`) and the panels are VP9-specific.
  Generated tables/transforms (`scripts/gen-vp9-tables.py`,
  `gen-vp9-transforms.py`, pinned libvpx v1.17.0) are committed;
  normal builds never need the libvpx source. The corpus
  (`scripts/make-vp9-corpus.py`) covers keyframes, inter,
  frame-parallel-disabled adaptation, alt-ref superframes,
  `show_existing_frame`, an intra-only frame made visible through a
  show-existing reference, tiles, segmentation, lossless/WHT, odd
  sizes, dynamic reference scaling, profile-1/2 named rejection, and
  an edge-context/MV-probability regression fixture (partially visible
  bottom-row TUs plus a compressed-header NMV sign update).
  Correctness rules learned the hard way:
  - A sample may be a SUPERFRAME: the container's sample range splits
    into coded frames, the state threads through every member, and the
    timeline concatenates their steps with the member's block/token
    step indices shifted into the combined space. Every member keeps
    its OWN block/reference model plus a global step range
    (`vp9ModelForStep`), so scrubbing into a hidden alt-ref never
    borrows the visible member's blocks/panels; opening a sample
    starts at the displayed member's first step. `show_existing_frame`
    displays a reference slot without changing the reference map; a
    sample's `vp9ShowFrame` is true if ANY member displays. The
    container's `presentationOrder` is the samples with a display
    event (VP9 never reorders), not a timestamp sort.
  - The VP9 Image tab is the VP8 layout, not a custom one: a
    `reference` label + `frame` button + reference chips row, a
    right-aligned toolbar whose residual controls grow LEFT of the
    stable view chips, and a right-hand macroblock-map column
    (off/luma/chroma/segment/skip/motion vectors + opacity + fixed
    legend). The column and the overlay painter deactivate together
    on residual and reference views; vectors never paint over a reference
    picture. Superframe samples add the shared `Vp9MemberChips`
    `coded frame` row (Image, Macroblocks, and Motion — Motion puts it
    right-aligned in the block-summary row, Macroblocks below its
    header): an `AutoFollowChip` (auto follows the member under the
    cursor, the followed member outlined) plus one chip per coded
    member; the displayed member is labelled `frame`, hidden alt-refs
    `hidden`. The pin lives in `fileStore.vp9MemberPin` (cleared on
    every sample change) and every VP9 panel resolves it through
    `resolveVp9PanelFrame` (pinned member model + cursor clamped to that
    member's step range); auto is the only way back. The Image row
    reveal is derived from the real block/token steps (the last step of
    every block covering an 8-pixel row) because the VP9 walk never
    emits the defined `vp9:row` step — the old `?? 0` fallback made
    every row complete at step 0.
  - The VP9 prediction view reads already-RECONSTRUCTED neighbours
    from the padded pre-filter picture and writes the zero-residual
    prediction into a separate surface. Feeding the prediction back
    into the intra edge builder made I frames collapse toward flat
    gray; the DCT tab's calculation pipeline shares the same
    `vp9PipelineViewsFor` cache and identity (residual = pre-filter −
    prediction).
  - The VP9 Macroblocks tab has complete legends for every view
    (luma/chroma modes, segments, transform size/type, skip,
    references) from the shared `vp9/colors.ts`, and sub-8×8 leaves
    paint their four 4×4 luma modes; its shared superframe member row
    sits below the view header. The DCT tab is the VP8 layout with two
    VP9 refinements: the quant segment cards and the reconstructed
    block share a top grid (`grid-cols-[minmax(0,1fr)_auto]`, the
    reconstruction card visible even on skip), and the TU auto/pin
    selector drives the displayed transform unit — default view shows
    ONLY the followed TU's coefficient grid, and an `all planes` toggle
    restores the grouped Y/U/V wall. The TU row is one horizontally
    scrollable line, and the coefficient and pipeline sections are
    fixed-height slots (`h-[22rem]`) so TU switches, the toggle and
    async pipeline loading never shift the panel; the followed TU's
    pipeline is prediction → residual → reconstruction → loop-filtered.
    VP9 token steps carry the RAW coefficient token plus its dequant
    factor (the VP8 convention); the dequantized value is token ×
    dequant, with the 32×32 transform's extra ÷2, and the
    DCT/inspector derive it — the token step's `value` is never
    already dequantized. The Motion tab keeps the VP8
    anatomy/interpolation/reference-thumbnail treatment, arranged in a
    two-column grid: left column = anatomy (four sub-block vector
    buttons in a true 2×2 grid) then interpolation, right column =
    reference landing then thumbnails. The landing is ALWAYS visible;
    it shows real reference pictures with per-block/sub-block source
    rectangles, dimmed with the last landing for intra selections, and
    the VP9 8-tap interpolation trace is pinned against
    `predictInterBlock`.
  - Intra edge extension uses the CODED size aligned to 8
    (`y_width`/`y_height` in libvpx), not the visible crop and not the
    padded reconstruction surface — this fixed both odd-size frames
    and the bottom rows of resized frames. Reconstruction may write
    into the padded surface; the UI crops to the visible frame.
  - The token walk and reconstruction clip to the MI-aligned frame
    edge exactly like libvpx's `max_blocks_wide`/`max_blocks_high`:
    a TU wholly beyond the coded frame is not decoded, and a partially
    visible TU writes only the visible 4x4 cells of the entropy
    context (`get_ctx_shift`). Writing the full transform width (or
    decoding the full block) desynchronizes the bool decoder at the
    bottom/right edge — the `vp9-edge-mv` fixture is the regression.
  - Compressed-header NMV sign updates write the scalar
    `comp.sign`, never a temporary `[comp.sign]` array. The old
    temporary-array form updated a copy and left the frame context's
    sign probability stale; a later NEWMV then decoded a different
    residual and desynchronized the frame. The same `vp9-edge-mv`
    fixture pins this (frame 50 updates the sign probability).
  - Reference scaling follows libvpx's exact Q4 math: the reference
    pointer starts at the scaled containing-block origin, the MV is
    scaled, and `vp9_scale_mv` adds the Q4 phase of the LUMA block
    coordinate (even for chroma). The scaled convolution uses the
    reference step (`x_step_q4`/`y_step_q4`) and the clipped 8-bit
    horizontal intermediate. Dynamic resize is verified against
    vpxdec; ffmpeg's CLI auto-scales a changed stream to its initial
    dimensions, so it cannot be the resize oracle.
  - Intra-only frames use the keyframe partition probabilities
    (`frame_is_intra_only`), but only keyframes reset all four frame
    contexts; a `reset_frame_context` of 3 does the same for an
    intra-only frame. `cloneVp9FrameContext` must deep-clone (a
    shared reference once poisoned every context). The corpus's
    intra-only fixture re-headers a keyframe's own payload and makes
    the hidden frame visible through a `show_existing_frame` in a
    superframe; ffmpeg's CLI does not follow that dimension-changing
    show-existing, so vpxdec is its oracle (the same libvpx the
    fixture targets).
  - The token step's byte anchors are honest: one `beginEvent` per
    token event; the EC tab's token bools are NOT stored. They are
    re-derived by re-running the frame with bool recording enabled
    for only the selected block (`tokenBoolTarget`), cached per
    block, so hot frames never carry millions of bool records.
    The VP9 EC tab is the VP8/AVC TWO-SUBTIMELINE form with fixed
    slots: a header, the semantic value table (field / decoded value /
    actual BITS / meaning — the bits column is the real bool string
    from the row's recorded bools, or the token's re-derived event
    array, never `boolEnd − boolStart` which read `1` for every token),
    a fixed-height selected-value anatomy (token TU raster grid or
    block/partition card), and the flexible bit subtimeline (range
    strip, interval bar with chosen sub-interval, split/value markers,
    range math and renormalization bytes). Both subtimelines carry
    prev/next buttons and a `SubstepScrubber`; inferred zero-bool
    values keep the layout and show the explicit no-bools note.
  - Loop-filter masks and transforms are generated/verified against
    libvpx, not hand-transcribed; the loop filter runs on the padded
    surface and the visible crop is what the Image tab shows.

- **QuickTime `.mov` is MP4 with two layout differences, not a new
    decoder:** a `qt  `-branded `ftyp` already detects as MP4, and the
    AVC/AAC tracks decode through the same paths. Two QuickTime habits
    used to break the container model: `minf/hdlr` carries a DATA
    handler (`alis`, `url `) that overwrote the real media handler in
    `mdia/hdlr` (every track became unclickable, `videoTrack` was null
    and the Overview said "no AVC video track"), and version-1 sound
    sample entries add 16 bytes (version 2: 36) and wrap the codec
    config in a `wave` atom (the AAC `esds` was never found). The
    parser now passes the parent box type (only `mdia/hdlr` sets the
    handler) and walks AudioSampleEntry children through the
    versioned header and `wave` recursion, shared by esds/dOps/dfLa.
    The `.mov` extension is listed on the MP4 plugin and the sidebar
    labels the `qt  ` brand QuickTime. Legacy `moov`-first files
    without `ftyp`, and the `mebx` metadata tracks, stay unsupported
    by name. A generated ffmpeg `.mov` fixture (lavfi sources, never
    user media) lives in `.corpus/quicktime-corpus/` with an ffmpeg
    AAC PCM oracle; `tests/unit/quicktime.spec.ts` and
    `tests/e2e/quicktime.spec.ts` pin the handlers, the config, the
    AVC open and the AAC samples.

- **APNG is PNG with lazy frame scopes, not a new format:** `acTL`,
  `fcTL` and `fdAT` parse in the normal PNG chunk walk, and the IDAT
  image decodes once in the container steps. When the first fcTL
  precedes IDAT, IDAT IS animation frame 0 and its steps are reused
  (never duplicated); otherwise IDAT is a separate default-image role
  (the Image tab's `default image` chip, the sidebar's default row) and
  every animation frame is fdAT. fdAT frames decode lazily through the
  same zlib/DEFLATE/unfilter/Adam7 path, with a frame-start step and
  file-absolute bit anchors that skip each fdAT's sequence number; the
  frame cache is bounded like GIF's. The compositor implements W3C
  non-premultiplied source-over plus dispose none/background/previous
  and is verified byte-exact against ffmpeg (Pillow's APNG alpha-over
  uses an RGBA paste mask and is only the default-image oracle). The
  UI's pixel model is RGBA8, so 16-bit APNG frames are displayed with
  the same high-byte downsample as static PNG: source/none frames are
  exact, while partial-alpha 16-bit OVER is composited at 8-bit display
  precision and is not claimed as 16-bit-exact (ffmpeg itself rejects
  16-bit APNG blending). The Image tab (`ApngImagePanel`) follows the
  animated-image template:
  player, frame strip, canvas/raw-frame switch, progressive scanline
  reveal over the composited canvas, hover readout and pixel-click
  jumps; Blocks & Codes and Output follow the open frame's DEFLATE
  stream. `isApng` is a bounded pre-IDAT chunk-header probe so large
  animations get the lazy size treatment without walking the payload.

  - **The AVC-in-MKV parity (the user's Kern-file hunt):** the mp4
    playback machinery carried THREE mp4-only guards that silently
    disabled the player on MKV files — `avcPlayGo` (the play timer's
    frame advance returned early: the timer ticked, the frame never
    moved), `avcPlaySampleIndex`, and `avcDefaultPlayLength` (the
    default decode window collapsed to ONE frame, which the play
    loop wraps onto itself — the visible symptom: pressing play did
    nothing). All three read the ACTIVE video track now. And the
    AVC codes tab (the CAVLC/CABAC detail with the inline EC view)
    lives in the BLOCKS tab — the mkv exclusion in that gate must
    carve out the AVC sample scope (`scopeKind === 'mkv' &&
    !avcSampleOk` hides, an open AVC sample shows it).
  - **The Overview is scope-aware** (the zstd/lzma/xz/bz computeds
    were already reading `scopeModel`; the opus one joined them): an
    MKV audio scope shows the Opus cards, closing it brings the
    container cards back — and the Ogg-page fields (page count, CRCs)
    stay ABSENT for a Matroska scope, never "0 pages · CRCs ✓".
  - **VP8 video, stages A+B (keyframes AND inter):** `V_VP8` is
    SUPPORTED — the same decoder the WebP lossy image uses, over the
    track's frame byte range (`decodeVp8VideoFrame` in
    `webp/vp8/video-frame.ts`). The picture-kind peek is ONE byte
    (the frame tag's bit 0; `idr` = the tag's truth, `sync` = the
    muxer's bit — the AVC disagreement convention); the same byte
    carries `vp8ShowFrame` (bit 4) and `vp8Version` (bits 1–3). The
    scope state mirrors the AVC shape: `activeVp8Sample[Model|Index]`,
    `activeVp8TrackIndex` (its own filtered-list space), and
    `activeVideoKind`; video scopes are EXCLUSIVE (one payload in
    the timeline at a time). Modes/DCT/EC read
    `activeVp8SampleModel` FIRST, the WebP container's image second;
    `vp8ModelFromSteps` (webp-model.ts) is the shared step-index
    builder.
    - **The EC tab is TWO SUBTIMELINES (the AVC codes-tab model):**
      the top table walks the semantic values a step decoded — for
      an MB: segment / skip / reference / mode / MV, one row per
      B_PRED sub-block mode and one per SPLITMV sub-block MV; for a
      token step: every token of the macroblock; for a header field:
      its one field row. The bottom decoder walks ONLY the selected
      value's bools. The contract is `Vp8ValueRow` on `Vp8MbStep`
      (`values?`, bool ranges into `bools`): the decoders record the
      boundaries with `Vp8ValueRecorder` while the decisions happen,
      never by reverse-engineering context strings. Inferred values
      (inherited segment, disabled skip, neighbor-derived MV) keep
      their row with an EMPTY range; the decoder deactivates with
      the reason instead of disappearing. A SPLITMV partition is
      ONE coded MV shared by several 4×4 rows, so those rows repeat
      the same bool range — the invariant is ordered coverage of
      the whole bool walk, not disjoint ranges. Token bools stay
      OUT of the step log: the token value table is the MB's
      existing token steps, and `deriveVp8TokenBools` re-derives
      the selected token's bools from its row snapshot. The value
      table, selected-value anatomy (token coefficient grid or 4×4
      sub-block grid) and bit decoder are FIXED slots — an inferred
      row or a token/MB switch never moves the controls (the
      `vp8-ec-values` / `vp8-ec-anatomy` / `vp8-ec-bits` e2e
      measures them).
    - **The Image tab's vectors overlay paints the block tint
      AND the arrows (the AVC parity):** one translucent fill per
      MB (or per 4×4 for SPLITMV) in the reference language — last
      amber, golden sky, alt-ref violet, intra slate — under the
      vector strokes. The tints batch into the same paint closure
      (never baked into the pixel buffer) and reveal with the
      timeline like the arrows. Fills, outlines and every vector
      draw at the slider's LITERAL opacity — no hidden readability
      multipliers — and skip is already its own macroblock-map view
      (the skip bit), so the motion overlay must not hide it behind
      faint arrows. The opacity slider is real (the paint closure
      is recreated on opacity changes so PixelCanvas repaints),
      and a fixed-height legend slot names the reference colors
      without moving the controls.
    - **Inter state is THREADED, never guessed:** a keyframe creates
      the state (three reference buffers + probabilities + segment
      state); an inter frame decodes against the state walked
      silently from the nearest keyframe (or a cached state), and
      the target then decodes WITH steps. The per-frame state cache
      is BOUNDED (8, oldest evicted) — every entry holds reference
      planes, so an unbounded cache would retain a whole video; a
      miss is correctness-safe (re-walk from the keyframe). State
      that persists across frames and must not be reset: token probs
      (unless refresh_entropy), quant deltas, loop-filter ref/mode
      deltas. The segment tree probs are the trap: an update-map
      frame RESETS all three to 255 before reading the per-entry
      updates; a no-update frame inherits. Keyframes reset the
      loop-filter deltas; a keyframe's own feature/quant data seeds
      the next inter frame.
    - **Alt/golden copies follow `swap_frame_buffers` ORDER:** the
      alt-ref copy lands FIRST, then the golden copy (so
      `copy_gf=2` may take the JUST-copied alt-ref), then the
      refreshes; assigning both copies from the old buffers breaks
      the chain. Reference sample provenance (which sample each
      buffer holds) threads through the identical order, so the
      reference chips can honestly say "golden · sample 12".
    - **show_frame=0 is a REFERENCE-ONLY picture:** decoded, used by
      later frames, never displayed. VP8 never reorders, so its
      presentation order is the SHOWN samples in decode order
      (ffmpeg's I420 oracle omits the hidden frame — 21 samples map
      to 20 hashes); `presentationOrder` filters the hidden one and
      the Playback tab decodes it as a dependency but never
      thumbnails it. The corpus hashes every SHOWN frame, and the
      alt-ref fixture is verified through its dependent frames.
    - **VP8 inter semantics are NOT AVC's:** references are
      last/golden/alt-ref (no list 0/list 1, no POC, no bipred),
      MV units are 1/8 px (`mv.row`, `mv.col`), modes are
      NEARESTMV/NEARMV/ZEROMV/NEWMV/SPLITMV, and interpolation is
      the version-selected 6-tap bicubic or 2-tap bilinear filter
      (version 3 also forces full-pel chroma; versions 2/3 have NO
      loop filter). The bilinear support starts AT the integer
      sample (x,x+1 rows y..y+h) — the 6-tap's centered −2 offset
      must not be reused. SPLITMV and B_PRED are the two 4×4 token
      shapes (no Y2); other inter modes DO carry Y2. Chroma MV
      rounding is libvpx's biased integer division, and SPLITMV's
      four chroma MVs come from the 2×2 luma groups
      (`yoffset = (i>>1)*8 + (i&1)*2`).
    - **The UI surfaces:** the VP8 Image tab uses AVC's view order —
      final, pre-filter, prediction, residual, Y, Cb, Cr — in BOTH the
      video scope and lossy WebP (`VP8_PIPELINE_VIEWS` is the one
      shared order, so they cannot drift). Pre-filter is the
      reconstruction before deblocking; Y/Cb/Cr are the raw
      pre-filter samples (Cb/Cr at their real half resolution,
      nearest-upsampled for display), never display RGB. The inter
      pipeline views are computed from the SAME
      `predictInterMbPlanes` the reconstructor used. Reference-role
      chips (last/golden/alt-ref with sample provenance; a keyframe
      keeps the row and says it references nothing), the
      motion-vector overlay (vectors, never baked arrows; one per MB
      or per 4×4 for SPLITMV), the Motion tab, and the Playback tab
      (manual shown-frame window, hidden dependencies decoded
      silently, thumbnails that open the real step decode) complete
      the surface. The VP8 Playback tab is a DELIBERATE variant of
      the AVC player (the user prefers its layout): it is a
      self-contained panel because VP8's display/state model differs
      (shown samples in decode order, hidden alt-ref dependencies,
      the sequential state cache). Keep that design, but hold it to
      the same fixed-height/deactivation rules as the AVC player.
    - **A computing view must never hand PixelCanvas a short
      buffer, and a view switch must not flash another stage:**
      `applyScanline` bounds-checks the pixel buffer and leaves the
      not-yet-decoded checker instead of reading past it (undefined
      channels became NaN → opaque black). VP8's lazy pipeline views
      keep the CURRENTLY DISPLAYED sub-image on screen until the
      requested one is ready (only the first view of a frame falls
      back to its final), and the whole pipeline is computed once per
      frame into a WeakMap — switching prediction ↔ pre-filter ↔
      residual after that is instant, never a recompute and never a
      final-image flash. The e2e delays the compute timer and samples
      the canvas: no black frame; component tests pin the per-frame
      cache (no computing hint on the way back).
    - **VP8 async opens are a CHUNKED FORWARD WALK, not AVC's
      closure:** AVC simulates headers and decodes only a frame's
      dependency closure; VP8 inter frames depend on the whole
      sequential state chain, so a far click walks every frame from
      the keyframe (or nearest cached state) to the target. Opens
      with more than two uncached predecessors run async with
      `vp8DecodeProgress` (done/total/sampleIndex/token) and a
      global banner; near/cached opens stay synchronous. Newer opens
      supersede via the token; close/reset/track-switch cancel. The
      strip's pending chip carries the outline until the open lands.
      The state cache stays bounded (8) — a miss re-walks.
    - **The Motion tab's VP8 semantics, not AVC's:** the explanation
      card names the mode (NEAREST/NEAR/ZERO/NEW/SPLITMV), the one
      reference, the 1/8-pel MV, the split shape and the derived
      chroma MV — it does NOT lecture about codec differences (that
      static "no L0/L1, no POCs" paragraph was removed). Pinning is
      a first-class visible state: the pinned MB gets an amber
      outline, a status line under the map, and click-again/auto
      unpins; auto lives in the anatomy header, not far away in a
      toolbar. SPLITMV sub-block cells pin with the same follow/pin
      rule, in a grid that is ALWAYS sixteen cells (a non-split MB
      shows the same frame with deactivated cells and a disabled
      auto — never a shorter placeholder). The REFERENCE LANDING
      view draws the selected MB's source rectangle(s) in the
      reference it actually reads (origin + mv/8, one 16×16 rect or
      sixteen 4×4 rects with the selected one highlighted),
      sticky/dimmed when the selection is intra; its caption line
      is always mounted (empty in the vector view). The
      INTERPOLATION card derives the selected luma block's top-left
      sample exactly: phase 0/0 is a copy; version 0 shows the 6×6
      support and clipped horizontal intermediates; versions 1/3
      show the 2×2 bilinear support; the trace is pinned against
      `predictInterBlock` for every corpus version. The slots keep
      the TALL form's measured min-height (an e2e measures the
      anatomy/sub-block/interpolation/caption boxes across split,
      non-split, vector and landing), the vector/landing canvases
      follow the `v-show`/`v-if` mounting rule, and the reference
      thumbnails have fixed dimensions so image loads never shift
      the strip.
    - **Reference-role chips carry their reference color, and the
      open-sample ▸ lives INSIDE the chip:** last = amber, golden =
      sky/blue, alt-ref = violet (active = full fill, idle = colored
      outline); the ▸ is a `click.stop` span inside the chip (the
      AVC pattern), never a separate dot to its right.
    - **The ORACLE is ffmpeg's rawvideo I420 dump,
      byte-identical with `vpxdec --i420`, over five fixtures: P
      frames, 4 DCT partitions, hidden alt-ref, bilinear (profile 1),
      full-pel (profile 3).

---

## 7. Policies with history behind them

- **File sizes:** the compressed-input refusal is OPT-IN. A format
  declares `eagerLimit` only when opening it decodes the whole stream up
  front — gzip, zstd, LZMA, xz, bzip2, Brotli, LZ4, static PNG and static
  WebP — and those refuse > 10 MiB (`MAX_COMPRESSED_BYTES`). Everything
  else is unbounded by default: Opus, ZIP, FLAC, GIF, APNG, animated
  WebP, JPEG, MP3, AAC, Vorbis, MP4, MKV and 7z show a dismissible note
  above 64 MiB (`LAZY_NOTE_BYTES`) instead. A new lazy format must NOT
  need an allowlist entry; the registry test pins the exact opt-in set.
- **Output honesty:** decoded output is replayed from the step log itself
  (doubles as a consistency check).
- **Rejections are named:** unsupported variants are rejected with a clear
  error naming the exact chunk/filter/method (PPMd, Deflate64, BCJ2,
  SOF3, VP8-lossy before it was built, CABAC before S5…). Scope limits
  are documented in TODO.md, kept per format.
- **HexView's virtualized spacer is height-capped:** browsers clamp a
  scroll container's content height (Chromium ~33.5M px, Firefox
  ~17.9M px), so a large file's `totalRows * 20px` silently becomes
  unreachable past ~26.8 MiB and `followHighlight`'s scrollTop jump
  clamps with no highlighted row on screen. `HexView` caps the spacer
  at 15M px and maps scrollTop proportionally onto the row range
  (fractional top row keeps scrolling smooth), keeping exact
  row-per-pixel layout below the cap; `BitStreamPanel` passes
  `timeline.current` as `followKey` so a timeline move re-follows even
  when the byte offset is unchanged after a manual scroll.
- **Performance:** PixelCanvas composes once per progress with dirty-rect
  blits; the op-count regression test in
  `tests/components/ImagePanel.spec.ts` fails if per-pixel painting
  returns. Compose-heavy views cache (WeakMap keyed on the model) and
  never re-run per step.
- **Never walk the step log through Vue's reactive proxies** — the
  deep-proxy tax. A panel that iterates the full step array (or any
  big model structure: per-symbol steps, bin records, coefficient
  arrays) per CURSOR MOVE pays ~10–20× for every property read (each
  `step.bins[i].ctxIdx` is a proxy trap), and real files carry
  hundreds of thousands of steps — the CABAC contexts/codes tabs
  froze at ~0.5 s/step this way (f99d431; ~550k bins, three
  per-move O(all-bins) walks, one called straight from the template).
  The rule: per-cursor-move work walks RAW objects — pass
  `toRaw(timeline.steps)` into the view library, and flatten the
  structure ONCE per scope into typed arrays cached in a WeakMap keyed
  on the raw array (the `cabacTimeline` pattern: the flatten is
  one-time, the per-move work is a tight typed-array loop; generators
  and per-bin object spreads are the slow forms). Cold one-time walks
  (mount, scope open) may iterate the steps directly; anything that
  re-runs on `timeline.current` may not.

## 8. Past lessons (the war stories that made these rules)

- **BETA/TC0 tables hand-transcribed → off-by-one shift** (BETA[18] read
  3, true 2): tables are always generated now, spot-asserted in tests.
- **bS=4 dismissed as "MBAFF/SP-only"**: the spec's first condition reads
  "both in frame macroblocks and either intra" — read the FULL condition
  list, and verify against a reference decoder's actual dispatch.
- **The Opus lesson (twice):** walking a payload's decode must REPLACE
  the container steps, not append after them.
- **Zoom resets, layout shifts, disappearing blocks, left-drifting
  switchers:** every one was a real regression after UI work — §4 exists
  so they don't return after context loss.
- **A failing e2e may be a stale preview server** — kill port 4173 first.
- **Debug probes** (`tests/unit/probe*.spec.ts`) are throwaway — delete
  before committing.
- **A field mutated on a shallowRef's object does not re-render
  dependents whose computed returns the same object** — the CAVLC
  rejection set `m.error` + `triggerRef(model)`, the sidebar's
  `model` computed re-evaluated to the SAME object identity, Vue
  skipped the update, and the rose error box never appeared: the
  user clicked a CAVLC inter frame and saw literally NOTHING happen.
  Errors that can appear after load live in their own store REF
  (`avcOpenError`), never as a late mutation of the model. FLAC lazy
  segment opens follow the same rule (`flacOpenError`): a bad subframe
  used to escape as an unhandled rejection and leave the loader stuck
  on "Decoding…" forever.
- **FLAC subframe type `100000` is LPC order 1, not reserved** — the
  type check started at `100001`, so a real 24-bit/96 kHz file with an
  order-1 LPC subframe failed to open. RFC 9639 §9.2.3 assigns
  `100000`–`111111` to LPC orders 1–32. The generated AR(1) corpus
  fixture (`ar1-lpc1.flac`, `flac-corpus.spec.ts`) pins the boundary.
- **MP4 detection must not scan the media payload:** `isHeifFamily`
  walked compatible brands to EOF; on a 333 MB file that was 11 s of
  `String.fromCharCode` before the decoder even started. Bound the
  loop to the ftyp box's declared size — a payload full of `avif`
  bytes is not a HEIF brand list.
- **The classic sample table is a forward walk, not a per-chunk
  reverse scan:** a real file's 119,760 stsc entries over 136,868
  chunks made ~8 billion iterations (an 11 s parse). A forward cursor
  made it 0.8 s. Append resolved samples with a loop, never
  `push(...array)` — 200k+ samples overflow the argument limit.
- **An intra macroblock inside an inter slice MUST write its kind
  into the motion field** (`MB_INTRA4x4/16x16/PCM`) — an unwritten
  mbType 0 makes later macroblocks' neighbors read as UNAVAILABLE,
  which fires the MVP's D-slot fallback (PART_NOT_AVAILABLE at the
  top-right) instead of the correct LIST_NOT_USED (exists, doesn't
  use the list); the wrong C candidate then poisons every median
  prediction around it (the CAVLC inter hunt: main-cavlc frame 1's
  MB 13 predicted (0,20) where the true MVP was (0,0) — its C fell
  back to the diagonal and read a stale (64,20)).
- **On real-world streams ffmpeg and JM can genuinely disagree** —
  the phone video (baseline CAVLC, 725 frames) decodes byte-exact
  against JM 19 (the reference decoder) from frame 0, while ffmpeg's
  own decode diverges from JM's from frame 1 on. When the oracles
  disagree, we match the REFERENCE decoder and say so — the app's
  claim is "what the standard says", and ffmpeg is the oracle for
  the corpus fixtures where both agree.
- **A completed CABAC walk proves nothing by itself** — the walk runs
  inside the slice parse, BEFORE the ref-list build and the
  reconstruction, so a late throw lands after all the MB debug prints
  (a "walked 899 MBs" dump can still be garbage end to end). Related:
  JM's syntax trace prints each frame's slice header one frame EARLY
  (the decoder reads the next picture's header to flush the current
  one) — map trace sections to frames accordingly, and never trust a
  comparison probe without re-checking its own oracle offsets (an
  offset bug once manufactured a whole phantom Cr mismatch).
- **AV1's partition enum order is HORZ_A=4, HORZ_B=5, VERT_A=6,
  VERT_B=7** — HORZ_B and VERT_A are NOT the numeric order the names
  suggest. The boundary `partition_gather_*` CDFs are raw
  `aom_read_cdf` reads (no adaptive update), so a wrong gathered CDF
  desynchronizes every later symbol while the partition symbols
  themselves still look plausible. Pin both the enum values and the
  no-update behavior.
- **AV1 chroma destination origins round DOWN for a one-MI block at
  an odd MI coordinate** (`setup_pred_plane`): the 4×4 chroma block
  for the pair of 4×4 luma blocks at columns 0 and 1 is written at
  chroma x=0, not x=2. The entropy-context origin has the same
  adjustment, but the prediction/reconstruction origin must apply it
  independently — the inter fixture's keyframe exposed this as "luma
  exact, chroma everywhere wrong".

- **A flattened decoded-packet index is not a global packet position
  after a sparse seek.** The Opus panel looked up the open packet by
  indexing the flattened decoded-segment packets; once segments 0 and
  5 were decoded, every packet in segment 5 (100–119) resolved to 39
  and the overlap inspector was always empty. Resolve packet positions
  from the OPEN SCOPE's `packetStepIndex` (plus `segment.packetStart`)
  or a binary search over the container's sorted packet table; a flat
  index is only valid for the contiguous prefix. The same mapping
  feeds the energy-map marker and hover — one helper, not three
  copies.
- **Never spread a tag/comment buffer into `String.fromCharCode`.** A
  real Opus file carried a 2.88 MB `METADATA_BLOCK_PICTURE` comment;
  the spread threw "too many function arguments" and the whole file
  failed to open. Convert in bounded chunks (and remember other
  tag/comment paths have the same shape). The corpus fixture
  `tags-large-comment.opus` pins it.

- **A container's duration is not a codec's sample count.** The first
  Matroska Vorbis adapter used `durationMs` as `totalSamples`, so a
  video's 4.003 s Duration exposed 144 samples of encoder padding and a
  shorter video could truncate real audio. Matroska's BlockGroup
  `DiscardPadding` (0x75A2, signed ns) is the sample-accurate trim:
  raw packet timing minus that padding is byte-identical to the native
  Ogg decode. The fix parses DiscardPadding into `MkvSample`, keeps
  `mkv.durationMs` for the container UI only, and pins both a 48 kHz
  audio-only MKV and a VP8+Vorbis file against their Ogg source.
