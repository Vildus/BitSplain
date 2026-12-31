/** AVIF feature corpus: byte-exact color planes against ffmpeg's
 *  independent AVIF decode, plus transform, metadata and named
 *  rejection coverage. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import {
  avifItemDimensions,
  avifPrimaryItem,
  decodeAvif,
} from '@/lib/avif/avif-model'
import { avifMetadataFor } from '@/lib/avif/avif-metadata'
import {
  applyAvifTransforms,
  avifTransformedSize,
  inverseAvifTransformPoint,
} from '@/lib/avif/avif-transform'
import { useFileStore } from '@/stores/file-store'
import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('avif-corpus', () => runScript('make-avif-corpus.py'))

function bytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, `${name}.avif`)))
}
type StillOracle = { width: number; height: number; sha256: string }
function oracle(
  name: 'still' | 'grid' | 'irot' | 'imir' | 'still444' | 'grid444',
): StillOracle {
  return JSON.parse(readFileSync(join(dir, 'oracle.json'), 'utf8'))[name]
}
function sequence444(): { width: number; height: number; frames: StillOracle[] } {
  return JSON.parse(readFileSync(join(dir, 'oracle.json'), 'utf8')).sequence444
}
type RgbaOracle = {
  width: number
  height: number
  rgbaSha256: string
  alphaSha256: string
}
function alphaOracle(name: 'alpha' | 'alphaPremul' | 'alphaGrid' | 'sequenceAlpha'): {
  width: number
  height: number
  frames: RgbaOracle[]
} {
  return JSON.parse(readFileSync(join(dir, 'oracle.json'), 'utf8'))[name]
}
function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
function hashPlanes(y: Uint8Array, u: Uint8Array, v: Uint8Array): string {
  const all = new Uint8Array(y.length + u.length + v.length)
  all.set(y)
  all.set(u, y.length)
  all.set(v, y.length + u.length)
  return createHash('sha256').update(all).digest('hex')
}

async function open(name: string): Promise<ReturnType<typeof useFileStore>> {
  const store = useFileStore()
  await store.loadBytes(bytes(name), `${name}.avif`)
  await flushPromises()
  return store
}

describe('AVIF corpus', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('decodes a still item byte-exactly', async () => {
    const store = await open('avif-still')
    const ok = await store.openAvifItemAt(0)
    expect(ok).toBe(true)
    const c = store.activeAvifComposed!
    const expected = oracle('still')
    expect([c.width, c.height]).toEqual([expected.width, expected.height])
    expect(hashPlanes(c.y, c.u, c.v)).toBe(expected.sha256)
  })

  it('composes a cropped grid byte-exactly', async () => {
    const store = await open('avif-grid')
    const ok = await store.openAvifItemAt(0)
    expect(ok).toBe(true)
    const c = store.activeAvifComposed!
    const expected = oracle('grid')
    expect([c.width, c.height]).toEqual([expected.width, expected.height])
    expect(c.tiles).toHaveLength(4)
    expect(hashPlanes(c.y, c.u, c.v)).toBe(expected.sha256)
    expect(store.activeAvifItemModel?.members).toHaveLength(4)
    expect(store.activeAvifItemModel?.steps.length).toBe(store.timelineSteps.length)
  })

  it('decodes an 8-bit 4:4:4 High-profile still item byte-exactly', async () => {
    const store = await open('avif-still-444')
    const ok = await store.openAvifItemAt(0)
    expect(ok).toBe(true)
    const c = store.activeAvifComposed!
    expect([c.width, c.height]).toEqual([130, 90])
    expect(c.color.subsamplingX).toBe(0)
    expect(c.color.subsamplingY).toBe(0)
    // Full-resolution chroma: one Cb/Cr sample per luma sample.
    expect(c.u).toHaveLength(130 * 90)
    expect(c.v).toHaveLength(130 * 90)
    expect(hashPlanes(c.y, c.u, c.v)).toBe(oracle('still444').sha256)
  })

  it('composes a 4:4:4 grid with odd tile dimensions byte-exactly', async () => {
    const store = await open('avif-grid-444')
    const ok = await store.openAvifItemAt(0)
    expect(ok).toBe(true)
    const c = store.activeAvifComposed!
    expect(c.tiles).toHaveLength(4)
    expect(c.color.subsamplingX).toBe(0)
    expect(c.color.subsamplingY).toBe(0)
    expect(hashPlanes(c.y, c.u, c.v)).toBe(oracle('grid444').sha256)
  })

  it('opens an avis 4:4:4 sequence and decodes its inter frames byte-exactly', async () => {
    const store = await open('avif-sequence-444')
    const entry = store.av1VideoTracks[0]!
    const track = entry.track
    if (!('handler' in track)) throw new Error('expected an AVIF track')
    expect(track.handler).toBe('pict')
    store.selectAv1Track(entry.index)
    const expected = sequence444()
    expect(expected.frames.length).toBe(3)
    for (let i = 0; i < expected.frames.length; i++) {
      const ok = await store.openAv1SampleAt(i)
      expect(ok, `frame ${i}`).toBe(true)
      const model = store.activeAv1SampleModel!
      expect(model.color.subsamplingX).toBe(0)
      expect(model.color.subsamplingY).toBe(0)
      expect(hashPlanes(model.y, model.u, model.v), `frame ${i}`).toBe(
        expected.frames[i]!.sha256,
      )
      expect(store.av1PanelModel).toBe(model)
      expect(store.av1SampleOk).toBe(true)
      expect(store.avifItemOk).toBe(false)
      expect(store.scopeTrail.map((crumb) => crumb.label)).toContain(
        `frame ${i + 1}`,
      )
    }
  })

  it('decodes an avis alpha auxiliary track alongside color', async () => {
    const store = await open('avif-sequence-alpha')
    const entry = store.av1VideoTracks[0]!
    const track = entry.track
    if (!('handler' in track)) throw new Error('expected an AVIF track')
    expect(track.handler).toBe('pict')
    expect(track.hasAlpha).toBe(true)
    expect(track.alphaTrackId).toBeDefined()
    store.selectAv1Track(entry.index)
    const expected = alphaOracle('sequenceAlpha')
    for (let i = 0; i < expected.frames.length; i++) {
      expect(await store.openAv1SampleAt(i), `frame ${i}`).toBe(true)
      const color = store.activeAv1SampleModel!
      const alpha = store.activeAv1AlphaSampleModel!
      expect(color.color.monoChrome).toBe(false)
      expect(alpha.color.monoChrome).toBe(true)
      expect(hashBytes(alpha.y), `alpha frame ${i}`).toBe(
        expected.frames[i]!.alphaSha256,
      )
      expect(store.activeAv1AlphaPremultiplied).toBe(false)
    }
  })

  it('keeps coded planes in bitstream orientation and exposes transforms separately', async () => {
    for (const name of ['avif-irot', 'avif-imir'] as const) {
      const store = await open(name)
      const ok = await store.openAvifItemAt(0)
      expect(ok).toBe(true)
      const c = store.activeAvifComposed!
      expect(hashPlanes(c.y, c.u, c.v)).toBe(oracle(name === 'avif-irot' ? 'irot' : 'imir').sha256)
      const properties = store.activeAvifItem!.properties
      expect(properties.some((p) => p.data.type === (name === 'avif-irot' ? 'irot' : 'imir'))).toBe(true)
    }
  })

  it('decodes Exif and XMP metadata linked by cdsc', async () => {
    const store = await open('avif-metadata')
    const model = store.model!
    if (model.kind !== 'avif') throw new Error('expected avif')
    const primary = avifPrimaryItem(model)!
    const metadata = avifMetadataFor(primary, model, bytes('avif-metadata'))
    expect(metadata.map((entry) => entry.kind).sort()).toEqual(['exif', 'xmp'])
    const exif = metadata.find((entry) => entry.kind === 'exif')!
    expect(exif.exif).toEqual(
      expect.arrayContaining([
        { tag: 'Make', value: 'BitSplain' },
        { tag: 'Model', value: 'AVIF Corpus' },
        { tag: 'DateTime', value: '2026:12:30 12:00:00' },
      ]),
    )
    const xmp = metadata.find((entry) => entry.kind === 'xmp')!
    expect(xmp.text).toContain('BitSplain AVIF Corpus')
  })

  it('decodes a still alpha auxiliary item and composites it', async () => {
    const store = await open('avif-alpha')
    const expected = alphaOracle('alpha').frames[0]!
    expect(await store.openAvifItemAt(0)).toBe(true)
    const c = store.activeAvifComposed!
    expect(c.alpha).toBeTruthy()
    expect(c.alphaPremultiplied).toBe(false)
    expect(hashBytes(c.alpha!)).toBe(expected.alphaSha256)
    // The color item opens as color, not as the monochrome alpha plane.
    expect(c.color.monoChrome).toBe(false)

    // The alpha item is also inspectable on its own as a monochrome
    // picture (no self-matte).
    expect(await store.openAvifItemAt(1)).toBe(true)
    const alpha = store.activeAvifComposed!
    expect(alpha.color.monoChrome).toBe(true)
    expect(alpha.alpha).toBeUndefined()
    expect(hashBytes(alpha.y)).toBe(expected.alphaSha256)
  })

  it('composes an alpha grid with the color grid geometry', async () => {
    const store = await open('avif-grid-alpha')
    const expected = alphaOracle('alphaGrid').frames[0]!
    expect(await store.openAvifItemAt(0)).toBe(true)
    const c = store.activeAvifComposed!
    expect(c.tiles).toHaveLength(4)
    expect(c.alpha).toBeTruthy()
    expect(hashBytes(c.alpha!)).toBe(expected.alphaSha256)
  })

  it('detects premultiplied alpha from the color item prem reference', async () => {
    const store = await open('avif-alpha-premul')
    const expected = alphaOracle('alphaPremul').frames[0]!
    expect(await store.openAvifItemAt(0)).toBe(true)
    const c = store.activeAvifComposed!
    expect(c.alpha).toBeTruthy()
    expect(c.alphaPremultiplied).toBe(true)
    expect(hashBytes(c.alpha!)).toBe(expected.alphaSha256)
  })

  it('rejects clean-aperture items by name', async () => {
    const clap = await open('avif-clap')
    expect(await clap.openAvifItemAt(0)).toBe(false)
    expect(clap.avifOpenError).toMatch(/clap/i)
    expect(clap.activeAvifItemModel).toBeNull()
  })

  it('exposes the avis image-sequence track alongside the still item', () => {
    const model = decodeAvif(bytes('avif-sequence'), 'avif-sequence.avif')
    expect(model.sequenceBrand).toBe(true)
    expect(model.items.length).toBeGreaterThan(0)
    expect(avifPrimaryItem(model)).toBeTruthy()
    expect(avifItemDimensions(avifPrimaryItem(model)!)).toEqual({ width: 130, height: 90 })
    const pict = model.tracks.find((track) => track.handler === 'pict')
    expect(pict).toBeTruthy()
    expect(pict!.sampleType).toBe('av01')
    expect(pict!.samples.length).toBe(2)
    expect(model.error).toBeUndefined()
  })
})

describe('AVIF transform math', () => {
  const rgba = (values: number[]): Uint8Array => {
    const out = new Uint8Array(values.length * 4)
    values.forEach((value, i) => {
      out[i * 4] = value
      out[i * 4 + 1] = value
      out[i * 4 + 2] = value
      out[i * 4 + 3] = 255
    })
    return out
  }
  const gray = (pixels: Uint8Array): number[] => {
    const out: number[] = []
    for (let i = 0; i < pixels.length; i += 4) out.push(pixels[i]!)
    return out
  }

  it('rotates 90° anti-clockwise and maps points back', () => {
    const source = rgba([1, 2, 3, 4])
    const rotated = applyAvifTransforms(source, 2, 2, [{ type: 'irot', angle: 1 }])
    expect([rotated.width, rotated.height]).toEqual([2, 2])
    expect(gray(rotated.pixels)).toEqual([2, 4, 1, 3])
    expect(avifTransformedSize(130, 90, [{ type: 'irot', angle: 1 }])).toEqual({
      width: 90,
      height: 130,
    })
    expect(inverseAvifTransformPoint(0, 0, 2, 2, [{ type: 'irot', angle: 1 }])).toEqual({
      x: 1,
      y: 0,
      width: 2,
      height: 2,
    })
  })

  it('mirrors top-to-bottom and left-to-right', () => {
    const source = rgba([1, 2, 3, 4])
    expect(gray(applyAvifTransforms(source, 2, 2, [{ type: 'imir', axis: 0 }]).pixels)).toEqual([
      3, 4, 1, 2,
    ])
    expect(gray(applyAvifTransforms(source, 2, 2, [{ type: 'imir', axis: 1 }]).pixels)).toEqual([
      2, 1, 4, 3,
    ])
  })
})