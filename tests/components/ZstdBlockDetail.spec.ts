import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import FseStateGrid from '@/components/FseStateGrid.vue'
import ZstdBlockDetail from '@/components/ZstdBlockDetail.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type { FseTableInfo } from '@/lib/zstd/fse'
import { getSampleBytes } from '../helpers/sample-bytes'

const smallTable: FseTableInfo = {
  accuracyLog: 3,
  states: [
    { symbol: 0, nbBits: 3, baseline: 0 },
    { symbol: 0, nbBits: 3, baseline: 8 },
    { symbol: 0, nbBits: 3, baseline: 16 },
    { symbol: 0, nbBits: 3, baseline: 24 },
    { symbol: 1, nbBits: 2, baseline: 0 },
    { symbol: 1, nbBits: 2, baseline: 4 },
    { symbol: 1, nbBits: 2, baseline: 8 },
    { symbol: 1, nbBits: 2, baseline: 12 },
  ],
  counts: [],
  maxSymbol: 1,
}

describe('FseStateGrid', () => {
  it('renders one cell per state', () => {
    const wrapper = mount(FseStateGrid, {
      props: { table: smallTable, revealedSymbols: 'all', activeStates: [] },
    })
    expect(wrapper.findAll('[data-testid^="fse-cell-"]')).toHaveLength(8)
  })

  it('hides cells whose symbols have not been revealed yet', () => {
    const wrapper = mount(FseStateGrid, {
      props: { table: smallTable, revealedSymbols: 1, activeStates: [] },
    })
    const cells = wrapper.findAll('[data-testid^="fse-cell-"]')
    // Symbol 0's cells are revealed (4 cells with a bold symbol);
    // symbol 1's cells show only the faint state index.
    expect(cells.filter((c) => c.find('span.text-\\[11px\\]').exists())).toHaveLength(4)
    expect(cells.filter((c) => c.find('span.text-\\[6px\\].text-slate-700').exists())).toHaveLength(4)
  })

  it('reveals everything with "all"', () => {
    const wrapper = mount(FseStateGrid, {
      props: { table: smallTable, revealedSymbols: 'all', activeStates: [] },
    })
    const cells = wrapper.findAll('[data-testid^="fse-cell-"]')
    expect(cells.filter((c) => c.find('span.text-\\[11px\\]').exists())).toHaveLength(8)
  })

  it('highlights the active state cell', () => {
    const wrapper = mount(FseStateGrid, {
      props: { table: smallTable, revealedSymbols: 'all', activeStates: [5] },
    })
    const active = wrapper.find('[data-testid="fse-cell-5"]')
    expect(active.classes()).toContain('ring-2')
    expect(active.classes()).toContain('ring-sky-400')
    // Others are not highlighted.
    expect(wrapper.find('[data-testid="fse-cell-0"]').classes()).not.toContain('ring-2')
  })

  it('colors cells by symbol (same symbol = same hue)', () => {
    const wrapper = mount(FseStateGrid, {
      props: { table: smallTable, revealedSymbols: 'all', activeStates: [] },
    })
    const cell0 = wrapper.find('[data-testid="fse-cell-0"]')
    const cell1 = wrapper.find('[data-testid="fse-cell-1"]')
    const cell4 = wrapper.find('[data-testid="fse-cell-4"]')
    // Cells of the same symbol share a background color.
    expect(cell0.attributes('style')).toContain('background-color')
    expect(cell0.attributes('style')).toBe(cell1.attributes('style'))
    // Different symbols differ.
    expect(cell0.attributes('style')).not.toBe(cell4.attributes('style'))
  })
})

describe('ZstdBlockDetail (grid + huffman views)', () => {
  function setupZstd(sampleId = 'zstd-dynamic') {
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.zst')
    const timeline = useTimelineStore()
    return { pinia, fileStore, timeline }
  }

  it('renders FSE grids for all three tables', () => {
    const { pinia } = setupZstd()
    const wrapper = mount(ZstdBlockDetail, {
      props: { block: firstBlock() },
      global: { plugins: [pinia] },
    })
    expect(wrapper.find('[data-testid="fse-grid-LL"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="fse-grid-OF"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="fse-grid-ML"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid^="fse-cell-"]').length).toBeGreaterThan(0)
  })

  it('highlights live states when the timeline is on a sequence', async () => {
    const { pinia, fileStore, timeline } = setupZstd()
    const seqIndex = fileStore.timelineSteps.findIndex((s) => s.type === 'zstd:sequence')
    expect(seqIndex).toBeGreaterThan(-1)
    timeline.goTo(seqIndex)
    const wrapper = mount(ZstdBlockDetail, {
      props: { block: firstBlock() },
      global: { plugins: [pinia] },
    })
    await nextTick()
    const step = fileStore.timelineSteps[seqIndex]!
    if (step.type !== 'zstd:sequence') throw new Error('unreachable')
    const llCell = wrapper.find(`[data-testid="fse-grid-LL"] [data-testid="fse-cell-${step.stateLL}"]`)
    expect(llCell.exists()).toBe(true)
    expect(llCell.classes()).toContain('ring-2')
    // The transition strip shows the state arithmetic.
    const strip = wrapper.find('[data-testid="fse-transitions"]')
    expect(strip.exists()).toBe(true)
    expect(strip.text()).toContain(`state ${step.stateLL}`)
  })

  it('highlights the fse-init states when stepping onto them', async () => {
    const { pinia, fileStore, timeline } = setupZstd()
    const initIndex = fileStore.timelineSteps.findIndex((s) => s.type === 'zstd:fse-init')
    if (initIndex === -1) return // sample without init steps (predefined tables only)
    timeline.goTo(initIndex)
    const wrapper = mount(ZstdBlockDetail, {
      props: { block: firstBlock() },
      global: { plugins: [pinia] },
    })
    await nextTick()
    const step = fileStore.timelineSteps[initIndex]!
    if (step.type !== 'zstd:fse-init') throw new Error('unreachable')
    const cell = wrapper.find(`[data-testid="fse-grid-LL"] [data-testid="fse-cell-${step.stateLL}"]`)
    expect(cell.exists()).toBe(true)
    expect(cell.classes()).toContain('ring-2')
  })

  it('shows the Huffman table with codes, sorted by weight, plus a tree', async () => {
    const { pinia } = setupZstd()
    const wrapper = mount(ZstdBlockDetail, {
      props: { block: firstBlock() },
      global: { plugins: [pinia] },
    })
    // Table rows exist with non-empty codes.
    const rows = wrapper.findAll('[data-testid^="zstd-huffman-row-"]')
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.text()).toMatch(/[01]/)
    }
    // Default sort is by weight (canonical).
    expect(wrapper.find('[data-testid="huffman-sort-weight"]').classes()).toContain('bg-sky-600')
    // Sort toggle works.
    await wrapper.find('[data-testid="huffman-sort-symbol"]').trigger('click')
    expect(wrapper.find('[data-testid="huffman-sort-symbol"]').classes()).toContain('bg-sky-600')
    // The tree renders (inside the open details element).
    expect(wrapper.findComponent({ name: 'HuffmanTree' }).exists()).toBe(true)
  })

  it('highlights the current literal in the Huffman table and tree', async () => {
    const { pinia, fileStore, timeline } = setupZstd()
    const litIndex = fileStore.timelineSteps.findIndex((s) => s.type === 'zstd:literal')
    if (litIndex === -1) return
    timeline.goTo(litIndex)
    const wrapper = mount(ZstdBlockDetail, {
      props: { block: firstBlock() },
      global: { plugins: [pinia] },
    })
    await nextTick()
    const step = fileStore.timelineSteps[litIndex]!
    if (step.type !== 'zstd:literal') throw new Error('unreachable')
    const row = wrapper.find(`[data-testid="zstd-huffman-row-${step.symbol}"]`)
    expect(row.exists()).toBe(true)
    expect(row.classes()).toContain('bg-sky-900/60')
    expect(wrapper.text()).toContain(`"${step.codeBinary}"`)
  })

  it('shows the weight-FSE grid and highlights the table row during weight decoding', async () => {
    const { pinia, fileStore, timeline } = setupZstd()
    // Pick a weight step for a symbol that ends up present in the table
    // (weight 0 = absent → no row to highlight).
    let weightIndex = -1
    for (let i = 0; i < fileStore.timelineSteps.length; i++) {
      const step = fileStore.timelineSteps[i]
      if (step?.type === 'zstd:huffman-weight' && step.symbol > 0) {
        weightIndex = i
        break
      }
    }
    if (weightIndex === -1) return
    timeline.goTo(weightIndex)
    const wrapper = mount(ZstdBlockDetail, {
      props: { block: firstBlock() },
      global: { plugins: [pinia] },
    })
    await nextTick()
    // The weight compression FSE grids appear only during weight decoding.
    expect(wrapper.find('[data-testid="weight-fse-grid"]').exists()).toBe(true)
    const step = fileStore.timelineSteps[weightIndex]!
    if (step.type !== 'zstd:huffman-weight') throw new Error('unreachable')
    // TWO stacked grids — one per interleaved state stream.
    expect(wrapper.find('[data-testid="weight-stream-1"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="weight-stream-2"]').exists()).toBe(true)
    // The live state cell is highlighted in the LIVE stream's grid.
    const liveGrid = wrapper.find(`[data-testid="weight-stream-${step.stateIndex}"]`)
    const cell = liveGrid.find(
      `[data-testid="fse-cell-${step.state}"]`,
    )
    expect(cell.exists()).toBe(true)
    expect(cell.classes()).toContain('ring-2')
    // The sibling stream's grid shows its parked state (amber ring).
    const sibling = step.stateIndex === 1 ? 2 : 1
    const siblingGrid = wrapper.find(`[data-testid="weight-stream-${sibling}"]`)
    const parkedCells = siblingGrid
      .findAll('[data-testid^="fse-cell-"]')
      .filter((c) => c.classes().includes('ring-amber-400/50'))
    expect(parkedCells.length).toBeGreaterThan(0)
    // The region strip visualizes what the header byte covers.
    expect(wrapper.find('[data-testid="weights-region-strip"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('table ')
    expect(wrapper.text()).toContain('bitstream ')
    // The Huffman table row for the symbol being weighed lights up.
    const row = wrapper.find(`[data-testid="zstd-huffman-row-${step.weightIndex}"]`)
    expect(row.exists()).toBe(true)
    expect(row.classes()).toContain('bg-violet-900/60')
    // Away from weight steps the grid disappears.
    const seqIndex = fileStore.timelineSteps.findIndex((s) => s.type === 'zstd:sequence')
    timeline.goTo(seqIndex)
    await nextTick()
    expect(wrapper.find('[data-testid="weight-fse-grid"]').exists()).toBe(false)
  })

  it('shows a meaning column in the Huffman table', () => {
    const { pinia } = setupZstd()
    const wrapper = mount(ZstdBlockDetail, {
      props: { block: firstBlock() },
      global: { plugins: [pinia] },
    })
    expect(wrapper.text()).toContain('meaning')
    // Printable symbols render as literal meanings.
    expect(wrapper.text()).toMatch(/literal/)
  })

  it('fills the grid progressively across fse-count steps', async () => {
    const { pinia, fileStore, timeline } = setupZstd()
    const countIndex = fileStore.timelineSteps.findIndex((s) => s.type === 'zstd:fse-count')
    if (countIndex === -1) return // predefined tables only in this sample
    // Before the count steps: grid (mostly) empty.
    const tableIndex = fileStore.timelineSteps.findIndex(
      (s) => s.type === 'zstd:fse-table' && s.which === (fileStore.timelineSteps[countIndex] as { which: 'LL' | 'OF' | 'ML' }).which,
    )
    timeline.goTo(tableIndex)
    const wrapper = mount(ZstdBlockDetail, {
      props: { block: firstBlock() },
      global: { plugins: [pinia] },
    })
    await nextTick()
    const before = wrapper.findAll('[data-testid^="fse-cell-"]').filter((c) => c.find('span.text-\\[11px\\]').exists()).length
    // Step onto the count steps.
    timeline.goTo(countIndex + 1)
    await nextTick()
    const after = wrapper.findAll('[data-testid^="fse-cell-"]').filter((c) => c.find('span.text-\\[11px\\]').exists()).length
    expect(after).toBeGreaterThanOrEqual(before)
  })
})

function firstBlock() {
  const fileStore = useFileStore()
  const model = fileStore.model
  if (model?.kind !== 'zstd') throw new Error('expected zstd')
  return model.frames[0]!.blocks[0]!
}
