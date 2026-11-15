import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import CodeLengthsView from '@/components/CodeLengthsView.vue'

const props = {
  litLengths: [8, 8, 0, 0, 2, 2, 2, 0, 0, 1],
  distLengths: [1, 0, 0, 2],
  hlit: 10,
  hdist: 4,
}

describe('CodeLengthsView', () => {
  it('renders one cell per symbol length', () => {
    const wrapper = mount(CodeLengthsView, { props })
    expect(wrapper.findAll('[data-testid^="cl-lit-"]').length).toBe(10)
    expect(wrapper.findAll('[data-testid^="cl-dist-"]').length).toBe(4)
  })

  it('shows the HLIT and HDIST counts', () => {
    const wrapper = mount(CodeLengthsView, { props })
    expect(wrapper.text()).toContain('HLIT = 10')
    expect(wrapper.text()).toContain('HDIST = 4')
  })

  it('renders zero-length cells dimmed', () => {
    const wrapper = mount(CodeLengthsView, { props })
    expect(wrapper.find('[data-testid="cl-lit-2"]').classes()).toContain('bg-slate-900')
    expect(wrapper.find('[data-testid="cl-lit-4"]').classes()).toContain('bg-sky-950')
  })

  it('highlights a single position via the range props', () => {
    const wrapper = mount(CodeLengthsView, {
      props: { ...props, highlightStart: 5, highlightLength: 1 },
    })
    expect(wrapper.find('[data-testid="cl-lit-5"]').classes()).toContain('bg-sky-500')
  })

  it('highlights whole repeat segments', () => {
    const wrapper = mount(CodeLengthsView, {
      props: { ...props, highlightStart: 2, highlightLength: 6 },
    })
    for (const i of [2, 3, 4, 5, 6, 7]) {
      expect(wrapper.find(`[data-testid="cl-lit-${i}"]`).classes()).toContain('bg-sky-500')
    }
    expect(wrapper.find('[data-testid="cl-lit-8"]').classes()).not.toContain('bg-sky-500')
  })

  it('highlight ranges count through the distance section', () => {
    const wrapper = mount(CodeLengthsView, {
      props: { ...props, highlightStart: 10, highlightLength: 2 },
    })
    // position 10 = dist 0, 11 = dist 1
    expect(wrapper.find('[data-testid="cl-dist-0"]').classes()).toContain('bg-sky-500')
    expect(wrapper.find('[data-testid="cl-dist-1"]').classes()).toContain('bg-sky-500')
  })

  it('leaves unrevealed cells blank (dashed, no number)', () => {
    const wrapper = mount(CodeLengthsView, {
      props: { ...props, revealedCount: 4 },
    })
    // The first 4 lit cells render their values…
    expect(wrapper.find('[data-testid="cl-lit-0"]').text()).toBe('8')
    expect(wrapper.find('[data-testid="cl-lit-3"]').text()).toBe('0')
    // …the rest are blank with dashed borders.
    for (const i of [4, 5, 9]) {
      const cell = wrapper.find(`[data-testid="cl-lit-${i}"]`)
      expect(cell.text()).toBe('')
      expect(cell.classes()).toContain('border-dashed')
    }
    // Distance cells are all beyond position 4.
    for (const i of [0, 1, 2, 3]) {
      expect(wrapper.find(`[data-testid="cl-dist-${i}"]`).classes()).toContain('border-dashed')
    }
  })

  it('reveals everything when revealedCount is absent', () => {
    const wrapper = mount(CodeLengthsView, { props })
    expect(wrapper.find('[data-testid="cl-lit-9"]').text()).toBe('1')
    expect(wrapper.find('[data-testid="cl-dist-3"]').text()).toBe('2')
    expect(wrapper.find('[data-testid="cl-lit-9"]').classes()).not.toContain('border-dashed')
  })
})
