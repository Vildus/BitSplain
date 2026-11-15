import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import BlockDetail from '@/components/BlockDetail.vue'
import type { BlockModel } from '@/lib/model'
import { useViewStore } from '@/stores/view-store'
import { makeGz } from '../helpers/gz'
import { setupStores } from '../helpers/store-helpers'

describe('BlockDetail', () => {
  it('shows block header info and stats for a dynamic block', () => {
    const { pinia, view: viewStore } = setupStores()
    const block = viewStore.selectedBlock!
    const wrapper = mount(BlockDetail, {
      props: { block: block as BlockModel },
      global: { plugins: [pinia] },
    })
    expect(wrapper.text()).toContain(`Block #${block.index}`)
    expect(wrapper.text()).toContain('BTYPE = 10')
    expect(wrapper.text()).toContain('bit range')
    expect(wrapper.text()).toContain('literals')
    expect(wrapper.text()).toContain('matches')
  })

  it('shows the three-step dynamic Huffman walkthrough', () => {
    const { pinia, view: viewStore } = setupStores()
    const wrapper = mount(BlockDetail, {
      props: { block: viewStore.selectedBlock as BlockModel },
      global: { plugins: [pinia] },
    })
    expect(wrapper.text()).toContain('step 1 — code-length alphabet')
    expect(wrapper.text()).toContain('step 2 — the code lengths')
    expect(wrapper.text()).toContain('step 3 — the final canonical tables')
  })

  it('renders the code-length cells from the lengths-complete step', () => {
    const { pinia, view: viewStore } = setupStores()
    const block = viewStore.selectedBlock!
    const wrapper = mount(BlockDetail, {
      props: { block: block as BlockModel },
      global: { plugins: [pinia] },
    })
    expect(wrapper.findAll('[data-testid^="cl-lit-"]').length).toBe(
      ((block as BlockModel).tables as { hlit: number }).hlit,
    )
    expect(wrapper.findAll('[data-testid^="cl-dist-"]').length).toBe(
      ((block as BlockModel).tables as { hdist: number }).hdist,
    )
  })

  it('shows stored block info for a level-0 file', () => {
    const { pinia, fileStore, view: viewStore } = setupStores(
      makeGz('stored payload bytes here', { level: 0 }),
      'stored.gz',
    )
    void fileStore
    const wrapper = mount(BlockDetail, {
      props: { block: viewStore.selectedBlock as BlockModel },
      global: { plugins: [pinia] },
    })
    expect(wrapper.text()).toContain('BTYPE = 00')
    expect(wrapper.text()).toContain('LEN and NLEN')
  })

  it('shows fixed Huffman info for a Z_FIXED file', () => {
    const { pinia, view: viewStore } = setupStores(
      makeGz('fixed huffman sample text text text', { strategy: 1 }),
      'fixed.gz',
    )
    const wrapper = mount(BlockDetail, {
      props: { block: viewStore.selectedBlock as BlockModel },
      global: { plugins: [pinia] },
    })
    expect(wrapper.text()).toContain('BTYPE = 01')
    expect(wrapper.text()).toContain('RFC 1951 §3.2.6')
    // fixed tables render: 288 litlen codes
    expect(wrapper.text()).toContain('288 codes')
  })

  it('highlights the decoded symbol in the CL table and its path in the tree', async () => {
    const { pinia, timeline, view } = setupStores()
    const clIndex = timeline.steps.findIndex((s) => s.type === 'deflate:dynamic:code-length')
    expect(clIndex).toBeGreaterThan(-1)
    timeline.goTo(clIndex)
    const step = timeline.steps[clIndex]!
    if (step.type !== 'deflate:dynamic:code-length') throw new Error('not a code-length step')
    const block = view.selectedBlock!
    expect(block.index).toBe(step.blockIndex)

    const wrapper = mount(BlockDetail, {
      props: { block: block as BlockModel },
      global: { plugins: [pinia] },
    })
    await wrapper.vm.$nextTick()

    // Table: the decoded symbol's row is highlighted.
    const row = wrapper.find(`[data-testid="huffman-row-${step.symbol}"]`)
    expect(row.exists()).toBe(true)
    expect(row.classes()).toContain('bg-sky-900/60')

    // Tree: the code path is lit up (highlighted edges + leaf).
    const tree = wrapper.findAll('[data-testid="huffman-tree"]').find((t) => t.find('svg').exists())
    expect(tree).toBeDefined()
    const litEdges = tree!
      .find('svg')
      .findAll('line')
      .filter((line) => line.attributes('stroke') === '#38bdf8')
    expect(litEdges.length).toBe(step.codeBinary.length)
    expect(tree!.find('svg').findAll('[fill="#0ea5e9"]').length).toBeGreaterThan(0)
  })

  it('highlights repeat operators (16/17/18) in the CL table and tree', async () => {
    const { pinia, timeline, view } = setupStores()
    const repeatIndex = timeline.steps.findIndex(
      (s) => s.type === 'deflate:dynamic:code-length-repeat',
    )
    expect(repeatIndex).toBeGreaterThan(-1)
    timeline.goTo(repeatIndex)
    const step = timeline.steps[repeatIndex]!
    if (step.type !== 'deflate:dynamic:code-length-repeat') throw new Error('not a repeat step')
    const block = view.selectedBlock!

    const wrapper = mount(BlockDetail, {
      props: { block: block as BlockModel },
      global: { plugins: [pinia] },
    })
    await wrapper.vm.$nextTick()

    // The op itself is the symbol that was decoded — its row highlights…
    const row = wrapper.find(`[data-testid="huffman-row-${step.op}"]`)
    expect(row.exists()).toBe(true)
    expect(row.classes()).toContain('bg-sky-900/60')
    // …and the tree shows its code path.
    const tree = wrapper.findAll('[data-testid="huffman-tree"]').find((t) => t.find('svg').exists())
    expect(tree).toBeDefined()
    const litEdges = tree!
      .find('svg')
      .findAll('line')
      .filter((line) => line.attributes('stroke') === '#38bdf8')
    expect(litEdges.length).toBeGreaterThan(0)
  })

  it('fills the code-lengths grid progressively and highlights the current segment', async () => {
    const { pinia, timeline } = setupStores()
    // Find a repeat operator step (paints a segment).
    const repeatIndex = timeline.steps.findIndex(
      (s) => s.type === 'deflate:dynamic:code-length-repeat',
    )
    const view = useViewStore()
    const wrapper = mount(BlockDetail, {
      props: { block: view.selectedBlock as BlockModel },
      global: { plugins: [pinia] },
    })
    // Before the table-building steps: the grid is blank.
    const countsIndex = timeline.steps.findIndex((s) => s.type === 'deflate:dynamic:counts')
    timeline.goTo(countsIndex)
    await wrapper.vm.$nextTick()
    const blank = wrapper.findAll('[data-testid^="cl-lit-"]').filter((c) =>
      c.classes().includes('border-dashed'),
    )
    expect(blank.length).toBeGreaterThan(0)

    // Step onto a code-length write: its cell fills and highlights.
    const writeIndex = timeline.steps.findIndex((s) => s.type === 'deflate:dynamic:code-length')
    timeline.goTo(writeIndex)
    await wrapper.vm.$nextTick()
    const writeStep = timeline.steps[writeIndex]!
    if (writeStep.type !== 'deflate:dynamic:code-length') throw new Error('unreachable')
    const cell = wrapper.find(`[data-testid="cl-lit-${writeStep.position}"]`)
    expect(cell.exists()).toBe(true)
    expect(cell.classes()).toContain('bg-sky-500')
    expect(cell.text()).toBe(String(writeStep.symbol))

    // Step onto a repeat op: the whole segment highlights.
    timeline.goTo(repeatIndex)
    await wrapper.vm.$nextTick()
    const repeatStep = timeline.steps[repeatIndex]!
    if (repeatStep.type !== 'deflate:dynamic:code-length-repeat') throw new Error('unreachable')
    const highlighted = wrapper.findAll('[data-testid^="cl-lit-"]').filter((c) =>
      c.classes().includes('bg-sky-500'),
    )
    expect(highlighted.length).toBe(repeatStep.repeat)
  })

  it('highlights the CL table row while the 3-bit lengths are read', async () => {
    const { pinia, timeline } = setupStores()
    const readIndex = timeline.steps.findIndex((s) => s.type === 'deflate:dynamic:cl-length')
    expect(readIndex).toBeGreaterThan(-1)
    timeline.goTo(readIndex)
    const view = useViewStore()
    const wrapper = mount(BlockDetail, {
      props: { block: view.selectedBlock as BlockModel },
      global: { plugins: [pinia] },
    })
    await wrapper.vm.$nextTick()
    const step = timeline.steps[readIndex]!
    if (step.type !== 'deflate:dynamic:cl-length') throw new Error('unreachable')
    const row = wrapper.find(`[data-testid="huffman-row-${step.symbol}"]`)
    expect(row.exists()).toBe(true)
    expect(row.classes()).toContain('bg-sky-900/60')
  })

  it('renders the litlen and dist trees without expanding anything', () => {
    const { pinia, view } = setupStores()
    const wrapper = mount(BlockDetail, {
      props: { block: view.selectedBlock as BlockModel },
      global: { plugins: [pinia] },
    })
    // No collapsible summaries remain; the trees are simply present.
    expect(wrapper.find('summary').exists()).toBe(false)
    expect(wrapper.findAllComponents({ name: 'HuffmanTree' }).length).toBeGreaterThanOrEqual(2)
  })

  it('renders the empty state when no block is selected', () => {
    const pinia = setupStores().pinia
    const wrapper = mount(BlockDetail, {
      props: { block: null },
      global: { plugins: [pinia] },
    })
    expect(wrapper.find('[data-testid="block-detail-empty"]').exists()).toBe(true)
  })
})
