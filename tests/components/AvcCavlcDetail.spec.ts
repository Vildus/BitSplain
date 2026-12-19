/**
 * The AVC codes view (Blocks & Codes tab): the macroblock's own codes
 * as a scrub, and a VLC step's anatomy with the matched table entry.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import AvcCavlcDetail from '@/components/panels/AvcCavlcDetail.vue'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type { AvcCavlcStep } from '@/lib/steps'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

/** The sample opened, with the timeline cursor at the first step of
 * the given kind (or type prefix). */
function openAt(find: (s: import('@/lib/steps').DecodeStep) => boolean): ReturnType<typeof useTimelineStore> {
  const bytes = new Uint8Array(readFileSync(join(dir, 'baseline-cavlc.mp4')))
  const fileStore = useFileStore()
  fileStore.loadBytes(bytes, 'b.mp4')
  const m = fileStore.model
  if (m?.kind !== 'mp4') throw new Error('expected mp4')
  fileStore.openAvcSampleAt(0)
  const timeline = useTimelineStore()
  const idx = timeline.steps.findIndex(find)
  expect(idx).toBeGreaterThanOrEqual(0)
  timeline.goTo(idx)
  return timeline
}

describe('AvcCavlcDetail', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('scrubs the macroblock codes of an avc:mb step', async () => {
    openAt((s) => s.type === 'avc:mb')
    const wrapper = mount(AvcCavlcDetail)
    expect(wrapper.find('[data-testid="avc-codes-panel"]').exists()).toBe(true)
    const scrub = wrapper.find('[data-testid="avc-mb-codes"]')
    expect(scrub.exists()).toBe(true)
    // The codes are listed with their raw bits and meanings; mb_type
    // is first, and the list covers the mode signals + chroma + CBP
    // + qp (MB0 of baseline-cavlc: 16 mode signals + 3 fields).
    const rows = scrub.findAll('li')
    expect(rows.length).toBe(20)
    expect(rows[0]!.text()).toContain('mb_type')
    expect(rows[0]!.text()).toContain('I_NxN')
    expect(rows.some((r) => r.text().includes('intra_chroma_pred_mode'))).toBe(true)
    expect(rows.some((r) => r.text().includes('coded_block_pattern'))).toBe(true)
    expect(rows.some((r) => r.text().includes('Table 9-4'))).toBe(true)
    // The cursor moves: click the next button, the highlight advances.
    expect(rows[0]!.classes()).toContain('bg-cyan-950')
    await scrub.findAll('button')[1]!.trigger('click')
    expect(wrapper.findAll('li')[1]!.classes()).toContain('bg-cyan-950')
  })

  it('shows the coeff_token anatomy with the matched table entry', () => {
    openAt((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === 'coeff-token')
    const wrapper = mount(AvcCavlcDetail)
    const anatomy = wrapper.find('[data-testid="avc-code-anatomy"]')
    expect(anatomy.exists()).toBe(true)
    expect(anatomy.text()).toContain('nC')
    // The table the code came from, with the matched entry highlighted.
    const table = wrapper.find('[data-testid="avc-vlc-table"]')
    expect(table.exists()).toBe(true)
    expect(table.text()).toContain('Table 9-5')
    const matched = table.findAll('tr').filter((tr) => tr.classes().includes('bg-cyan-950'))
    expect(matched.length).toBe(1)
    expect(matched[0]!.text()).toContain('00000000001110')
  })

  it('shows the level-code anatomy (prefix + suffix)', () => {
    openAt((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === 'level')
    const wrapper = mount(AvcCavlcDetail)
    const text = wrapper.find('[data-testid="avc-code-anatomy"]').text()
    expect(text).toContain('level_prefix')
    expect(text).toContain('suffix')
  })

  it('shows the run_before column of Table 9-10', () => {
    openAt((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === 'run-before')
    const wrapper = mount(AvcCavlcDetail)
    const table = wrapper.find('[data-testid="avc-vlc-table"]')
    expect(table.exists()).toBe(true)
    expect(table.text()).toContain('Table 9-10')
    // The run's effect: where the coefficient lands.
    expect(wrapper.find('[data-testid="avc-code-anatomy"]').text()).toContain('zigzag')
  })

  it('hints when the cursor is not on an AVC step', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'baseline-cavlc.mp4')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'b.mp4')
    const wrapper = mount(AvcCavlcDetail)
    // The container scope (mp4:box steps) has no codes — the hint.
    expect(wrapper.find('[data-testid="avc-codes-empty"]').exists()).toBe(true)
  })

  it('the whole panel renders for the real phone file frame (scale check)', () => {
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(readFileSync('bad-examples/VID_20231118_014020.mp4'))
    } catch {
      return // gitignored — the corpus test above is the committed pin
    }
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'phone.mp4')
    fileStore.openAvcSampleAt(0)
    const timeline = useTimelineStore()
    const tokenIdx = timeline.steps.findIndex((s) => s.type === 'avc:cavlc')
    expect(tokenIdx).toBeGreaterThan(0)
    timeline.goTo(tokenIdx)
    const wrapper = mount(AvcCavlcDetail)
    expect(wrapper.find('[data-testid="avc-code-anatomy"]').exists()).toBe(true)
  })
})
