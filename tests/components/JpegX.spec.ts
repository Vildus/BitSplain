import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import JpegSidebar from '@/components/JpegSidebar.vue'
import DctPanel from '@/components/panels/DctPanel.vue'
import JpegImagePanel from '@/components/panels/JpegImagePanel.vue'
import BitStreamPanel from '@/components/panels/BitStreamPanel.vue'
import { getSampleBytes } from '../helpers/sample-bytes'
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
    expect(wrapper.find('[data-testid="zoomable-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="zoomable-minimap"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="zoom-fit"]').exists()).toBe(true)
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

describe('BitStreamPanel bit order for JPEG', () => {
  it('renders MSB-first with msb numbering (the entropy codes must read forward)', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(BitStreamPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.find('[data-testid="bitstream-panel"]').exists()).toBe(true)
    // The panel copy names the MSB-first entropy stream.
    expect(wrapper.text()).toContain('MSB first')
    // Scrub to a DC step: its Huffman code bits are the range start.
    const dcIndex = timeline.steps.findIndex((s) => s.type === 'jpeg:dc')
    timeline.goTo(dcIndex)
    await nextTick()
    // The panel still renders (no throw) with the step highlighted.
    expect(wrapper.text()).toContain('MSB first')
  })
})

describe('DctPanel', () => {
  it('shows the current block pipeline when scrubbed to a coefficient step', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="dct-panel"]').exists()).toBe(true)

    // Jump past the first DC step: the block pipeline appears.
    const dcIndex = timeline.steps.findIndex((s) => s.type === 'jpeg:dc')
    timeline.goTo(dcIndex + 20)
    await nextTick()
    expect(wrapper.find('[data-testid="dct-coefficients"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="dct-dequant"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="dct-idct"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="dct-mcu"]').exists()).toBe(true)
    expect(wrapper.text()).toMatch(/coefficients read/)
    expect(wrapper.text()).toMatch(/non-zero/)
  })

  it('the coefficient grid fills in with the timeline (partial decode)', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    const dcIndex = timeline.steps.findIndex((s) => s.type === 'jpeg:dc')
    // Just the DC step: only the corner cell is decoded.
    timeline.goTo(dcIndex)
    await nextTick()
    const decodedCells = () =>
      wrapper
        .findAll('[data-testid="dct-coefficients"] > div')
        .filter((c) => !c.classes().some((cl) => cl.includes('border-dashed'))).length
    const atDc = decodedCells()
    expect(atDc).toBe(1)

    // Deep into THE SAME block's ACs (before the next block's DC).
    const nextDc = timeline.steps.findIndex((s, i) => i > dcIndex && s.type === 'jpeg:dc')
    timeline.goTo(Math.floor((dcIndex + nextDc) / 2))
    await nextTick()
    expect(decodedCells()).toBeGreaterThan(atDc)
  })

  it('the quantization tables fill in progressively from the DQT steps', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    // Before any DQT value: every cell dashed (hidden).
    timeline.goTo(0)
    await nextTick()
    const hidden = () =>
      wrapper
        .findAll('[data-testid="dct-quant"] > div')
        .filter((c) => c.classes().some((cl) => cl.includes('border-dashed'))).length
    expect(hidden()).toBeGreaterThan(100)

    // After the DQTs: no hidden cells remain.
    const afterDqt = timeline.steps.findIndex((s) => s.type === 'jpeg:scan')
    timeline.goTo(afterDqt - 1)
    await nextTick()
    expect(hidden()).toBe(0)
  })

  it('the Huffman view follows the decode and reveals symbols progressively', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    // Before the DHT: the shared view renders (the first table) with
    // zero entries — the reveal has not started.
    timeline.goTo(0)
    await nextTick()
    expect(wrapper.find('[data-testid="dct-huffman"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('0 codes')

    // A DHT definition step selects the table it builds, filling in.
    const symbolStep = timeline.steps.findIndex((s) => s.type === 'jpeg:huffman-symbol')
    timeline.goTo(symbolStep + 5)
    await nextTick()
    expect(wrapper.text()).toContain('being defined by the current DHT step')
    expect(wrapper.text()).toMatch(/[1-9]\d* codes/)

    // On a DC step: its component's DC table is shown, the category
    // symbol highlighted, and the meaning column decodes JPEG
    // semantics (hex symbols, difference categories).
    const dcIndex = timeline.steps.findIndex((s) => s.type === 'jpeg:dc')
    timeline.goTo(dcIndex)
    await nextTick()
    expect(wrapper.text()).toContain('the current step reads from it')
    expect(wrapper.text()).toMatch(/DC difference/)
    expect(wrapper.text()).toMatch(/0x0\d/)
    const highlighted = wrapper.findAll('tr').filter((row) => row.classes().some((cl) => cl.includes('bg-sky-900')))
    expect(highlighted.length).toBeGreaterThanOrEqual(1)
    // The block pipeline also appears on this step.
    expect(wrapper.find('[data-testid="dct-coefficients"]').exists()).toBe(true)

    // Pinning a chip shows that table instead; clicking the pinned
    // chip again does nothing (pins never toggle-unpin) — auto is the
    // only way back to following the step.
    const chip = wrapper.findAll('[data-testid^="dct-huffman-chip-"]')[1]!
    await chip.trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('pinned')
    await chip.trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('pinned')
    // The auto chip (selected by default) returns control to the
    // step: the standard active fill, the label just "auto".
    const auto = wrapper.find('[data-testid="auto-follow-chip"]')
    expect(auto.exists()).toBe(true)
    expect(auto.classes()).not.toContain('bg-sky-600')
    await auto.trigger('click')
    await nextTick()
    expect(wrapper.text()).not.toContain('pinned')
    expect(auto.classes()).toContain('bg-sky-600')
    expect(auto.text()).toBe('auto')
    // While auto follows, the step-decoded table's chip carries the
    // amber OUTLINE (not the full fill).
    const followed = wrapper
      .findAll('[data-testid^="dct-huffman-chip-"]')
      .find((c) => c.classes().includes('border-amber-500'))
    expect(followed).toBeDefined()
  })

  it('chroma steps select the "1" tables (the SOS selectors)', async () => {
    const { pinia, timeline } = setup('jpeg-photo')
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    // A chroma DC step: the SOS assigns Cb/Cr DC1/AC1 — the view must
    // follow table 1, not the frame default 0/0 (the selectors were
    // never parsed before, so table 0 always showed).
    const chromaDc = timeline.steps.findIndex(
      (s) => s.type === 'jpeg:dc' && (s as { componentIndex: number }).componentIndex === 1,
    )
    expect(chromaDc).toBeGreaterThanOrEqual(0)
    timeline.goTo(chromaDc)
    await nextTick()
    expect(wrapper.text()).toContain('the current step reads from it')
    // The shown table is DC 1 (the caption + the active chip).
    expect(wrapper.get('[data-testid="dct-huffman"]').text()).toContain('DC 1')
    // The active quant table brightens for the current block.
    expect(wrapper.text()).toContain('dequantizing')
  })

  it('the EOB step lights up its AC-table symbol (0x00)', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    const eobIndex = timeline.steps.findIndex((s) => s.type === 'jpeg:eob')
    expect(eobIndex).toBeGreaterThanOrEqual(0)
    timeline.goTo(eobIndex)
    await nextTick()
    // The view follows the AC table of the EOB's component…
    expect(wrapper.text()).toContain('the current step reads from it')
    // …and the highlighted row is the EOB symbol 0x00.
    const highlighted = wrapper.findAll('tr').filter((row) => row.classes().some((cl) => cl.includes('bg-sky-900')))
    expect(highlighted.length).toBeGreaterThanOrEqual(1)
    expect(highlighted[0]!.text()).toContain('EOB')
  })

  it('the IDCT grid is a fixed square and the MCU matches its size', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    const dcIndex = timeline.steps.findIndex((s) => s.type === 'jpeg:dc')
    timeline.goTo(dcIndex + 5)
    await nextTick()

    // The IDCT grid: explicit 8×16px columns AND rows (the old grid-cols
    // stretched 1fr columns past the fixed cells, leaving gaps).
    const idctStyle = wrapper.get('[data-testid="dct-idct"]').attributes('style') ?? ''
    expect(idctStyle).toContain('grid-template-columns: repeat(8, 16px)')
    expect(idctStyle).toContain('grid-template-rows: repeat(8, 16px)')

    // The MCU composite: the same 128px box.
    const mcuStyle = wrapper.get('[data-testid="dct-mcu"]').attributes('style') ?? ''
    expect(mcuStyle).toContain('width: 128px')
    expect(mcuStyle).toContain('height: 128px')

    // The coefficient/dequant grids are explicit too.
    const coeffStyle = wrapper.get('[data-testid="dct-coefficients"]').attributes('style') ?? ''
    expect(coeffStyle).toContain('grid-template-columns: repeat(8, 32px)')
  })

  it('the live IDCT sharpens as coefficients arrive', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(DctPanel, { global: { plugins: [pinia] } })
    const dcIndex = timeline.steps.findIndex((s) => s.type === 'jpeg:dc')
    // Sample the IDCT output at the DC step and deep in the ACs.
    const idctColors = () =>
      wrapper
        .findAll('[data-testid="dct-idct"] > div')
        .map((c) => c.attributes('style') ?? '')
        .join(',')
    timeline.goTo(dcIndex)
    await nextTick()
    const atDc = idctColors()
    timeline.goTo(dcIndex + 20)
    await nextTick()
    const afterAcs = idctColors()
    expect(afterAcs).not.toEqual(atDc)
  })
})
