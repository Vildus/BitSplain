/** AV1 keyframe UI: the lazy sample model drives the Image, Codes and
 *  EC panels; inter samples open through the reference chain. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import Av1CodesPanel from '@/components/panels/Av1CodesPanel.vue'
import Av1EcPanel from '@/components/panels/Av1EcPanel.vue'
import Av1ImagePanel from '@/components/panels/Av1ImagePanel.vue'
import { av1DisplayPixels } from '@/lib/av1/display'
import { av1SymbolFieldName } from '@/lib/av1/field-names'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('av1-corpus', () => runScript('make-av1-corpus.py'))

async function setup(name = 'av1-keyframe', index = 0) {
  const store = useFileStore()
  await store.loadBytes(
    new Uint8Array(readFileSync(join(dir, `${name}.webm`))),
    `${name}.webm`,
  )
  const ok = await store.openAv1SampleAt(index)
  const timeline = useTimelineStore()
  timeline.goTo(0)
  return { store, timeline, ok }
}

describe('AV1 panels', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('Image: final/Y/Cb/Cr views, row reveal, raw hover and pixel jump', async () => {
    const { store, timeline, ok } = await setup()
    expect(ok).toBe(true)
    const model = store.activeAv1SampleModel!
    const wrapper = mount(Av1ImagePanel)
    expect(wrapper.find('[data-testid="av1-image-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-view-switcher"]').classes()).toContain('ml-auto')
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    expect(canvas.props('pixels')).toBe(av1DisplayPixels(model))
    expect(canvas.props('completedCount')).toBe(0)

    timeline.goTo(model.stepEnd - 1)
    await flushPromises()
    expect(canvas.props('completedCount')).toBe(model.height)

    await wrapper.find('[data-testid="av1-view-y"]').trigger('click')
    const yPixels = canvas.props('pixels') as Uint8Array
    expect(yPixels.length).toBe(model.width * model.height * 4)
    expect(yPixels[0]).toBe(yPixels[1])
    expect(yPixels[1]).toBe(yPixels[2])

    const block = model.blocks[0]!
    canvas.vm.$emit('hover', { x: block.x + 1, y: block.y + 1 })
    await flushPromises()
    const hover = wrapper.find('[data-testid="av1-hover"]')
    expect(hover.text()).toContain('Y')
    expect(hover.text()).toContain('Cb')
    expect(hover.text()).toContain('Cr')

    canvas.vm.$emit('pixelClick', { x: block.x + 1, y: block.y + 1 })
    await flushPromises()
    expect(timeline.current).toBe(block.stepIndex)
  })

  it('Codes: rows follow the timeline and open their block step', async () => {
    const { store, timeline } = await setup()
    const model = store.activeAv1SampleModel!
    const wrapper = mount(Av1CodesPanel)
    // The list is virtualized: the scrollbar covers every block, only
    // the visible window exists as DOM.
    const scroll = wrapper.find('[data-testid="av1-codes-scroll"]')
    expect(scroll.exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-code-row-0"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid^="av1-code-row-"]').length).toBeLessThanOrEqual(
      model.blocks.length,
    )
    await wrapper.find('[data-testid="av1-code-row-1"]').trigger('click')
    expect(timeline.current).toBe(model.blocks[1]!.stepIndex)
  })

  it('EC: the symbol under the cursor has its global field name', async () => {
    const { store, timeline } = await setup()
    const model = store.activeAv1SampleModel!
    const index = model.steps.findIndex((s) => s.type === 'av1:symbol')
    expect(index).toBeGreaterThan(0)
    timeline.goTo(index)
    await flushPromises()
    const wrapper = mount(Av1EcPanel)
    const step = model.steps[index]!
    if (step.type !== 'av1:symbol') throw new Error('expected symbol')
    expect(wrapper.find('[data-testid="av1-ec-field"]').text()).toContain(
      av1SymbolFieldName(step.field),
    )
    expect(wrapper.find('[data-testid="av1-ec-field"]').text()).toContain(`= ${step.value}`)
  })

  it('an inter sample opens the lazy decoder with inter blocks', async () => {
    const { store, ok } = await setup('av1-inter', 1)
    expect(ok).toBe(true)
    expect(store.av1OpenError).toBeNull()
    const model = store.activeAv1SampleModel!
    expect(model.header.frameType).toBe('inter')
    expect(model.blocks.some((block) => block.isInter)).toBe(true)
    expect(model.blocks.some((block) => block.isInter && (block.mv.row !== 0 || block.mv.col !== 0))).toBe(true)
  })
})
