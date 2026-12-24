/**
 * The VP8 Playback tab (stage B): the tab exists with no sample open,
 * the manual window decodes silently, the thumbnail grid is one cell
 * per shown frame, and a thumbnail opens that frame's full decode in
 * the Image tab.
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import Vp8PlaybackPanel from '@/components/panels/Vp8PlaybackPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('webm-vp8-opus')!, 'sample-vp8.webm')
  const timeline = useTimelineStore()
  const viewStore = useViewStore()
  return { pinia, fileStore, timeline, viewStore }
}

const corpusDir = ensureCorpus('mkv-corpus', () => {
  runScript('make-mkv-corpus.py')
})

describe('the VP8 Playback tab', () => {
  it('decodes a chosen window silently and opens a thumbnail into the Image tab', async () => {
    const { pinia, fileStore, timeline, viewStore } = setup()
    const wrapper = mount(Vp8PlaybackPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-playback-panel"]').exists()).toBe(true)
    // No sample scope is needed.
    expect(fileStore.activeVp8SampleIndex).toBe(-1)
    expect(wrapper.find('[data-testid="vp8-play-toggle"]').attributes('disabled')).toBeDefined()

    // A 3-frame window: fast, and it starts on the keyframe.
    await wrapper.find('[data-testid="vp8-play-range-length"]').setValue('3')
    await wrapper.find('[data-testid="vp8-play-decode"]').trigger('click')
    let thumbs = wrapper.findAll('button[data-testid^="vp8-play-thumb-"]')
    for (let i = 0; i < 60 && thumbs.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 5))
      await nextTick()
      thumbs = wrapper.findAll('button[data-testid^="vp8-play-thumb-"]')
    }
    expect(wrapper.find('[data-testid="vp8-play-thumbs"]').exists()).toBe(true)
    expect(thumbs.length).toBe(3)
    // The scope is untouched by the silent decode.
    expect(fileStore.activeVp8SampleIndex).toBe(-1)
    expect(timeline.steps.some((s) => s.type === 'mkv:element')).toBe(true)

    // A thumbnail opens that sample's real step decode and jumps to
    // the Image tab.
    await wrapper.find('[data-testid="vp8-play-thumb-1"]').trigger('click')
    await nextTick()
    expect(fileStore.activeVp8SampleIndex).toBe(1)
    expect(viewStore.activeTab).toBe('image')
    expect(timeline.steps.some((s) => s.type === 'vp8:mb')).toBe(true)
  })

  it('a hidden alt-ref is decoded as a dependency but never shown or thumbnailed', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'webm-vp8-altref.webm')))
    fileStore.loadBytes(bytes, 'webm-vp8-altref.webm')
    const wrapper = mount(Vp8PlaybackPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.text()).toContain('1 reference-only')

    // Shown frames 1–3 are samples 0, 2, 3 — sample 1 is the hidden
    // alt-ref the window must still decode.
    await wrapper.find('[data-testid="vp8-play-range-start"]').setValue('1')
    await wrapper.find('[data-testid="vp8-play-range-length"]').setValue('3')
    await wrapper.find('[data-testid="vp8-play-decode"]').trigger('click')
    let thumbs = wrapper.findAll('button[data-testid^="vp8-play-thumb-"]')
    for (let i = 0; i < 60 && thumbs.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 5))
      await nextTick()
      thumbs = wrapper.findAll('button[data-testid^="vp8-play-thumb-"]')
    }
    expect(thumbs.map((t) => t.attributes('data-testid'))).toEqual([
      'vp8-play-thumb-0',
      'vp8-play-thumb-2',
      'vp8-play-thumb-3',
    ])
    expect(wrapper.find('[data-testid="vp8-play-thumb-1"]').exists()).toBe(false)
  })
})