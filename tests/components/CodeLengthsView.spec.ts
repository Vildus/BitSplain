import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import CodeLengthsView from '@/components/CodeLengthsView.vue'

describe('CodeLengthsView', () => {
  const props = {
    litLengths: [8, 8, 0, 0, 2, 2, 2, 0, 0, 1],
    distLengths: [1, 0, 0, 2],
    hlit: 10,
    hdist: 4,
  }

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
    expect(wrapper.find('[data-testid="cl-lit-0"]').classes()).toContain('bg-amber-950')
  })

  it('highlights the requested position', () => {
    const wrapper = mount(CodeLengthsView, {
      props: { ...props, highlightPosition: 5 },
    })
    expect(wrapper.find('[data-testid="cl-lit-5"]').classes()).toContain('bg-sky-500')
  })

  it('highlight positions count through the distance section', () => {
    const wrapper = mount(CodeLengthsView, {
      props: { ...props, highlightPosition: 11 },
    })
    // position 10 = dist 0, 11 = dist 1
    expect(wrapper.find('[data-testid="cl-dist-1"]').classes()).toContain('bg-sky-500')
  })
})
