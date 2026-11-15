import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import OutputView from '@/components/OutputView.vue'
import { gzipModel, setupStores } from '../helpers/store-helpers'

function mountOutput(
  extra: {
    highlightStart?: number
    highlightEnd?: number
    highlightIsMatch?: boolean
    freshStart?: number
    freshEnd?: number
    sourceStart?: number
    sourceEnd?: number
    byteIsMatch?: Uint8Array | null
    byteStepIndex?: Uint32Array | null
  } = {},
) {
  const { fileStore } = setupStores()
  const isMatch = extra.highlightIsMatch ?? false
  return mount(OutputView, {
    props: {
      output: gzipModel(fileStore).output,
      byteIsMatch: extra.byteIsMatch ?? null,
      highlightStart: extra.highlightStart ?? 0,
      highlightEnd: extra.highlightEnd ?? 0,
      highlightIsMatch: isMatch,
      freshStart: extra.freshStart ?? (isMatch ? extra.highlightStart ?? 0 : extra.highlightStart ?? 0),
      freshEnd: extra.freshEnd ?? (isMatch ? extra.highlightStart ?? 0 : extra.highlightEnd ?? 0),
      sourceStart: extra.sourceStart ?? 0,
      sourceEnd: extra.sourceEnd ?? 0,
      byteStepIndex: extra.byteStepIndex ?? null,
    },
  })
}

describe('OutputView', () => {
  it('renders rows of decoded output characters', () => {
    const wrapper = mountOutput({ highlightStart: 0, highlightEnd: 1 })
    const rows = wrapper.findAll('[data-testid^="output-row-"]')
    expect(rows.length).toBeGreaterThan(2)
    const text = rows[0]!.text()
    expect(text).toMatch(/the quick brown fox|t/)
  })

  it('highlights fresh literal bytes in blue', () => {
    const wrapper = mountOutput({ highlightStart: 3, highlightEnd: 6 })
    const highlighted = wrapper.find('[data-testid="output-view"]').findAll('.bg-sky-600')
    expect(highlighted.length).toBe(3)
  })

  it('colors match-produced bytes amber', () => {
    const { fileStore } = setupStores()
    const wrapper = mountOutput({ byteIsMatch: fileStore.outputMeta!.byteIsMatch })
    expect(wrapper.findAll('.text-amber-300\\/80').length).toBeGreaterThan(0)
  })

  it('colors the current match amber and its copy source green', () => {
    const wrapper = mountOutput({
      highlightStart: 100,
      highlightEnd: 105,
      highlightIsMatch: true,
      sourceStart: 60,
      sourceEnd: 65,
    })
    // The match itself: amber.
    expect(wrapper.find('[data-testid="output-view"]').findAll('.bg-amber-500').length).toBe(5)
    // The source range it copies from: green.
    expect(wrapper.find('[data-testid="output-view"]').findAll('.bg-emerald-600').length).toBe(5)
  })

  it('lets the match win over the source when the ranges overlap', () => {
    // Overlapping copy: source 60..70, destination 65..75 → bytes 65..70
    // belong to both; amber (the match) must win there.
    const wrapper = mountOutput({
      highlightStart: 65,
      highlightEnd: 75,
      highlightIsMatch: true,
      sourceStart: 60,
      sourceEnd: 70,
    })
    const view = wrapper.find('[data-testid="output-view"]')
    expect(view.findAll('.bg-amber-500').length).toBe(10)
    // Only the non-overlapping part of the source stays green: 60..65.
    expect(view.findAll('.bg-emerald-600').length).toBe(5)
  })

  it('shows no source highlight for fresh bytes', () => {
    const wrapper = mountOutput({ highlightStart: 3, highlightEnd: 6, highlightIsMatch: false })
    expect(wrapper.find('[data-testid="output-view"]').findAll('.bg-emerald-600').length).toBe(0)
  })

  it('auto-follow scrolls to the step’s own output range, not the source', async () => {
    const wrapper = mountOutput({
      highlightStart: 500,
      highlightEnd: 505,
      highlightIsMatch: false,
      sourceStart: 0,
      sourceEnd: 0,
    })
    await wrapper.vm.$nextTick()
    const el = wrapper.find('[data-testid="output-view"]').element
    // Literal at byte 500 → row 7 → scrollTop = 7*20 - 3*20 = 80, not the top.
    expect(el.scrollTop).toBe(80)

    // A match writing bytes 2000..2006 copied from 1500: follow the
    // destination (row 31), never the source (row ~23) or the top.
    const matchWrapper = mountOutput({
      highlightStart: 2000,
      highlightEnd: 2006,
      highlightIsMatch: true,
      sourceStart: 1500,
      sourceEnd: 1506,
    })
    await matchWrapper.vm.$nextTick()
    const matchEl = matchWrapper.find('[data-testid="output-view"]').element
    expect(matchEl.scrollTop).toBe(Math.floor(2000 / 64) * 20 - 60)
  })

  it('auto-follow keeps following when the step changes', async () => {
    const wrapper = mountOutput({ highlightStart: 0, highlightEnd: 1 })
    await wrapper.vm.$nextTick()
    const el = wrapper.find('[data-testid="output-view"]').element
    expect(el.scrollTop).toBe(0)
    await wrapper.setProps({ highlightStart: 1280, highlightEnd: 1290, freshStart: 1280, freshEnd: 1290 })
    await wrapper.vm.$nextTick()
    // Byte 1280 → row 20 → scrollTop = 20*20 - 60 = 340.
    expect(el.scrollTop).toBe(340)
  })

  it('emits jump with the producing step index on click', async () => {
    const { fileStore } = setupStores()
    const byteStepIndex = fileStore.outputMeta!.byteStepIndex
    const target = 100
    const wrapper = mountOutput({ highlightStart: target, highlightEnd: target + 1, byteStepIndex })
    await wrapper.vm.$nextTick()
    // Click a character in the row containing byte 100 → row 1 (64 per row)
    const row = wrapper.find('[data-testid="output-row-1"]')
    const chars = row.findAll('span')
    // chars[0] is the offset column; char i is byte 64 + (i - 1)
    await chars[36]!.trigger('click') // byte 100
    expect(wrapper.emitted('jump')![0]).toEqual([byteStepIndex[100]!])
  })
})
