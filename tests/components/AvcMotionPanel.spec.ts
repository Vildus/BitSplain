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
import { useViewStore } from '@/stores/view-store'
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

  it('the interpolation view derives the selected partition\'s prediction sample', async () => {
    const timeline = openInter('high-cabac-p', 3)
    const fileStore = useFileStore()
    const wrapper = mount(AvcMotionPanel)
    await nextTick()
    // Pin an inter MB whose FIRST partition has a FRACTIONAL phase
    // (the six-tap derivation — a whole-phase MB shows the copy
    // branch instead).
    const frame = fileStore.activeAvcFrame!
    let target = -1
    for (const mb of frame.modes) {
      if (mb.inter && mb.inter.partitions[0] && (mb.inter.partitions[0]!.mvX % 4 !== 0 || mb.inter.partitions[0]!.mvY % 4 !== 0)) {
        target = mb.mbIndex
        break
      }
    }
    expect(target).toBeGreaterThan(-1)
    await wrapper.findComponent({ name: 'ZoomableCanvas' }).vm.$emit('imageClick', {
      x: ((target % frame.frame.mbW) * 16) + 8,
      y: (Math.floor(target / frame.frame.mbW) * 16) + 8,
    })
    await nextTick()
    const section = wrapper.find('[data-testid="avc-motion-interpolation"]')
    expect(section.exists()).toBe(true)
    // The header names the partition and its geometry.
    expect(section.text()).toContain('interpolation — partition 0 of')
    // NOT the copy branch — the filter/average derivation with the
    // 7×7 sample grid: real reference values, one cell per sample,
    // coordinates in the titles.
    expect(section.text()).not.toContain('No filter runs')
    const cells = section.findAll('[data-testid="avc-motion-interp-grid"] > .grid > div')
    expect(cells.length).toBe(49)
    expect(cells[0]!.attributes('title')).toMatch(/^reference sample \(-?\d+, -?\d+\) = \d+$/)
    // The landing cell (the sample the phase-0 position reads) is
    // RINGED and says so — it is the centre of the window, the main
    // (×20) tap, always the same relative cell by construction.
    const landing = cells.filter((c) => c.attributes('title')?.includes('the integer landing sample'))
    expect(landing.length).toBe(1)
    // The chroma half: Cb and Cr each show the real 2×2 eighth-pel
    // bilinear (four weighted samples + the worked rounding).
    expect(wrapper.find('[data-testid="avc-motion-chroma-interpolation"]').exists()).toBe(true)
    for (const plane of ['cb', 'cr']) {
      const chroma = wrapper.find(`[data-testid="avc-motion-chroma-${plane}"]`)
      expect(chroma.exists()).toBe(true)
      expect(chroma.text()).toContain('×')
      expect(chroma.text()).toContain('>> 6')
    }
    expect(landing[0]!.classes()).toContain('ring-2')
    // The fractional-landing DOT sits at the CENTRE of the landing
    // sample (grid index 2 + half a cell), sliding fx/4 of a cell
    // toward the next sample — the old anchor (the cell's top-left
    // corner) made the phase invisible: the dot sat on the cell's
    // edge and never visibly moved.
    const pinnedPart = frame.modes.find((m) => m.mbIndex === target)!.inter!.partitions[0]!
    const fx = ((pinnedPart.mvX % 4) + 4) % 4
    const fy = ((pinnedPart.mvY % 4) + 4) % 4
    const dot = section.find('[data-testid="avc-motion-interp-grid"] > span')
    const m = /left: ([\d.]+)rem; top: ([\d.]+)rem;/.exec(dot.attributes('style') ?? '')
    expect(m, `the dot's style: ${dot.attributes('style')}`).not.toBeNull()
    expect(parseFloat(m![1]!)).toBeCloseTo((2.5 + fx / 4) * 2.1, 3)
    expect(parseFloat(m![2]!)).toBeCloseTo((2.5 + fy / 4) * 2.1, 3)
    // The anchor is the landing cell's CENTRE (2.5 cells = 5.25rem),
    // never its top-left corner (2 cells = 4.2rem — the old bug: the
    // dot sat on the cell's edge and never visibly moved).
    expect(parseFloat(m![1]!)).toBeGreaterThanOrEqual(5.25)
    expect(parseFloat(m![2]!)).toBeGreaterThanOrEqual(5.25)
    // And the caption explains the cell and the dot.
    expect(section.text()).toContain('the ringed cell is the integer landing sample')
    // The derivation names the phase and the landing (fractional).
    expect(section.text()).toMatch(/reads the\s+reference at \(-?\d+ \+ \d\/4, -?\d+ \+ \d\/4\) — phase \d\/\d ¼px/)
    // The math: the six-tap weights are the Wiener's, with the
    // rounding shown (+16 >> 5, or the diagonal's +512 >> 10), and
    // the final prediction sample stated.
    expect(section.text()).toMatch(/prediction =/)
    // Hovering the anatomy's SECOND partition row re-derives for it
    // (the linked selection — a PREVIEW that applies while auto
    // follows).
    const rows = wrapper.findAll('[data-testid="avc-motion-anatomy"] tbody tr')
    if (rows.length > 1) {
      await rows[1]!.trigger('mouseenter')
      await nextTick()
      expect(section.text()).toContain('interpolation — partition 1 of')
      // The mouse leaving returns to the AUTO default (the first
      // sub-block with a prediction) — the pin, not the hover, is
      // what makes the selection sticky.
      await rows[1]!.trigger('mouseleave')
      await nextTick()
      expect(section.text()).toContain('interpolation — partition 0 of')
    }
    // An intra MB deactivates the card's body — the CARD frame stays
    // (one frame, the intra note inside it; the old separate one-line
    // box collapsed the scroll root mid-read).
    let intraStep = -1
    const modes = new Map((fileStore.activeAvcFrame?.modes ?? []).map((m) => [m.mbIndex, m]))
    for (let i = 0; i < timeline.steps.length; i++) {
      const s = timeline.steps[i]!
      if (s.type === 'avc:mb' && !modes.get(s.mbIndex)?.inter) { intraStep = i; break }
    }
    if (intraStep > 0) {
      // Unpin first (the pin outlives the cursor move by design).
      await wrapper.findComponent({ name: 'ZoomableCanvas' }).vm.$emit('imageClick', {
        x: ((target % frame.frame.mbW) * 16) + 8,
        y: (Math.floor(target / frame.frame.mbW) * 16) + 8,
      })
      await nextTick()
      timeline.goTo(intraStep)
      await nextTick()
      const anatomy = wrapper.find('[data-testid="avc-motion-anatomy"]')
      expect(anatomy.exists()).toBe(true)
      expect(anatomy.text()).toContain('intra-coded')
      expect(wrapper.find('[data-testid="avc-motion-anatomy-intra"]').exists()).toBe(true)
      expect(wrapper.find('[data-testid="avc-motion-interpolation"]').exists()).toBe(false)
    }
  })

  it('the sub-block selection PINS — the derivation survives the mouse leaving the row', async () => {
    openInter('high-cabac', 2)
    const fileStore = useFileStore()
    const wrapper = mount(AvcMotionPanel)
    await nextTick()
    // Pin a multi-partition inter MB on the map.
    const frame = fileStore.activeAvcFrame!
    const target = frame.modes.find((mb) => mb.inter && mb.inter.partitions.length > 1)
    expect(target, 'a multi-partition MB in this frame').toBeDefined()
    await wrapper.findComponent({ name: 'ZoomableCanvas' }).vm.$emit('imageClick', {
      x: ((target!.mbIndex % frame.frame.mbW) * 16) + 8,
      y: (Math.floor(target!.mbIndex / frame.frame.mbW) * 16) + 8,
    })
    await nextTick()
    const section = () => wrapper.find('[data-testid="avc-motion-interpolation"]')
    const rows = () => wrapper.findAll('[data-testid="avc-motion-anatomy"] tbody tr')
    expect(rows().length).toBeGreaterThan(1)
    expect(section().text()).toContain('interpolation — partition 0 of')

    // Clicking a row PINS it: the mouse leaving the row must NOT
    // change the derivation (the reported bug: the tall form
    // collapsed back to sub-block 0 the moment scrolling moved the
    // cursor off the row).
    await rows()[1]!.trigger('click')
    await nextTick()
    expect(section().text()).toContain('interpolation — partition 1 of')
    await rows()[1]!.trigger('mouseleave')
    await nextTick()
    expect(section().text()).toContain('interpolation — partition 1 of')
    // The pinned row is the full fill (§4.1: a manual selection is
    // the full fill, the auto-followed one the outline).
    expect(rows()[1]!.classes()).toContain('bg-sky-600')
    // Hovering ANOTHER row while pinned only previews — it must not
    // steal the selection.
    await rows()[0]!.trigger('mouseenter')
    await nextTick()
    expect(section().text()).toContain('interpolation — partition 1 of')

    // The chip pins too, and the AUTO chip is the only way back.
    await wrapper.find('[data-testid="avc-motion-partition-chip-0"]').trigger('click')
    await nextTick()
    expect(section().text()).toContain('interpolation — partition 0 of')
    await wrapper.find('[data-testid="auto-follow-chip"]').trigger('click')
    await nextTick()
    expect(section().text()).toContain('interpolation — partition 0 of')
    expect(rows()[1]!.classes()).not.toContain('bg-sky-600')

    // The pin is tied to its macroblock: the anatomy moving to
    // another MB releases it (back to auto — the first sub-block
    // with a prediction).
    await rows()[1]!.trigger('click')
    await nextTick()
    const timeline = useTimelineStore()
    const other = frame.modes.find((mb) => mb.inter && mb.mbIndex !== target!.mbIndex)
    expect(other).toBeDefined()
    const step = frame.mbSteps.find((s) => s.mbIndex === other!.mbIndex)
    expect(step).toBeDefined()
    // Unpin the MAP pin first (the map pin outlives the cursor move).
    await wrapper.findComponent({ name: 'ZoomableCanvas' }).vm.$emit('imageClick', {
      x: ((target!.mbIndex % frame.frame.mbW) * 16) + 8,
      y: (Math.floor(target!.mbIndex / frame.frame.mbW) * 16) + 8,
    })
    await nextTick()
    timeline.goTo(step!.stepIndex)
    await nextTick()
    expect(section().text()).toContain(`interpolation — partition 0 of`)
  })

  it('auto skips a sub-block with no prediction; the slot deactivates with the reason, never unmounts', async () => {
    openInter('high-cabac', 2)
    const fileStore = useFileStore()
    // Synthesize the no-prediction sub-block (a DIRECT sub whose
    // list is not used, refIdx −1 — LIST_NOT_USED): a probe walked
    // every corpus frame and every real partition resolves, so the
    // defensive branch needs the state handed to it directly. The
    // view must stay honest about it — auto SKIPS the empty
    // sub-block, and selecting it DEACTIVATES the slot with the
    // §8.4.11.2 reason (the prediction is inferred as 128) instead
    // of unmounting.
    const frame = fileStore.activeAvcFrame!
    const target = frame.modes.find((mb) => mb.inter && mb.inter.partitions.length > 1)
    expect(target, 'a multi-partition MB in this frame').toBeDefined()
    target!.inter!.partitions[0]!.refIdx = -1
    const wrapper = mount(AvcMotionPanel)
    await nextTick()
    await wrapper.findComponent({ name: 'ZoomableCanvas' }).vm.$emit('imageClick', {
      x: ((target!.mbIndex % frame.frame.mbW) * 16) + 8,
      y: (Math.floor(target!.mbIndex / frame.frame.mbW) * 16) + 8,
    })
    await nextTick()
    // AUTO picks the first sub-block WITH a prediction — never the
    // empty one.
    const section = wrapper.find('[data-testid="avc-motion-interpolation"]')
    expect(section.exists()).toBe(true)
    expect(section.text()).toContain('interpolation — partition 1 of')
    // The table says LIST_NOT_USED (with the inferred 128) instead
    // of a fake-looking "POC null".
    expect(wrapper.find('[data-testid="avc-motion-anatomy"]').text()).toContain('LIST_NOT_USED')
    expect(wrapper.find('[data-testid="avc-motion-anatomy"]').text()).not.toContain('POC null')
    // Pin the empty sub-block: the slot NEVER unmounts — it
    // deactivates, naming why.
    await wrapper.find('[data-testid="avc-motion-partition-chip-0"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="avc-motion-interpolation"]').exists()).toBe(true)
    const empty = wrapper.find('[data-testid="avc-motion-interpolation-empty"]')
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toContain('LIST_NOT_USED')
    expect(empty.text()).toContain('128')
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

  it('clicking a DPB thumbnail pins the reference in the Image tab', async () => {
    openInter('high-cabac', 2)
    const fileStore = useFileStore()
    const viewStore = useViewStore()
    const wrapper = mount(AvcMotionPanel)
    await nextTick()
    // The B frame's list 1: click its first thumbnail — the reference
    // becomes the Image tab's view (the ref-role chips show the same
    // pin) and the tab switches there (the plan's "clicking pins the
    // ref in the Image tab").
    const thumb = wrapper.find('[data-testid="avc-motion-dpb-l1-0"]')
    expect(thumb.exists()).toBe(true)
    await thumb.trigger('click')
    expect(fileStore.avcRefView).toEqual({ list: 1, refIdx: 0 })
    expect(viewStore.activeTab).toBe('image')
  })
})
