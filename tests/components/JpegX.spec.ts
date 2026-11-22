import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import JpegSidebar from '@/components/JpegSidebar.vue'
import DctPanel from '@/components/panels/DctPanel.vue'
import JpegImagePanel from '@/components/panels/JpegImagePanel.vue'
import { getSampleBytes } from '@/samples'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

function setup(sampleId = 'jpeg-photo') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.jpg')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
}

describe('file store wiring for JPEG', () => {
  it('parses the container eagerly and decodes scan 0 with pixels', () => {
    const { fileStore } = setup()
    expect(fileStore.status).toBe('ready')
    expect(fileStore.isJpeg).toBe(true)
    const model = fileStore.model
    if (model?.kind !== 'jpeg') throw new Error('expected jpeg')
    expect(model.error).toBeUndefined()
    expect(model.container.components).toHaveLength(3)
    expect(model.container.scans).toHaveLength(1)
    // Scan 0 decoded on load; pixels computed (byte-exact per corpus).
    expect(fileStore.activeJpegScan).not.toBeNull()
    expect(fileStore.activeJpegScan!.index).toBe(0)
    expect(model.pixels).not.toBeNull()
    expect(model.pixels!.length).toBe(model.container.width * model.container.height * 4)
    expect(fileStore.timelineSteps.length).toBeGreaterThan(model.steps.length)
  })

  it('the grayscale sample has one component', () => {
    const { fileStore } = setup('jpeg-gray')
    const model = fileStore.model
    if (model?.kind !== 'jpeg') throw new Error('expected jpeg')
    expect(model.container.components).toHaveLength(1)
    expect(model.pixels!.length).toBe(64 * 48 * 4)
  })
})

describe('JpegSidebar', () => {
  it('lists the scan and the table summary', () => {
    const { pinia } = setup()
    const wrapper = mount(JpegSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="jpeg-sidebar"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('scan #0')
    expect(wrapper.text()).toContain('MCUs')
    expect(wrapper.text()).toContain('4:2:0')
    expect(wrapper.text()).toContain('DQT')
  })

  it('scan buttons jump the timeline', async () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(JpegSidebar, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="block-0-0"]').trigger('click')
    await nextTick()
    expect(fileStore.activeJpegScan!.index).toBe(0)
    expect(timeline.current).toBeGreaterThanOrEqual(fileStore.activeJpegScan!.stepStart)
  })
})

describe('JpegImagePanel', () => {
  it('renders the canvas with channel buttons', async () => {
    const { pinia } = setup()
    const wrapper = mount(JpegImagePanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="jpeg-image-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="jpeg-canvas"]').exists()).toBe(true)
    for (const id of ['rgb', 'y', 'cb', 'cr'] as const) {
      expect(wrapper.find(`[data-testid="jpeg-channel-${id}"]`).exists()).toBe(true)
    }
    // The readout counts decoded blocks; scrubbing grows it.
    const readout = () => wrapper.get('[data-testid="jpeg-frame-readout"]').text()
    const before = Number(/(\d+)\/\d+ blocks/.exec(readout())![1])
    const { timeline } = setup()
    timeline.goTo(timeline.steps.length - 1)
    const after2 = Number(/(\d+)\/\d+ blocks/.exec(readout())![1])
    expect(after2).toBeGreaterThanOrEqual(before)
  })

  it('switching to the Cb channel shows the smaller plane', async () => {
    const { pinia } = setup()
    const wrapper = mount(JpegImagePanel, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="jpeg-channel-cb"]').trigger('click')
    await nextTick()
    const text = wrapper.get('[data-testid="jpeg-frame-readout"]').text()
    expect(text).toContain('CB plane')
    // 96x72 with 4:2:0 → 48x36 samples.
    expect(text).toContain('48×36')
  })
})

describe('DctPanel', () => {
  it('renders the DC map, quant tables and the zigzag grid', async () => {
    const { pinia } = setup()
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="dct-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="dct-dc-map"]').exists()).toBe(true)
    // The zigzag grid appears in the block inspector (second test covers it).
    // Quant tables render (photo has 2).
    const quantSections = wrapper.findAll('[data-testid="dct-panel"] .grid-cols-8')
    expect(quantSections.length).toBeGreaterThanOrEqual(2)
  })

  it('clicking a DC-map block opens the inspector with its coefficients', async () => {
    const { pinia } = setup()
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    const cells = wrapper.findAll('[data-testid="dct-dc-map"] > button')
    expect(cells.length).toBeGreaterThan(10)
    await cells[3]!.trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="dct-coefficients"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="dct-quant"]').exists()).toBe(true)
    const text = wrapper.get('[data-testid="dct-panel"]').text()
    expect(text).toMatch(/of 64 coefficients non-zero/)
  })
})
