import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import StepInspector from '@/components/StepInspector.vue'
import { setupStores } from '../helpers/store-helpers'

describe('StepInspector', () => {
  it('renders the current step description and fields', async () => {
    const { pinia, timeline } = setupStores()
    timeline.goTo(0)
    const wrapper = mount(StepInspector, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="step-description"]').text()).toBeTruthy()
    expect(wrapper.text()).toContain('bit range')
    await wrapper.vm.$nextTick()
  })

  it('shows match details when the current step is a match', () => {
    const { pinia, timeline } = setupStores()
    const matchIndex = timeline.steps.findIndex((s) => s.type === 'deflate:token:match')
    expect(matchIndex).toBeGreaterThan(-1)
    timeline.goTo(matchIndex)
    const wrapper = mount(StepInspector, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('distance symbol')
    expect(wrapper.text()).toContain('length symbol')
  })

  it('renders nothing when there is no current step', () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const wrapper = mount(StepInspector, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="step-inspector"]').exists()).toBe(false)
  })
})
