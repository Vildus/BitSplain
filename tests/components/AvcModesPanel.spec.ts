/**
 * The AVC Macroblocks panel: the predictor map (the VP8 Modes
 * treatment) — the derived-mode map, the fill extent following the
 * timeline's avc:mb steps, the view switcher (luma / chroma / qp),
 * the click-to-jump, and the VLC-read block cursor's rect math.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import AvcModesPanel from '@/components/panels/AvcModesPanel.vue'
import { cavlcBlockRect, avcBlockRect } from '@/lib/avc/colors'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function openSample(name = 'baseline-cavlc'): ReturnType<typeof useTimelineStore> {
  const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
  const fileStore = useFileStore()
  fileStore.loadBytes(bytes, 'b.mp4')
  fileStore.openAvcSampleAt(0)
  return useTimelineStore()
}

/** Jump the timeline to the n-th step of a given type. */
function goToType(timeline: ReturnType<typeof useTimelineStore>, type: string, nth = 0): number {
  let seen = 0
  for (let i = 0; i < timeline.steps.length; i++) {
    if (timeline.steps[i]!.type === type) {
      if (seen === nth) {
        timeline.goTo(i)
        return i
      }
      seen++
    }
  }
  throw new Error(`no ${type} step #${nth}`)
}

describe('AvcModesPanel', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders the predictor map with the legend and the cursor readout', async () => {
    const timeline = openSample()
    const wrapper = mount(AvcModesPanel)
    await nextTick()
    expect(wrapper.find('[data-testid="avc-modes-panel"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('6×4 macroblocks')
    expect(wrapper.text()).toContain('no macroblocks decoded yet')
    // The legend covers the 16×16 mode families and I_PCM.
    expect(wrapper.text()).toContain('I_16x16 plane')
    expect(wrapper.text()).toContain('I_PCM (raw samples)')
    // The sub-block legend names the nine 4×4 modes.
    expect(wrapper.text()).toContain('diagonal down-left')

    // Jump to a macroblock's step: the readout names it, the map
    // fills its raster prefix.
    goToType(timeline, 'avc:mb', 7)
    await nextTick()
    expect(wrapper.find('[data-testid="avc-modes-readout"]').text()).toContain('decoding MB (1,1)')
    // A VLC read step carries the cursor into its owner's MB.
    goToType(timeline, 'avc:cavlc', 3)
    await nextTick()
    expect(wrapper.find('[data-testid="avc-modes-readout"]').text()).toContain('decoding MB')

    // The view switcher swaps the legend: chroma has no I_16x16
    // entries; the qp view shows the range instead.
    await wrapper.find('[data-testid="avc-modes-view-chroma"]').trigger('click')
    await nextTick()
    expect(wrapper.text()).not.toContain('I_16x16 plane')
    expect(wrapper.text()).toContain('chroma plane')
    await wrapper.find('[data-testid="avc-modes-view-qp"]').trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('qp')
    expect(wrapper.text()).not.toContain('chroma plane')
  })

  it('a CABAC read step carries the cursor (the highlight parity)', async () => {
    const timeline = openSample('high-cabac')
    const wrapper = mount(AvcModesPanel)
    await nextTick()
    goToType(timeline, 'avc:cabac', 20)
    await nextTick()
    // The readout names the owner MB (the cursor used to go blank on
    // avc:cabac steps — the VLC-only step filter).
    expect(wrapper.find('[data-testid="avc-modes-readout"]').text()).toContain('decoding MB')
    // The block cursor highlights (the blue sub-block rect): the
    // paint path runs avcBlockRect — probe it through the same call
    // the paint makes (a cabac luma read at a known MB).
    const step = timeline.currentStep
    expect(step?.type).toBe('avc:cabac')
    if (step?.type === 'avc:cabac') {
      const rect = avcBlockRect(step, '4x4')
      expect(rect, 'a luma read has a block cursor').not.toBeNull()
    }
  })

  it('a click on a macroblock jumps to its decode step', async () => {
    const timeline = openSample()
    const wrapper = mount(AvcModesPanel)
    await nextTick()
    // MB (1,2) is index 8 in a 6-wide picture. The panel exposes
    // onImageClick through the template binding — call it via the
    // component instance's method (map coordinates: 4 px per MB).
    const last = timeline.steps.length - 1
    timeline.goTo(last)
    await nextTick()
    const vm = wrapper.vm as unknown as {
      onImageClick: (pos: { x: number; y: number }) => void
    }
    vm.onImageClick({ x: 2.5 * 4 + 1, y: 1 * 4 + 1 })
    const step = timeline.currentStep
    expect(step?.type).toBe('avc:mb')
    expect(step?.type === 'avc:mb' ? step.mbIndex : -1).toBe(8)
  })

  it('the derived modes match the mb steps (raster, one record per MB)', () => {
    const timeline = openSample('main-cavlc')
    const fileStore = useFileStore()
    const frame = fileStore.activeAvcFrame!
    expect(frame.modes.length).toBe(frame.frame.mbW * frame.frame.mbH)
    // Every avc:mb step's MB has a mode record with its kind.
    const kinds = new Set(frame.modes.map((m) => m.kind))
    for (const k of kinds) expect(['pcm', '4x4', '8x8', '16x16']).toContain(k)
    // The qp records exist for the per-MB-delta fixture (its QPs
    // vary across the picture).
    const qps = new Set(frame.modes.map((m) => m.qpY))
    expect(qps.size).toBeGreaterThan(1)
    void timeline
  })
})

describe('cavlcBlockRect', () => {
  it('maps VLC reads to their map cells', () => {
    // A luma AC block of an I_NxN MB: plain raster index.
    expect(cavlcBlockRect({ type: 'avc:cavlc', mbRow: 2, mbCol: 3, plane: 0, block: 6 }, '4x4')).toEqual({
      x: 3 * 4 + 2,
      y: 2 * 4 + 1,
      w: 1,
      h: 1,
    })
    // The same block number under an I_16x16 MB is one-based.
    expect(cavlcBlockRect({ type: 'avc:cavlc', mbRow: 0, mbCol: 0, plane: 0, block: 6 }, '16x16')).toEqual({
      x: 1,
      y: 1,
      w: 1,
      h: 1,
    })
    // The luma DC (I_16x16) covers the whole macroblock.
    expect(cavlcBlockRect({ type: 'avc:cavlc', mbRow: 1, mbCol: 2, plane: 0, block: 0, isDc: true }, '16x16')).toEqual({
      x: 8,
      y: 4,
      w: 4,
      h: 4,
    })
    // A chroma AC block: its 2×2 quadrant.
    expect(cavlcBlockRect({ type: 'avc:cavlc', mbRow: 1, mbCol: 2, plane: 1, block: 3 }, '4x4')).toEqual({
      x: 8 + 0 * 2,
      y: 4 + 1 * 2,
      w: 2,
      h: 2,
    })
    // The chroma DC covers the whole macroblock.
    expect(cavlcBlockRect({ type: 'avc:cavlc', mbRow: 0, mbCol: 0, plane: 2, block: 0, isDc: true }, '4x4')).toEqual({
      x: 0,
      y: 0,
      w: 4,
      h: 4,
    })
    // Non-residual steps have no cursor.
    expect(cavlcBlockRect({ type: 'avc:mb' }, '4x4')).toBeNull()
  })

  it('maps CABAC reads to their map cells (the same highlight)', () => {
    // A luma 4×4 read (cat 2): plain raster index.
    expect(avcBlockRect({ type: 'avc:cabac', mbRow: 2, mbCol: 3, plane: 0, block: 6, cat: 2 }, '4x4')).toEqual({
      x: 3 * 4 + 2,
      y: 2 * 4 + 1,
      w: 1,
      h: 1,
    })
    // An I_16x16 AC read (cat 1): one-based like CAVLC's.
    expect(avcBlockRect({ type: 'avc:cabac', mbRow: 0, mbCol: 0, plane: 0, block: 6, cat: 1 }, '16x16')).toEqual({
      x: 1,
      y: 1,
      w: 1,
      h: 1,
    })
    // The cat-5 8×8 read: block is the QUADRANT — its whole 2×2.
    expect(avcBlockRect({ type: 'avc:cabac', mbRow: 1, mbCol: 2, plane: 0, block: 3, cat: 5 }, '8x8')).toEqual({
      x: 8 + 2,
      y: 4 + 2,
      w: 2,
      h: 2,
    })
    // A chroma AC read: its 2×2 quadrant; the DC covers the MB.
    expect(avcBlockRect({ type: 'avc:cabac', mbRow: 1, mbCol: 2, plane: 1, block: 3, cat: 4 }, '4x4')).toEqual({
      x: 8,
      y: 6,
      w: 2,
      h: 2,
    })
    expect(avcBlockRect({ type: 'avc:cabac', mbRow: 0, mbCol: 0, plane: 2, block: 0, isDc: true, cat: 3 }, '4x4')).toEqual({
      x: 0,
      y: 0,
      w: 4,
      h: 4,
    })
  })
})
