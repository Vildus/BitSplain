import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import SamplePicker from '@/components/SamplePicker.vue'
import { SAMPLE_GROUPS, SAMPLES } from '@/samples'

describe('SamplePicker', () => {
  it('renders a card for every sample with all selected by default', () => {
    const wrapper = mount(SamplePicker)
    for (const sample of SAMPLES) {
      expect(wrapper.find(`[data-testid="sample-${sample.id}"]`).exists()).toBe(true)
    }
    expect(wrapper.findAll('[data-sample-card]').length).toBe(SAMPLES.length)
    const all = wrapper.find('[data-testid="sample-group-all"]')
    expect(all.attributes('aria-pressed')).toBe('true')
    expect(all.classes()).toContain('bg-sky-600')
    for (const group of SAMPLE_GROUPS) {
      expect(wrapper.find(`[data-testid="sample-group-${group.id}"]`).exists()).toBe(true)
    }
  })

  it('filters to one category and restores all, with one highlighted chip', async () => {
    const wrapper = mount(SamplePicker)
    const images = wrapper.find('[data-testid="sample-group-images"]')
    await images.trigger('click')

    const expected = SAMPLES.filter((s) => s.group === 'images')
    expect(wrapper.findAll('[data-sample-card]').length).toBe(expected.length)
    for (const sample of expected) {
      expect(wrapper.find(`[data-testid="sample-${sample.id}"]`).exists()).toBe(true)
    }
    expect(wrapper.find('[data-testid="sample-stored"]').exists()).toBe(false)
    expect(images.attributes('aria-pressed')).toBe('true')
    expect(images.classes()).toContain('bg-sky-600')
    expect(wrapper.find('[data-testid="sample-group-all"]').attributes('aria-pressed')).toBe('false')

    await wrapper.find('[data-testid="sample-group-all"]').trigger('click')
    expect(wrapper.findAll('[data-sample-card]').length).toBe(SAMPLES.length)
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