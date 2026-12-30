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
function oracle(name: 'still' | 'grid' | 'irot' | 'imir'): { width: number; height: number; sha256: string } {
  return JSON.parse(readFileSync(join(dir, 'oracle.json'), 'utf8'))[name]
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

  it('rejects alpha and clean-aperture items by name', async () => {
    const alpha = await open('avif-alpha')
    expect(await alpha.openAvifItemAt(0)).toBe(false)
    expect(alpha.avifOpenError).toMatch(/alpha auxiliary images are not implemented/i)
    expect(alpha.activeAvifItemModel).toBeNull()

    const clap = await open('avif-clap')
    expect(await clap.openAvifItemAt(0)).toBe(false)
    expect(clap.avifOpenError).toMatch(/clap/i)
    expect(clap.activeAvifItemModel).toBeNull()
  })

  it('recognizes the avis brand without treating the file as a movie', () => {
    const model = decodeAvif(bytes('avif-sequence'), 'avif-sequence.avif')
    expect(model.sequenceBrand).toBe(true)
    expect(model.items.length).toBeGreaterThan(0)
    expect(avifPrimaryItem(model)).toBeTruthy()
    expect(avifItemDimensions(avifPrimaryItem(model)!)).toEqual({ width: 130, height: 90 })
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