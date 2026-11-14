import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import MemberTree from '@/components/MemberTree.vue'
import { gzipModel, setupStores } from '../helpers/store-helpers'

describe('MemberTree', () => {
  function mountTree(selectedBlockKey: string | null = null) {
    const { pinia, fileStore } = setupStores()
    const wrapper = mount(MemberTree, {
      props: {
        members: gzipModel(fileStore).members,
        selectedBlockKey,
      },
      global: { plugins: [pinia] },
    })
    return { wrapper }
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

  it('rings the focused block (selection follows the timeline)', () => {
    const { wrapper } = mountTree('0:0')
    const focused = wrapper.find('[data-testid="block-0-0"]')
    expect(focused.classes()).toContain('ring-1')
    expect(focused.classes()).toContain('ring-amber-400')
    // Without a focused block, no ring is shown.
    const { wrapper: unselected } = mountTree(null)
    expect(unselected.find('[data-testid="block-0-0"]').classes()).not.toContain('ring-1')
  })

  it('marks members with errors and trailer status', () => {
    const { wrapper } = mountTree()
    expect(wrapper.text()).toContain('CRC')
    expect(wrapper.text()).toContain('ISIZE')
  })
})
