import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corpusPath } from '../helpers/corpus'

import { decodeJpeg, openJpegScan } from '@/lib/jpeg/jpeg-model'
import { maskDecodedCount, replayJpegCursor, replayJpegCursorNaive } from '@/lib/jpeg/replay'

/**
 * The progressive (SOF2) corpus: every fixture is generated here and
 * saved by PIL with progressive=True; PIL's own decode of the saved
 * file is the pixel oracle (libjpeg-turbo). Our port of jdphuff.c —
 * spectral selection, successive approximation, EOBn runs, refinement
 * correction bits — must reproduce it byte-exactly.
 */

const corpusDir = corpusPath('jpeg-progressive')
mkdirSync(corpusDir, { recursive: true })

interface Fixture {
  name: string
  bytes: Uint8Array
  expected: Uint8Array
  scans: number
}

const fixtures: Fixture[] = []

{
  const defs: {
    name: string
    w: number
    h: number
    mode?: 'RGB' | 'L'
    quality?: number
    subsampling?: number
    pattern?: 'gradient' | 'random' | 'photo'
  }[] = [
    { name: 'grad-32', w: 32, h: 32 },
    { name: 'grad-odd', w: 45, h: 37 },
    { name: 'rand-64', w: 64, h: 64, pattern: 'random' },
    { name: 'photo-128', w: 128, h: 96, pattern: 'photo', quality: 90 },
    { name: 'gray-40', w: 40, h: 40, mode: 'L', quality: 75 },
    { name: 'sub444', w: 48, h: 48, subsampling: 0 },
    { name: 'sub422', w: 48, h: 48, subsampling: 1 },
    { name: 'sub420', w: 48, h: 48, subsampling: 2 },
    { name: 'q30', w: 64, h: 64, quality: 30 },
    { name: 'q98', w: 64, h: 64, quality: 98 },
    { name: 'big-256', w: 256, h: 192, pattern: 'photo', quality: 80 },
    { name: 'tall', w: 17, h: 200, pattern: 'photo' },
    { name: 'wide', w: 200, h: 17, pattern: 'photo' },
    { name: 'rst-2', w: 64, h: 64, pattern: 'photo' },
  ]

  const py = `
from PIL import Image
import random, sys
random.seed(1234)
name, w, h, mode, quality, subsampling, pattern = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], int(sys.argv[5]), sys.argv[6], sys.argv[7]
img = Image.new(mode, (w, h))
px = img.load()
for y in range(h):
    for x in range(w):
        if mode == 'L':
            px[x, y] = (x * 5 + y * 3) % 256
        elif pattern == 'gradient':
            px[x, y] = ((x * 8) % 256, (y * 8) % 256, (x + y) % 256)
        elif pattern == 'random':
            px[x, y] = (random.randrange(256), random.randrange(256), random.randrange(256))
        else:
            px[x, y] = ((x * x + y) % 256, (y * y + x) % 256, ((x + y) * (x - y)) % 256)
kw = dict(quality=quality, progressive=True)
if subsampling != '-1':
    kw['subsampling'] = int(subsampling)
if name.startswith('rst-'):
    kw['restart_marker_blocks'] = int(name.split('-')[1])
img.save(sys.argv[8], **kw)
decoded = Image.open(sys.argv[8]).convert('RGBA')
import pathlib
pathlib.Path(sys.argv[8] + '.rgba').write_bytes(decoded.tobytes())
`
  const pyPath = join(corpusDir, 'make.py')
  writeFileSync(pyPath, py)

  for (const def of defs) {
    const jpg = join(corpusDir, `${def.name}.jpg`)
    execFileSync('python3', [
      pyPath,
      def.name,
      String(def.w),
      String(def.h),
      def.mode ?? 'RGB',
      String(def.quality ?? 85),
      def.subsampling === undefined ? '-1' : String(def.subsampling),
      def.pattern ?? 'gradient',
      jpg,
    ])
    fixtures.push({
      name: def.name,
      bytes: new Uint8Array(readFileSync(jpg)),
      expected: new Uint8Array(readFileSync(`${jpg}.rgba`)),
      scans: 0,
    })
  }
}

function decodeAll(bytes: Uint8Array): ReturnType<typeof decodeJpeg> {
  const model = decodeJpeg(bytes, 'fixture.jpg')
  if (model.error) throw new Error(model.error)
  for (let i = 0; i < model.container.scans.length; i++) {
    const scan = openJpegScan(bytes, model, i)
    if (!scan) throw new Error(`scan ${i} did not decode`)
  }
  return model
}

describe('progressive JPEG corpus (oracle: PIL / libjpeg-turbo)', () => {
  it('has a corpus to test against', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(13)
  })

  for (const fixture of fixtures) {
    it(`decodes pixel-exactly: ${fixture.name}`, () => {
      const model = decodeAll(fixture.bytes)
      fixture.scans = model.container.scans.length
      expect(model.container.progressive).toBe(true)
      expect(model.pixels, `${fixture.name}: pixels built`).not.toBeNull()
      expect(model.pixels!.length).toBe(fixture.expected.length)
      let firstBad = -1
      for (let i = 0; i < fixture.expected.length; i++) {
        if (model.pixels![i] !== fixture.expected[i]) {
          firstBad = i
          break
        }
      }
      expect(firstBad, `${fixture.name}: first mismatched byte`).toBe(-1)
    })
  }

  it('every scan kind appears in real fixtures', () => {
    // PIL's default progressive script uses all four scan types.
    const model = decodeAll(fixtures.find((f) => f.name === 'photo-128')!.bytes)
    const kinds = new Set(model.container.scans.map((s) => s.kind))
    for (const kind of ['dc-first', 'dc-refine', 'ac-first', 'ac-refine']) {
      expect(kinds.has(kind as never), kind).toBe(true)
    }
    // The step log carries the progressive vocabulary.
    const stepTypes = new Set<string>(model.steps.map((s) => s.type))
    for (const scan of model.scans.values()) {
      for (const step of scan.steps) stepTypes.add(step.type)
    }
    for (const type of ['jpeg:refine-dc', 'jpeg:refine-bit', 'jpeg:eob-run']) {
      expect(stepTypes.has(type), type).toBe(true)
    }
    // Restart markers reset the EOB run as well as DC prediction.
    const rst = decodeAll(fixtures.find((f) => f.name === 'rst-2')!.bytes)
    const last = [...rst.scans.values()].at(-1)!
    expect(last.steps.some((s) => s.type === 'jpeg:restart')).toBe(true)
  })

  it('renders the image after every scan — the progressive versions', () => {
    const fixture = fixtures.find((f) => f.name === 'photo-128')!
    const model = decodeJpeg(fixture.bytes, 'versions.jpg')
    // Open ONLY the first scan (DC first): pixels exist and show the
    // blocky DC-only version.
    openJpegScan(fixture.bytes, model, 0)
    expect(model.pixels).not.toBeNull()
    const dcOnly = model.pixels!
    // The final image differs (later scans sharpen it).
    for (let i = 1; i < model.container.scans.length; i++) {
      openJpegScan(fixture.bytes, model, i)
    }
    const final = model.pixels!
    let same = 0
    for (let i = 0; i < final.length; i++) if (dcOnly[i] === final[i]) same++
    // The DC-only version is a real intermediate: mostly different from
    // the final, but not 100% (flat regions agree).
    expect(same).toBeGreaterThan(0)
    expect(same).toBeLessThan(final.length)

    // Re-opening an EARLIER scan re-renders that version (cache hit).
    openJpegScan(fixture.bytes, model, 0)
    let back = 0
    for (let i = 0; i < dcOnly.length; i++) if (model.pixels![i] === dcOnly[i]) back++
    expect(back).toBe(dcOnly.length)
  })

  it('the image-mask reveal never runs ahead of the current block', { timeout: 20000 }, () => {
    const fixture = fixtures.find((f) => f.name === 'photo-128')!
    const model = decodeJpeg(fixture.bytes, 'mask.jpg')
    // Walk EVERY scan, step by step: the effective decoded count (the
    // image mask) must never exceed the current block's raster
    // position + 1 in non-interleaved scans — the reveal stays locked
    // to the amber cursor. EOBn runs are the trap: they cover many
    // blocks with a single step.
    for (let i = 0; i < model.container.scans.length; i++) {
      const scanModel = openJpegScan(fixture.bytes, model, i)!
      const scanInfo = model.container.scans[i]!
      const scanComp = scanInfo.components[0]!.index
      for (let cursor = 0; cursor < scanModel.steps.length; cursor++) {
        const state = replayJpegCursorNaive(scanModel.steps, cursor, scanModel.initialPlanes ?? undefined)
        const decoded = maskDecodedCount(
          {
            interleaved: scanInfo.interleaved,
            componentIndex: scanComp,
            mcuCount: scanModel.mcuCount,
            stepEnd: scanModel.stepEnd,
          },
          state,
          cursor,
        )
        const atLastStep = cursor === scanModel.steps.length - 1
        // The lockstep invariant is meaningful for NON-INTERLEAVED
        // scans, where the block index is the raster position (the
        // production clamp applies there). Interleaved scans count
        // every block at its DC step — no race by construction.
        const ceiling = scanInfo.interleaved
          ? scanModel.mcuCount * Math.max(...scanInfo.components.map((c) => c.h * c.v))
          : atLastStep
            ? scanModel.mcuCount
            : state.currentBlock && state.currentBlock.componentIndex === scanComp
              ? state.currentBlock.block + 1
              : Number.MAX_SAFE_INTEGER
        expect(decoded, `scan ${i} step ${cursor}`).toBeLessThanOrEqual(ceiling)
      }
      // And by the end, the whole scan is revealed.
      const final = maskDecodedCount(
        {
          interleaved: scanInfo.interleaved,
          componentIndex: scanComp,
          mcuCount: scanModel.mcuCount,
          stepEnd: scanModel.stepEnd,
        },
        replayJpegCursorNaive(
          scanModel.steps,
          scanModel.steps.length - 1,
          scanModel.initialPlanes ?? undefined,
        ),
        scanModel.steps.length - 1,
      )
      expect(final).toBeGreaterThanOrEqual(scanModel.mcuCount)
    }
  })

  it('re-opening scans out of order stays pixel-exact', () => {
    const fixture = fixtures.find((f) => f.name === 'photo-128')!
    const model = decodeJpeg(fixture.bytes, 'nav.jpg')
    const last = model.container.scans.length - 1
    openJpegScan(fixture.bytes, model, last)
    openJpegScan(fixture.bytes, model, 1)
    openJpegScan(fixture.bytes, model, last)
    expect(model.pixels).not.toBeNull()
    let firstBad = -1
    for (let i = 0; i < fixture.expected.length; i++) {
      if (model.pixels![i] !== fixture.expected[i]) {
        firstBad = i
        break
      }
    }
    expect(firstBad).toBe(-1)
  })

  it('refinement steps accumulate absolute values (replay check)', () => {
    const fixture = fixtures.find((f) => f.name === 'grad-32')!
    const model = decodeJpeg(fixture.bytes, 'replay.jpg')
    // Open every scan (openJpegScan internally verifies that the step
    // log applied to the initial planes rebuilds the result).
    for (let i = 0; i < model.container.scans.length; i++) {
      openJpegScan(fixture.bytes, model, i)
    }
    // The cursor replay agrees between the naive and checkpointed
    // engines, WITH the scan's initial planes as block seeding.
    for (const scan of model.scans.values()) {
      const upto = Math.floor(scan.steps.length / 2)
      const a = replayJpegCursorNaive(scan.steps, upto, scan.initialPlanes ?? undefined)
      const b = replayJpegCursor(scan.steps, upto, scan.initialPlanes ?? undefined)
      expect(b.decodedBlocks.size).toBe(a.decodedBlocks.size)
      if (a.currentBlock && b.currentBlock) {
        expect([...b.currentBlock.coeffs]).toEqual([...a.currentBlock.coeffs])
        expect(b.currentBlock.block).toBe(a.currentBlock.block)
      }
    }
  })

  it('a truncated progressive scan zero-fills and is flagged, not failed', () => {
    const fixture = fixtures.find((f) => f.name === 'grad-32')!
    // Cut inside the LAST scan's entropy data.
    const model = decodeJpeg(fixture.bytes, 'cut.jpg')
    const last = model.container.scans[model.container.scans.length - 1]!
    const cut = fixture.bytes.subarray(0, Math.floor((last.dataStart + last.endOffset) / 2))
    const cutModel = decodeJpeg(cut, 'cut.jpg')
    expect(cutModel.error).toBeUndefined()
    expect(() => {
      for (let i = 0; i < cutModel.container.scans.length; i++) {
        openJpegScan(cut, cutModel, i)
      }
    }).not.toThrow()
    const finalScan = cutModel.scans.get(cutModel.container.scans.length - 1)
    expect(finalScan?.truncated ?? cutModel.container.scans.at(-1)!.truncated).toBe(true)
  })
})
