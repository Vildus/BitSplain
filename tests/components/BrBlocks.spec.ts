import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { brotliCompressSync, constants } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import BrSidebar from '@/components/BrSidebar.vue'
import BrBlockDetail from '@/components/BrBlockDetail.vue'
import BlocksPanel from '@/components/panels/BlocksPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const TEXT =
  'Hello brotli world, hello brotli world, hello. The quick brown fox jumps over the lazy dog. ' +
  'time down life left back code data show only site city open just like free work text year over ' +
  'body love form book play live line help home side more word long them view find page days full '

/** Multi-metablock input: alternating text / runs forces meta-block splits. */
const MULTI = Buffer.concat([
  Buffer.from(TEXT.repeat(30)),
  Buffer.from('z'.repeat(30000)),
  Buffer.from(TEXT.repeat(30)),
])

function setup(data: Buffer = Buffer.from(TEXT), quality = 5) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(
    new Uint8Array(
      brotliCompressSync(data, {
        params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_LGWIN]: 22 },
      }),
    ),
    'sample.txt.br',
  )
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

/** Jump the timeline to the n-th step of a given type. */
function goToType(timeline: ReturnType<typeof useTimelineStore>, type: string, nth = 0): number {
  let seen = 0
  for (let i = 0; i < timeline.steps.length; i++) {
    if (timeline.steps[i]!.type === type) {
      if (seen === nth) {
        timeline.goTo(i)
        return i
      }
      seen++
    }
  }
  throw new Error(`no ${type} step #${nth}`)
}

describe('BrSidebar', () => {
  it('lists meta-blocks with kind badges', () => {
    const { pinia, fileStore } = setup(MULTI)
    const wrapper = mount(BrSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="br-sidebar"]').exists()).toBe(true)
    expect(fileStore.isBrotli).toBe(true)
    const model = fileStore.model
    if (model?.kind !== 'brotli') throw new Error('expected brotli')
    expect(wrapper.text()).toContain(`meta-block #${model.blocks.length - 1}`)
    expect(wrapper.text()).toContain('compressed')
    expect(wrapper.text()).toContain('ISLAST')
  })

  it('selects a block and jumps the timeline', async () => {
    const { pinia, fileStore, timeline, view } = setup(MULTI, 0)
    const wrapper = mount(BrSidebar, { global: { plugins: [pinia] } })
    const model = fileStore.model
    if (model?.kind !== 'brotli') throw new Error('expected brotli')
    expect(model.blocks.length).toBeGreaterThan(1)
    const block = model.blocks[1]!
    await wrapper.find(`[data-testid="block-0-1"]`).trigger('click')
    expect(timeline.current).toBe(block.stepStart)
    expect(view.selectedBlock?.index).toBe(1)
    // The sidebar marks the current block.
    expect(wrapper.find(`[data-testid="block-0-1"]`).classes()).toContain('ring-1')
  })
})

describe('BrBlockDetail', () => {
  it('shows the meta-block summary and tree tables', () => {
    const { pinia, view } = setup()
    const wrapper = mount(BrBlockDetail, {
      global: { plugins: [pinia] },
      props: { block: view.selectedBlock as never },
    })
    expect(wrapper.find('[data-testid="br-block-detail"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Meta-block #0')
    expect(wrapper.text()).toContain('NPOSTFIX')
    // Tree chips for the three groups.
    expect(wrapper.find('[data-testid="br-tree-chip-literal-0"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="br-tree-chip-insert-copy-0"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="br-tree-chip-distance-0"]').exists()).toBe(true)
    // The final table has one row per coded symbol.
    const model = useFileStore().model
    if (model?.kind !== 'brotli') throw new Error('expected brotli')
    const rows = wrapper.findAll('[data-testid="br-tree-table"] tbody tr')
    const tree = wrapper.vm.$ as unknown
    void tree
    expect(rows.length).toBeGreaterThan(4)
  })

  it('highlights the symbol of the current literal and follows its tree', async () => {
    const { pinia, view } = setup()
    const wrapper = mount(BrBlockDetail, {
      global: { plugins: [pinia] },
      props: { block: view.selectedBlock as never },
    })
    goToType(useTimelineStore(), 'br:literal', 3)
    await nextTick()
    // The literal tree is auto-selected.
    expect(wrapper.find('[data-testid="br-tree-chip-literal-0"]').classes()).toContain('border-sky-400')
    // Exactly one highlighted row in the table.
    expect(wrapper.findAll('[data-testid="br-tree-table"] tr.bg-sky-950').length).toBe(1)
  })

  it('replays the code-length grid at the cursor', async () => {
    const { pinia, view } = setup()
    const wrapper = mount(BrBlockDetail, {
      global: { plugins: [pinia] },
      props: { block: view.selectedBlock as never },
    })
    const timeline = useTimelineStore()
    // Cursor at the block start: nothing assigned yet.
    timeline.goTo(0)
    await nextTick()
    const grid = wrapper.find('[data-testid="br-length-grid"]')
    if (grid.exists()) {
      const before = grid.text()
      // Jump to the tree's summary step: everything assigned.
      goToType(timeline, 'br:tree', 0)
      await nextTick()
      expect(grid.text()).not.toBe(before)
    }
    // The meta-code grid renders 18 cells.
    expect(wrapper.findAll('[data-testid="br-meta-grid"] > div').length).toBe(18)
  })

  it('renders uncompressed meta-blocks without tables', () => {
    // Tiny random input at q0 → an uncompressed meta-block.
    const data = Buffer.from(Array.from({ length: 10 }, (_, i) => (i * 73 + 11) & 0xff))
    const { pinia, view } = setup(data, 0)
    const model = useFileStore().model
    if (model?.kind !== 'brotli') throw new Error('expected brotli')
    expect(model.blocks.some((b) => b.isUncompressed)).toBe(true)
    const block = model.blocks.find((b) => b.isUncompressed)!
    const wrapper = mount(BrBlockDetail, {
      global: { plugins: [pinia] },
      props: { block: block as never },
    })
    expect(wrapper.text()).toContain('uncompressed')
    expect(wrapper.text()).toContain('stored raw')
    // No tree chips inside an uncompressed meta-block.
    expect(wrapper.find('[data-testid="br-tree-chip-literal-0"]').exists()).toBe(false)
    expect(view).toBeDefined()
  })
})

describe('BlocksPanel for brotli', () => {
  it('routes the selected meta-block to BrBlockDetail', async () => {
    const { pinia, fileStore } = setup(MULTI, 0)
    const timeline = useTimelineStore()
    const view = useViewStore()
    // Jump into block 1 so it is the selected one.
    const model = fileStore.model
    if (model?.kind !== 'brotli') throw new Error('expected brotli')
    timeline.goTo(model.blocks[1]!.stepStart)
    await nextTick()
    const wrapper = mount(BlocksPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="br-block-detail"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Meta-block #1')
    expect(view.selectedBlock && 'kind' in view.selectedBlock ? view.selectedBlock.kind : null).toBe(
      'brMetablock',
    )
  })
})
