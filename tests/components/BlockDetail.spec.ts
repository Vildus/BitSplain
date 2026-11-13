import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import BlockDetail from '@/components/BlockDetail.vue'
import { makeGz } from '../helpers/gz'
import { setupStores } from '../helpers/store-helpers'

describe('BlockDetail', () => {
  it('shows block header info and stats for a dynamic block', () => {
    const { pinia, view: viewStore } = setupStores()
    const block = viewStore.selectedBlock!
    const wrapper = mount(BlockDetail, {
      props: { block },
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
      props: { block: viewStore.selectedBlock },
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
      props: { block },
      global: { plugins: [pinia] },
    })
    expect(wrapper.findAll('[data-testid^="cl-lit-"]').length).toBe(block.tables.hlit)
    expect(wrapper.findAll('[data-testid^="cl-dist-"]').length).toBe(block.tables.hdist)
  })

  it('shows stored block info for a level-0 file', () => {
    const { pinia, fileStore, view: viewStore } = setupStores(
      makeGz('stored payload bytes here', { level: 0 }),
      'stored.gz',
    )
    void fileStore
    const wrapper = mount(BlockDetail, {
      props: { block: viewStore.selectedBlock },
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
      props: { block: viewStore.selectedBlock },
      global: { plugins: [pinia] },
    })
    expect(wrapper.text()).toContain('BTYPE = 01')
    expect(wrapper.text()).toContain('RFC 1951 §3.2.6')
    // fixed tables render: 288 litlen codes
    expect(wrapper.text()).toContain('288 codes')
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
