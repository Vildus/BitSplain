import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import OutputPanel from '@/components/panels/OutputPanel.vue'
import { gzipModel, setupStores } from '../helpers/store-helpers'

describe('OutputPanel', () => {
  it('renders the output view with the legend', () => {
    const { pinia } = setupStores()
    const wrapper = mount(OutputPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="output-view"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('source the current match copies from')
  })

  it('colors the match amber and its source green when stepped onto a match', async () => {
    const { pinia, fileStore, timeline } = setupStores()
    const wrapper = mount(OutputPanel, { global: { plugins: [pinia] } })

    const matchIndex = timeline.steps.findIndex((s) => s.type === 'deflate:token:match')
    expect(matchIndex).toBeGreaterThan(-1)
    timeline.goTo(matchIndex)
    await wrapper.vm.$nextTick()

    const matchStep = gzipModel(fileStore).steps[matchIndex]!
    if (matchStep.type !== 'deflate:token:match') throw new Error('not a match step')

    const view = wrapper.find('[data-testid="output-view"]')
    expect(view.findAll('.bg-amber-500').length).toBe(matchStep.length)
    // The source range is distance bytes back, length bytes long.
    expect(view.findAll('.bg-emerald-600').length).toBeGreaterThan(0)
    // Auto-follow scrolls both ranges into the rendered window.
    expect(wrapper.text()).not.toContain('No output')
  })

  it('colors fresh literal steps blue, not amber or green', async () => {
    const { pinia, timeline } = setupStores()
    const wrapper = mount(OutputPanel, { global: { plugins: [pinia] } })
    const litIndex = timeline.steps.findIndex((s) => s.type === 'deflate:token:literal')
    timeline.goTo(litIndex)
    await wrapper.vm.$nextTick()
    const view = wrapper.find('[data-testid="output-view"]')
    expect(view.findAll('.bg-sky-600').length).toBe(1)
    expect(view.findAll('.bg-amber-500').length).toBe(0)
    expect(view.findAll('.bg-emerald-600').length).toBe(0)
  })
})
