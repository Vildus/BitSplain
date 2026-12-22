/**
 * The AVC Motion panel (S3): the vector map (L0 amber / L1 sky,
 * pixel-true arrows, skip dimmed), the fill extent following the
 * timeline's avc:mb steps, the click-to-pin anatomy (partitions with
 * refs, mvd, the MVP A/B/C candidates and the rule), the DPB strip
 * (list 0 / list 1 with POCs), and the reference-landing view — the
 * pinned MB's partitions drawn on the reference picture at their
 * sub-pel landing positions.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import AvcMotionPanel from '@/components/panels/AvcMotionPanel.vue'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

/** Open a sample's inter frame (the P of high-cabac-p, sample 3
 *  decodes the whole reference chain first). */
function openInter(name: string, sampleIndex: number): ReturnType<typeof useTimelineStore> {
  const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
  const fileStore = useFileStore()
  fileStore.loadBytes(bytes, `${name}.mp4`)
  fileStore.openAvcSampleAt(sampleIndex)
  return useTimelineStore()
}

describe('AvcMotionPanel', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders the P-frame vector map with the DPB strip and the anatomy', async () => {
    const timeline = openInter('high-cabac-p', 3)
    const wrapper = mount(AvcMotionPanel)
    await nextTick()
    expect(wrapper.find('[data-testid="avc-motion-panel"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('P-frame motion')
    // The DPB strip names the reference lists with POCs.
    const dpb = wrapper.find('[data-testid="avc-motion-dpb"]')
    expect(dpb.exists()).toBe(true)
    expect(dpb.text()).toContain('list 0')
    expect(dpb.text()).toMatch(/ref 0 · POC \d+/)
    // The readout before any decode.
    expect(wrapper.find('[data-testid="avc-motion-readout"]').text()).toContain('no macroblocks decoded yet')

    // Jump to a macroblock step: the anatomy shows its partitions
    // with refs, mvd and the MVP rule.
    let seen = 0
    let target = -1
    for (let i = 0; i < timeline.steps.length; i++) {
      if (timeline.steps[i]!.type === 'avc:mb') {
        if (seen === 5) {
          target = i
          break
        }
        seen++
      }
    }
    timeline.goTo(target)
    await nextTick()
    const anatomy = wrapper.find('[data-testid="avc-motion-anatomy"]')
    expect(anatomy.exists()).toBe(true)
    // The table has the mvp rule column and A/B/C candidates.
    expect(anatomy.text()).toMatch(/median|match-a|match-b|match-c|only-a|direct|zero/)
    expect(anatomy.text()).toMatch(/A/)
    // The mv column carries quarter-pel values.
    expect(anatomy.text()).toMatch(/mv \(¼px\)/)
  })

  it('renders the B-frame map with both lists in the DPB strip', async () => {
    openInter('high-cabac', 2)
    const wrapper = mount(AvcMotionPanel)
    await nextTick()
    expect(wrapper.find('[data-testid="avc-motion-panel"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('B-frame motion')
    // A B frame names list 1 too.
    const dpb = wrapper.find('[data-testid="avc-motion-dpb"]').text()
    expect(dpb).toContain('list 1')
  })

  it('pins a macroblock on click and shows the reference landing', async () => {
    const timeline = openInter('high-cabac-p', 3)
    const wrapper = mount(AvcMotionPanel)
    await nextTick()
    // Click the vector map at MB (1, 1): pinned, anatomy follows.
    await wrapper.findComponent({ name: 'ZoomableCanvas' }).vm.$emit('imageClick', { x: 24, y: 24 })
    await nextTick()
    const anatomy = wrapper.find('[data-testid="avc-motion-anatomy"]')
    expect(anatomy.exists()).toBe(true)
    expect(anatomy.text()).toContain('(pinned')
    // The timeline jumped to that MB's decode.
    expect(timeline.currentStep?.type).toBe('avc:mb')
    // The reference-landing view: switch to it, the canvas mounts.
    await wrapper.find('[data-testid="avc-motion-view-landing"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="avc-motion-view-landing"]').exists()).toBe(true)
    // Back to the vector map.
    await wrapper.find('[data-testid="avc-motion-view-vector"]').trigger('click')
    await nextTick()
    // Clicking the same MB unpins.
    await wrapper.findComponent({ name: 'ZoomableCanvas' }).vm.$emit('imageClick', { x: 24, y: 24 })
    await nextTick()
    expect(wrapper.find('[data-testid="avc-motion-anatomy"]').text()).not.toContain('(pinned')
  })

  it('the reference-landing canvas NEVER unmounts — intra MBs and row steps deactivate it (no CLS)', async () => {
    const timeline = openInter('high-cabac-p', 3)
    const fileStore = useFileStore()
    const wrapper = mount(AvcMotionPanel)
    await nextTick()
    // Locate an inter-MB step, an intra-MB step, and a row step.
    const modes = new Map((fileStore.activeAvcFrame?.modes ?? []).map((m) => [m.mbIndex, m]))
    let interStep = -1
    let intraStep = -1
    let rowStep = -1
    for (let i = 0; i < timeline.steps.length; i++) {
      const s = timeline.steps[i]!
      if (s.type === 'avc:mb') {
        const mb = modes.get(s.mbIndex)
        if (mb?.inter && interStep < 0) interStep = i
        if (!mb?.inter && intraStep < 0) intraStep = i
      } else if (s.type === 'avc:row' && rowStep < 0) {
        rowStep = i
      }
    }
    expect(interStep).toBeGreaterThan(-1)
    expect(intraStep).toBeGreaterThan(-1) // the P frame carries one intra MB
    expect(rowStep).toBeGreaterThan(-1)
    const note = () => wrapper.find('[data-testid="avc-motion-landing-note"]')
    // On an inter MB: switch to the landing view — live, no dim note.
    timeline.goTo(interStep)
    await nextTick()
    await wrapper.find('[data-testid="avc-motion-view-landing"]').trigger('click')
    await nextTick()
    expect(wrapper.findComponent({ name: 'ZoomableCanvas' }).exists()).toBe(true)
    expect(note().exists()).toBe(true)
    expect(note().text()).not.toContain('dimmed')
    // A row step: the canvas STAYS mounted, the note names why.
    timeline.goTo(rowStep)
    await nextTick()
    expect(wrapper.findComponent({ name: 'ZoomableCanvas' }).exists()).toBe(true)
    expect(note().text()).toContain('between macroblocks')
    expect(note().text()).toContain('dimmed')
    // An intra MB: the canvas STAYS mounted, the note names why.
    timeline.goTo(intraStep)
    await nextTick()
    expect(wrapper.findComponent({ name: 'ZoomableCanvas' }).exists()).toBe(true)
    expect(note().text()).toContain('intra-coded')
    expect(note().text()).toContain('dimmed')
    // Back to an inter MB: live again — the SAME canvas, no remount
    // (a remount would reset the zoom/pan).
    timeline.goTo(interStep)
    await nextTick()
    expect(wrapper.findComponent({ name: 'ZoomableCanvas' }).exists()).toBe(true)
    expect(note().text()).not.toContain('dimmed')
  })

  it('shows the intra placeholder for an I frame', async () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'baseline-cavlc.mp4')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'b.mp4')
    fileStore.openAvcSampleAt(0)
    const wrapper = mount(AvcMotionPanel)
    await nextTick()
    // No refs: the empty state names why (I frame — nothing to see).
    expect(wrapper.find('[data-testid="avc-motion-panel"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('intra-coded')
  })
})
