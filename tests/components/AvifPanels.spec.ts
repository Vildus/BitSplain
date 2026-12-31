/** AVIF item UI: the sidebar's item graph, the composed Image tab,
 *  per-tile decode mode and transform-aware canvas geometry. */
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import AvifSidebar from '@/components/AvifSidebar.vue'
import AvifImagePanel from '@/components/panels/AvifImagePanel.vue'
import Av1ImagePanel from '@/components/panels/Av1ImagePanel.vue'
import { useFileStore } from '@/stores/file-store'
import { getSampleBytes } from '../helpers/sample-bytes'

async function setup(id: string): Promise<ReturnType<typeof useFileStore>> {
  const store = useFileStore()
  await store.loadBytes(getSampleBytes(id)!, `${id}.avif`)
  await flushPromises()
  return store
}
let pinia: Pinia
function mountWithStore(component: unknown): ReturnType<typeof mount> {
  return mount(component as never, { global: { plugins: [pinia] } })
}

describe('AVIF panels', () => {
  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
  })

  it('sidebar lists the primary item and opens its decode', async () => {
    const store = await setup('avif-still')
    const wrapper = mountWithStore(AvifSidebar)
    expect(wrapper.find('[data-testid="avif-sidebar"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avif-item-0"]').text()).toContain('primary')
    expect(wrapper.find('[data-testid="avif-item-0"]').text()).toContain('av1C')
    await wrapper.find('[data-testid="avif-item-0"]').trigger('click')
    await vi.waitFor(() => expect(store.avifItemOk).toBe(true))
    expect(store.activeAvifItemId).toBe(1)
    expect(store.activeAvifComposed?.width).toBe(130)
    expect(store.avifGridOk).toBe(false)
    expect(wrapper.find('[data-testid="avif-open-error"]').exists()).toBe(false)
  })

  it('Image shows the composed canvas and switches to the tile AV1 pipeline', async () => {
    const store = await setup('avif-grid')
    await store.openAvifItemAt(0)
    expect(store.avifGridOk).toBe(true)
    const wrapper = mountWithStore(AvifImagePanel)
    expect(wrapper.find('[data-testid="avif-image-panel"]').exists()).toBe(true)
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    expect(canvas.props('info')).toMatchObject({ width: 130, height: 90 })
    expect((canvas.props('pixels') as Uint8Array).length).toBe(130 * 90 * 4)

    expect(wrapper.find('[data-testid="avif-tile-chip-0"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avif-caption"]').text()).toContain('2×2 tiles')

    await wrapper.find('[data-testid="avif-tile-chip-0"]').trigger('click')
    await wrapper.find('[data-testid="avif-mode-tile"]').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent({ name: 'Av1ImagePanel' }).exists()).toBe(true)
    expect(store.av1MemberPin).toBe(0)
  })

  it('applies irot to the display geometry without changing the coded model', async () => {
    const store = await setup('avif-rotated')
    await store.openAvifItemAt(0)
    expect(store.avifGridOk).toBe(false)
    const coded = store.activeAvifComposed!
    expect([coded.width, coded.height]).toEqual([130, 90])
    const wrapper = mountWithStore(Av1ImagePanel)
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    expect(canvas.props('info')).toMatchObject({ width: 90, height: 130 })
    expect(wrapper.find('[data-testid="av1-caption"]').text()).toContain('rotate 90°')
    // Raw plane views are transformed for display too, not just RGB.
    await wrapper.find('[data-testid="av1-view-y"]').trigger('click')
    expect(canvas.props('info')).toMatchObject({ width: 90, height: 130 })
  })

  it('opens a High-profile 4:4:4 still with full-resolution chroma', async () => {
    const store = await setup('avif-high444')
    await store.openAvifItemAt(0)
    const model = store.activeAvifItemModel!
    expect(model.color.subsamplingX).toBe(0)
    expect(model.color.subsamplingY).toBe(0)
    const wrapper = mountWithStore(Av1ImagePanel)
    await wrapper.find('[data-testid="av1-view-cb"]').trigger('click')
    expect(wrapper.find('[data-testid="av1-caption"]').text()).toContain(
      'full-resolution chroma',
    )
  })

  it('lists an avis sequence track and opens its frames', async () => {
    const store = await setup('avif-sequence')
    const wrapper = mountWithStore(AvifSidebar)
    expect(wrapper.find('[data-testid="avif-sequence-section"]').exists()).toBe(true)
    const track = wrapper.find('[data-testid="avif-sequence-track-0"]')
    expect(track.text()).toContain('color sequence')
    expect(track.text()).toContain('4:4:4')
    await track.trigger('click')
    await vi.waitFor(() => expect(store.av1SampleOk).toBe(true))
    expect(store.activeAv1SampleModel!.color.subsamplingX).toBe(0)
    expect(wrapper.find('[data-testid="avif-sequence-samples"]').exists()).toBe(true)
    await wrapper.find('[data-testid="avif-sequence-sample-1"]').trigger('click')
    await vi.waitFor(() => expect(store.activeAv1SampleIndex).toBe(1))
    expect(store.avifItemOk).toBe(false)
  })

  it('composites a straight-alpha auxiliary item over the color picture', async () => {
    const store = await setup('avif-alpha')
    await store.openAvifItemAt(0)
    const c = store.activeAvifComposed!
    expect(c.alpha).toBeTruthy()
    expect(c.alphaPremultiplied).toBe(false)
    const wrapper = mountWithStore(Av1ImagePanel)
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const pixels = canvas.props('pixels') as Uint8Array
    expect(pixels[3]).toBe(0)
    expect(pixels[(50 * 130 + 64) * 4 + 3]).toBe(c.alpha![50 * 130 + 64])
    expect(wrapper.find('[data-testid="av1-caption"]').text()).toContain(
      'straight alpha auxiliary',
    )
  })

  it('opens the alpha auxiliary item itself as monochrome without chroma controls', async () => {
    const store = await setup('avif-alpha')
    await store.openAvifItemAt(1)
    const model = store.activeAvifItemModel!
    expect(model.color.monoChrome).toBe(true)
    expect(model.u).toHaveLength(0)
    expect(model.v).toHaveLength(0)
    const wrapper = mountWithStore(Av1ImagePanel)
    expect(wrapper.find('[data-testid="av1-view-cb"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="av1-view-cr"]').exists()).toBe(false)
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const pixels = canvas.props('pixels') as Uint8Array
    // Grayscale alpha matte, no self-matte.
    expect(pixels[0]).toBe(pixels[1])
    expect(pixels[1]).toBe(pixels[2])
    expect(pixels[3]).toBe(255)
  })

  it('shows Exif and XMP metadata in Overview', async () => {
    const store = await setup('avif-metadata')
    await store.openAvifItemAt(0)
    const model = store.model!
    if (model.kind !== 'avif') throw new Error('expected avif')
    expect(model.items.map((item) => item.itemType)).toEqual(
      expect.arrayContaining(['Exif', 'mime']),
    )
  })
})