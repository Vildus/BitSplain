/**
 * The AVC DCT panel: the quantization card (the MB's running QPs and
 * their dequant factors), the scan-order coefficient grids filling in
 * with the VLC reads, and the block pipeline — whose four stages are
 * cropped from the exposed planes and must satisfy the identity
 * sum = clip255(prediction + residual), the deblocked stage beside.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import AvcDctPanel from '@/components/panels/AvcDctPanel.vue'
import { avcDequantBlock, avcQuantFactors } from '@/lib/avc/reconstruct'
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

describe('AvcDctPanel', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders the quantization card and the coefficient grids at an MB step', async () => {
    const timeline = openSample()
    goToType(timeline, 'avc:mb', 3)
    const wrapper = mount(AvcDctPanel)
    await nextTick()
    expect(wrapper.find('[data-testid="avc-dct-panel"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('MB (0,3)')
    // The quant card: the running QPs and the recipe.
    const quant = wrapper.find('[data-testid="avc-quant"]')
    expect(quant.exists()).toBe(true)
    expect(quant.text()).toContain('qpY')
    expect(quant.text()).toContain('luma DC')

    // At the avc:mb step the grids render with every cell pending
    // (the reads come right after — dashed, nothing decoded yet).
    const grids = wrapper.find('[data-testid="avc-coeff-blocks"]')
    expect(grids.exists()).toBe(true)
    expect(grids.findAll('.border-dashed').length).toBeGreaterThan(0)
  })

  it('the coefficient grids fill in with the VLC reads', async () => {
    const timeline = openSample()
    // A block with coefficients: find an avc:cavlc level or t1 read.
    const idx = timeline.steps.findIndex(
      (s) => s.type === 'avc:cavlc' && (s.kind === 't1' || s.kind === 'level'),
    )
    expect(idx).toBeGreaterThan(0)
    timeline.goTo(idx)
    const wrapper = mount(AvcDctPanel)
    await nextTick()
    const grids = wrapper.find('[data-testid="avc-coeff-blocks"]')
    expect(grids.exists()).toBe(true)
    // Some cells decoded (amber class), some still pending (dashed).
    const decoded = grids.findAll('.bg-amber-950\\/70, .bg-amber-900\\/80, .bg-amber-500\\/90')
    const pending = grids.findAll('.border-dashed')
    expect(decoded.length).toBeGreaterThan(0)
    expect(pending.length).toBeGreaterThan(0)

    // Jump past the whole macroblock: no pending cells remain.
    const mbIdx = timeline.steps.findIndex((s, i) => i > idx && s.type === 'avc:mb')
    timeline.goTo(mbIdx - 1)
    await nextTick()
    const gridsAfter = wrapper.find('[data-testid="avc-coeff-blocks"]')
    expect(gridsAfter.findAll('.border-dashed').length).toBe(0)
  })

  it('the block pipeline satisfies sum = clip(prediction + residual)', async () => {
    const timeline = openSample()
    // Land inside a luma AC read of an I_NxN macroblock (baseline is
    // I_4x4): any t1/level read gives a spatial block.
    const idx = timeline.steps.findIndex(
      (s) => s.type === 'avc:cavlc' && (s.kind === 't1' || s.kind === 'level') && s.plane === 0,
    )
    timeline.goTo(idx)
    const wrapper = mount(AvcDctPanel)
    await nextTick()
    const vm = wrapper.vm as unknown as {
      pipeline: { prediction: number[]; residual: number[]; sum: number[]; filtered: number[] } | null
    }
    const p = vm.pipeline
    expect(p).not.toBeNull()
    const clip = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v)
    for (let i = 0; i < p!.sum.length; i++) {
      expect(clip(p!.prediction[i]! + p!.residual[i]!), `sample ${i}`).toBe(p!.sum[i]!)
    }
    // The pipeline section renders all four stages.
    expect(wrapper.find('[data-testid="avc-pipeline"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-pipeline-prediction"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-pipeline-filtered"]').exists()).toBe(true)
    // The mini-map is there with the followed block highlighted.
    expect(wrapper.find('[data-testid="avc-minimap"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Y (luma)')
  })
})

describe('avcQuantFactors / avcDequantBlock', () => {
  it('the factors are the effective per-level multipliers', () => {
    // qp 24: 24 % 6 = 0, ⌊24/6⌋ = 4 — the effective factor of the
    // DC position is (160 << 4) >> 4 = 160, of (0,1) it is 208 (the
    // table's first row already carries the << 4 the recipe undoes).
    const q = avcQuantFactors(24, 25)
    expect(q.lumaDc).toBe(160)
    expect(q.lumaAc).toBe(208)
    expect(q.qpC).toBe(25)
  })

  it('dequantizes the AC scan-1 blocks at their shifted positions', () => {
    // A level 3 at scan position 0 of an AC block (true scan 1) with
    // qp 24: ((3 × 208) << 4 + 8) >> 4 = 624. The array is padded to
    // the full 15 scan positions.
    const out = avcDequantBlock([3, 0, 0], 24, 'acScan1')
    expect(out.slice(0, 3)).toEqual([624, 0, 0])
    expect(out.length).toBe(15)
    // A full 4x4 block: position 0's effective factor is 160.
    expect(avcDequantBlock([1, 1, 0, 0], 24, '4x4')[0]).toBe(160)
  })
})
