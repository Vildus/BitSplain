import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import Lz77Window from '@/components/Lz77Window.vue'
import { gzipModel, setupStores } from '../helpers/store-helpers'

describe('Lz77Window', () => {
  it('shows the waiting hint when no match is active', () => {
    const { fileStore } = setupStores()
    const wrapper = mount(Lz77Window, {
      props: {
        output: gzipModel(fileStore).output,
        byteIsMatch: null,
        match: null,
        position: 100,
      },
    })
    expect(wrapper.text()).toContain('No match is active')
  })

  it('renders the window map with buckets', () => {
    const { fileStore } = setupStores()
    const output = gzipModel(fileStore).output
    const wrapper = mount(Lz77Window, {
      props: { output, byteIsMatch: null, match: null, position: 200 },
    })
    expect(wrapper.findAll('rect').length).toBeGreaterThanOrEqual(512)
  })

  it('shows distance, length and the copied text for a match', () => {
    const { fileStore } = setupStores()
    const output = gzipModel(fileStore).output
    // Find a real match step for realistic values.
    const matchStep = gzipModel(fileStore).steps.find((s) => s.type === 'deflate:token:match')!
    if (matchStep.type !== 'deflate:token:match') throw new Error('no match step')
    const wrapper = mount(Lz77Window, {
      props: {
        output,
        byteIsMatch: null,
        match: {
          distance: matchStep.distance,
          length: matchStep.length,
          outputStart: matchStep.outputStart,
        },
        position: 0,
      },
    })
    expect(wrapper.text()).toContain(`${matchStep.distance} bytes back`)
    expect(wrapper.text()).toContain(`${matchStep.length} bytes`)
    expect(wrapper.text()).toContain('source')
    expect(wrapper.text()).toContain('writes')
  })

  it('explains overlapping copies', () => {
    const { fileStore } = setupStores()
    const output = gzipModel(fileStore).output
    const wrapper = mount(Lz77Window, {
      props: {
        output,
        byteIsMatch: null,
        match: { distance: 3, length: 10, outputStart: 100 },
        position: 0,
      },
    })
    expect(wrapper.text()).toContain('overlap')
    expect(wrapper.text()).toContain('run trick')
  })

  it('renders the current position marker', () => {
    const { fileStore } = setupStores()
    const wrapper = mount(Lz77Window, {
      props: {
        output: gzipModel(fileStore).output,
        byteIsMatch: null,
        match: null,
        position: 50,
      },
    })
    expect(wrapper.text()).toContain('current position')
  })
})
