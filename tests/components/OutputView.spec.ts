import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import OutputView from '@/components/OutputView.vue'
import { setupStores } from '../helpers/store-helpers'

describe('OutputView', () => {
  it('renders rows of decoded output characters', () => {
    const { fileStore } = setupStores()
    const wrapper = mount(OutputView, {
      props: {
        output: fileStore.model!.output,
        byteIsMatch: null,
        highlightStart: 0,
        highlightEnd: 1,
        byteStepIndex: null,
      },
    })
    const rows = wrapper.findAll('[data-testid^="output-row-"]')
    expect(rows.length).toBeGreaterThan(2)
    const text = rows[0]!.text()
    expect(text).toMatch(/the quick brown fox|t/)
  })

  it('highlights the current output range', () => {
    const { fileStore } = setupStores()
    const wrapper = mount(OutputView, {
      props: {
        output: fileStore.model!.output,
        byteIsMatch: null,
        highlightStart: 3,
        highlightEnd: 6,
        byteStepIndex: null,
      },
    })
    // 3 highlighted chars inside the output area (the legend has one more).
    const highlighted = wrapper
      .find('[data-testid="output-view"]')
      .findAll('.bg-sky-600')
    expect(highlighted.length).toBe(3)
  })

  it('colors match-produced bytes amber', () => {
    const { fileStore } = setupStores()
    const wrapper = mount(OutputView, {
      props: {
        output: fileStore.model!.output,
        byteIsMatch: fileStore.outputMeta!.byteIsMatch,
        highlightStart: 0,
        highlightEnd: 0,
        byteStepIndex: null,
      },
    })
    expect(wrapper.findAll('.text-amber-300\\/80').length).toBeGreaterThan(0)
  })

  it('emits jump with the producing step index on click', async () => {
    const { fileStore } = setupStores()
    const byteStepIndex = fileStore.outputMeta!.byteStepIndex
    const target = 100
    const wrapper = mount(OutputView, {
      props: {
        output: fileStore.model!.output,
        byteIsMatch: null,
        highlightStart: target,
        highlightEnd: target + 1,
        byteStepIndex,
      },
    })
    await wrapper.vm.$nextTick()
    // Click a character in the row containing byte 100 → row 1 (64 per row)
    const row = wrapper.find('[data-testid="output-row-1"]')
    const chars = row.findAll('span')
    // chars[0] is the offset column; char i is byte 64 + (i - 1)
    await chars[36]!.trigger('click') // byte 100
    expect(wrapper.emitted('jump')![0]).toEqual([byteStepIndex[100]!])
  })
})
