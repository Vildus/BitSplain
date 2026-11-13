import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import WarningBanner from '@/components/WarningBanner.vue'

describe('WarningBanner', () => {
  it('renders the warning text', () => {
    const wrapper = mount(WarningBanner, { props: { warning: 'careful now' } })
    expect(wrapper.text()).toContain('careful now')
  })

  it('emits dismiss on click', async () => {
    const wrapper = mount(WarningBanner, { props: { warning: 'careful now' } })
    await wrapper.find('[data-testid="dismiss-warning"]').trigger('click')
    expect(wrapper.emitted('dismiss')).toHaveLength(1)
  })
})
