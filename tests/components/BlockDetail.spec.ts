import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import BlockDetail from '@/components/BlockDetail.vue'
import type { BlockModel } from '@/lib/model'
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
      (block.tables as { hlit: number }).hlit,
    )
    expect(wrapper.findAll('[data-testid^="cl-dist-"]').length).toBe(
      (block.tables as { hdist: number }).hdist,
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

  it('renders the empty state when no block is selected', () => {
    const pinia = setupStores().pinia
    const wrapper = mount(BlockDetail, {
      props: { block: null },
      global: { plugins: [pinia] },
    })
    expect(wrapper.find('[data-testid="block-detail-empty"]').exists()).toBe(true)
  })
})
