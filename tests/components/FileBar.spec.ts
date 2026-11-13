import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { describe, expect, it } from 'vitest'

import FileBar from '@/components/FileBar.vue'
import { setupStores } from '../helpers/store-helpers'

describe('FileBar', () => {
  it('shows the file name and summary stats', () => {
    const { pinia } = setupStores()
    const wrapper = mount(FileBar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="file-name"]').text()).toBe('fixture.gz')
    expect(wrapper.text()).toContain('1 member')
    expect(wrapper.text()).toContain('steps')
  })

  it('navigates back to the loader on "Load another file"', async () => {
    const { pinia } = setupStores()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/decode', component: { template: '<div />' } },
      ],
    })
    router.push('/decode')
    await router.isReady()
    const wrapper = mount(FileBar, {
      global: { plugins: [pinia, router] },
    })
    await wrapper.find('[data-testid="load-another"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/')
  })
})
