import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import MemberTree from '@/components/MemberTree.vue'
import { setupStores } from '../helpers/store-helpers'

describe('MemberTree', () => {
  function mountTree() {
    const { pinia, fileStore, timeline } = setupStores()
    const wrapper = mount(MemberTree, {
      props: {
        members: fileStore.model!.members,
        selectedBlockKey: null,
        currentBlockKey: null,
      },
      global: { plugins: [pinia] },
    })
    return { wrapper, fileStore, timeline }
  }

  it('lists members with their blocks', () => {
    const { wrapper } = mountTree()
    expect(wrapper.text()).toContain('Member #0')
    expect(wrapper.find('[data-testid="block-0-0"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('dynamic Huffman')
  })

  it('shows block stats and output sizes', () => {
    const { wrapper } = mountTree()
    expect(wrapper.text()).toContain('lit')
    expect(wrapper.text()).toContain('match')
  })

  it('emits select with member and block indices', async () => {
    const { wrapper } = mountTree()
    await wrapper.find('[data-testid="block-0-0"]').trigger('click')
    expect(wrapper.emitted('select')).toEqual([[0, 0]])
  })

  it('marks the block containing the current step with "here"', async () => {
    const { wrapper, timeline } = mountTree()
    timeline.goTo(30)
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('◀ here')
  })
})
