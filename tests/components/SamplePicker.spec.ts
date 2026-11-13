import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import SamplePicker from '@/components/SamplePicker.vue'
import { SAMPLES } from '@/samples'

describe('SamplePicker', () => {
  it('renders a card for every sample', () => {
    const wrapper = mount(SamplePicker)
    for (const sample of SAMPLES) {
      expect(wrapper.find(`[data-testid="sample-${sample.id}"]`).exists()).toBe(true)
    }
    expect(wrapper.findAll('button').length).toBe(SAMPLES.length)
  })

  it('shows descriptions and tags', () => {
    const wrapper = mount(SamplePicker)
    expect(wrapper.text()).toContain(SAMPLES[0]!.description)
    expect(wrapper.text()).toContain('BTYPE=00')
  })

  it('emits the sample id on click', async () => {
    const wrapper = mount(SamplePicker)
    await wrapper.find('[data-testid="sample-dynamic"]').trigger('click')
    expect(wrapper.emitted('sample')).toEqual([['dynamic']])
  })
})
