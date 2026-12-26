# Contributing to BitSplain

Thanks for helping make decompression inspectable. This guide covers the
workflow; the deep design rules live in [AGENTS.md](AGENTS.md), and current
scope notes live in [TODO.md](TODO.md).

## Setup

You need a current Node.js LTS and npm. For the full test suite you also need
the reference tools listed in [docs/testing.md](docs/testing.md#generated-corpora).

```sh
npm install
npm run dev        # dev server; creates missing samples first
```

Useful commands:

```sh
npm test              # unit + component tests
npm run test:e2e      # Playwright against a production build
npm run typecheck     # vue-tsc
npm run build         # samples + typecheck + production build
```

## How the project is organized

- `src/lib/` — framework-independent decoders. One directory per format.
- `src/formats/` — detection registry and container codec capabilities.
- `src/stores/` — file/scope state, timeline, view selection.
- `src/components/` — shared UI, sidebars and tab panels.
- `tests/` — unit, component, store and e2e suites.
- `scripts/` — corpus generators, table generators and sample tooling.
- `public/samples/` — frozen sample files.

Read [docs/architecture.md](docs/architecture.md) before changing the step
model or adding a format.

## Development workflow

1. **Keep decoding local and from scratch.** No third-party decompression
   library ships to production. Tables are generated from the specification
   or reference source, never hand-transcribed.
2. **Make every decision a step.** One step per real decoder decision,
   anchored to an exact input bit range. Hot per-symbol steps must not
   materialize descriptions or code strings.
3. **Verify against an independent oracle.** Byte-exact for lossless formats;
   documented reference tolerance for media. A missing oracle fails loudly —
   never add a silent skip.
4. **Land the UI with the decoder.** A format stage is not done until its
   tabs, steps and tests are wired into the timeline.
5. **Do not let the UI lie.** Real window sizes and plane resolutions,
   honest residual/gain readouts, named rejections, and no cumulative layout
   shift. Read [AGENTS.md §4](AGENTS.md#4-ui-conventions--the-rules) before
   touching a panel.

## Tests

Run targeted tests while iterating:

```sh
timeout 120 npx vitest run tests/unit/<file>.spec.ts
```

Before committing, run the full Vitest suite, `npm run typecheck`, and the
full Playwright suite. New step types are picked up automatically by
`tests/unit/step-audit.spec.ts`, which walks every step of every sample.

When adding a format or changing behavior:

- add unit tests for the decoder and its oracle,
- add component tests for the new views,
- add e2e coverage for the user-visible path,
- update [docs/formats.md](docs/formats.md) and the relevant docs,
- update [AGENTS.md](AGENTS.md) when a design precedent changes.

## Samples and generated files

`npm run samples` only creates missing files. The committed bytes are
canonical; do not regenerate them casually. Re-pin deliberately with
`npm run samples -- --force` and explain why.

Corpora generate under `.corpus/` (gitignored). Do not commit generated
corpora, coverage output, build output or local debug inputs.

## Commits

Follow the existing history: a titled commit that explains **what changed and
why**, with body prose for the bug story or design reason. Keep unrelated
work in separate commits, and do not push without asking.

## License

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).