/**
 * The MP4 sidebar (S1): the box tree renders, expands, and jumps to
 * box steps; the tracks and the video sample list (with I-frames
 * marked) show.
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import Mp4Sidebar from '@/components/Mp4Sidebar.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('mp4-baseline')!, 'sample-mp4.mp4')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
}

describe('Mp4Sidebar', () => {
  it('shows the file summary, tracks, and the video sample list', async () => {
    const { pinia } = setup()
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = useFileStore().model
    if (m?.kind !== 'mp4') throw new Error('expected mp4 model')
    expect(m.error).toBeUndefined()
    expect(wrapper.text()).toContain('MP4')
    expect(wrapper.text()).toContain('1 track')
    // The video samples with each picture kind labelled (from the
    // slice headers — the header line counts them).
    expect(wrapper.text()).toContain('4 samples · 1 I · 3 P')
    const first = wrapper.find('[title*="an I picture — intra-coded"]')
    expect(first.exists()).toBe(true)
    // The rows carry the letters: the sync sample 'I', the rest 'P'
    // (from each slice header's slice_type, not the sync flag).
    expect(wrapper.find('[data-testid="mp4-sample-0"]').text()).toContain('· I')
    expect(wrapper.find('[data-testid="mp4-sample-1"]').text()).toContain('· P')
    expect(wrapper.find('[data-testid="mp4-sample-3"]').text()).toContain('· P')
  })

  it('marks the OPEN sample amber — never the keyframe blue (the two must stay distinguishable)', async () => {
    const { pinia, fileStore } = setup()
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    // Open a P sample (decode index 1).
    fileStore.openAvcSampleAt(1)
    await nextTick()
    const active = wrapper.find('[data-testid="mp4-sample-1"]')
    const keyframe = wrapper.find('[data-testid="mp4-sample-0"]')
    expect(active.exists()).toBe(true)
    expect(keyframe.exists()).toBe(true)
    // The open row is amber ("this picture"); the I row stays sky —
    // the class STRINGS must differ (they were once indistinguishable).
    expect(active.classes().join(' ')).toContain('border-amber-600')
    expect(keyframe.classes().join(' ')).toContain('border-sky-800')
    expect(active.classes().join(' ')).not.toContain('border-sky')
    // The active marker is a permanent slot — always in the DOM, only
    // its OPACITY changes (no layout shift on open, §4.2).
    expect(active.find('span').classes()).not.toContain('opacity-0')
    expect(keyframe.find('span').classes()).toContain('opacity-0')
  })

  it('the box tree expands and jumps to a box step', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    // Expand the path down to stsd: moov → trak → mdia → minf → stbl.
    const m = useFileStore().model
    if (m?.kind !== 'mp4') throw new Error('expected mp4 model')
    for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl']) {
      let box: { type: string; byteStart: number } | null = null
      const find = (nodes: readonly { type: string; byteStart: number; children: unknown }[]): void => {
        for (const b of nodes) {
          if (b.type === type && !box) box = b
          else if (Array.isArray(b.children)) find(b.children as never)
        }
      }
      find(m.boxes)
      expect(box, `find ${type}`).not.toBeNull()
      await wrapper.find(`[data-testid="mp4-box-toggle-${type}-${box!.byteStart}"]`).trigger('click')
      await nextTick()
    }
    // The children render.
    expect(wrapper.text()).toContain('mvhd')
    expect(wrapper.text()).toContain('stsd')
    // Clicking the stsd box (inside stbl) jumps the timeline to its step.
    let stsd: { type: string; byteStart: number; stepIndex: number } | null = null
    const findStsd = (nodes: typeof m.boxes): void => {
      for (const b of nodes) {
        if (b.type === 'stsd') stsd = b
        if (b.children) findStsd(b.children)
      }
    }
    findStsd(m.boxes)
    expect(stsd).not.toBeNull()
    const row = wrapper.find(`[data-testid="mp4-box-stsd-${stsd!.byteStart}"]`)
    expect(row.exists()).toBe(true)
    await row.trigger('click')
    expect(timeline.currentStep?.type).toBe('mp4:box')
    expect((timeline.currentStep as { boxType: string }).boxType).toBe('stsd')
  })
})
