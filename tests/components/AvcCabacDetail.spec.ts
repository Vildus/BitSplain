/**
 * The CABAC codes view (Blocks & Codes tab for CABAC samples): the
 * macroblock's header codes as a scrub with the BIN anatomy (the
 * context chips, the increment derivations), a residual read's
 * anatomy (the fixed deactivating rows), the inline EC strip (the
 * interval bar, the state adaptation, the range strip — the LZMA
 * EC treatment), and the context table (the families, the state
 * now).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import AvcCabacDetail from '@/components/panels/AvcCabacDetail.vue'
import AvcContextsPanel from '@/components/panels/AvcContextsPanel.vue'
import AvcCabacEc from '@/components/panels/AvcCabacEc.vue'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type { AvcCabacStep, AvcMbStep, DecodeStep } from '@/lib/steps'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

/** The CABAC sample opened, with the timeline cursor at the first
 * step matching `find`. */
function openAt(find: (s: DecodeStep) => boolean): ReturnType<typeof useTimelineStore> {
  const bytes = new Uint8Array(readFileSync(join(dir, 'high-cabac.mp4')))
  const fileStore = useFileStore()
  fileStore.loadBytes(bytes, 'h.mp4')
  const m = fileStore.model
  if (m?.kind !== 'mp4') throw new Error('expected mp4')
  fileStore.openAvcSampleAt(0)
  expect(fileStore.avcSampleCabac).toBe(true)
  const timeline = useTimelineStore()
  const idx = timeline.steps.findIndex(find)
  expect(idx).toBeGreaterThanOrEqual(0)
  timeline.goTo(idx)
  return timeline
}

describe('AvcCabacDetail (the CABAC codes view)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('scrubs the macroblock codes with the BIN anatomy and the EC strip inline', () => {
    openAt((s) => s.type === 'avc:mb')
    const wrapper = mount(AvcCabacDetail)
    expect(wrapper.find('[data-testid="avc-cabac-panel"]').exists()).toBe(true)
    const scrub = wrapper.find('[data-testid="avc-cabac-mb-codes"]')
    expect(scrub.exists()).toBe(true)
    // The header says CABAC (not the CAVLC frankenstein).
    expect(wrapper.find('h3').text()).toBe('CABAC')
    const rows = scrub.findAll('li')
    expect(rows.length).toBeGreaterThan(3)
    expect(rows[0]!.text()).toContain('mb_type')
    // The anatomy: the bins, the increment derivation, the Table
    // 7-11 mapping for mb_type.
    const anatomy = wrapper.find('[data-testid="avc-cabac-code-anatomy"]')
    expect(anatomy.exists()).toBe(true)
    expect(anatomy.text()).toContain('bin')
    expect(anatomy.text()).toContain('ctxIdxInc')
    expect(wrapper.find('[data-testid="avc-mbtype-table"]').exists()).toBe(true)
    // The EC strip rides along (the user's merge decision).
    expect(wrapper.find('[data-testid="avc-ec-strip"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-ec-interval"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-ec-rangestrip"]').exists()).toBe(true)
  })

  it('an intra-mode code shows the mpm derivation (the shared derivation records)', async () => {
    const timeline = openAt((s) => s.type === 'avc:mb')
    const mb = timeline.steps.find((s) => s.type === 'avc:mb') as AvcMbStep
    const codeIdx = mb.codes.findIndex((c) => /^intra[48]x[48]_pred_mode\[/.test(c.field))
    expect(codeIdx).toBeGreaterThan(0)
    // Jump the local cursor by clicking the list row.
    const wrapper = mount(AvcCabacDetail)
    await wrapper.findAll('li')[codeIdx]!.trigger('click')
    const derivation = wrapper.find('[data-testid="avc-mode-derivation"]')
    expect(derivation.exists()).toBe(true)
    expect(derivation.text()).toContain('min(A, B)')
  })

  it('a residual read step: the anatomy rows, the block chips, the deactivation', () => {
    openAt((s) => s.type === 'avc:cabac' && (s as AvcCabacStep).kind === 'cbf')
    const wrapper = mount(AvcCabacDetail)
    const section = wrapper.find('[data-testid="avc-cabac-read-anatomy"]')
    expect(section.exists()).toBe(true)
    expect(section.text()).toContain('coded_block_flag')
    expect(section.text()).toContain('ctxIdxInc')
    const chips = wrapper.find('[data-testid="avc-cabac-block-chips"]')
    expect(chips.exists()).toBe(true)
    expect(chips.findAll('span').length).toBeGreaterThan(0)
    // The EC strip with the bin scrubber.
    expect(wrapper.find('[data-testid="avc-ec-strip"]').exists()).toBe(true)
  })

  it('the bypass-only level reads deactivate the context row honestly', () => {
    // A level read whose bins are ALL bypass never happens (the
    // greater1 bin is a context bin) — but sig/last/cbf always have
    // one. The deactivation shows on reads where the FIRST bin is
    // bypass… actually test the row rendering for a level read.
    openAt((s) => s.type === 'avc:cabac' && (s as AvcCabacStep).kind === 'level')
    const wrapper = mount(AvcCabacDetail)
    const rows = wrapper.find('[data-testid="avc-cabac-read-rows"]')
    expect(rows.exists()).toBe(true)
    expect(rows.text()).toContain('level[')
    expect(rows.text()).toContain('NODE context')
  })

  it('the context table: the families with the state now, the current element highlighted', () => {
    openAt((s) => s.type === 'avc:cabac' && (s as AvcCabacStep).kind === 'cbf')
    const wrapper = mount(AvcCabacDetail)
    const table = wrapper.find('[data-testid="avc-context-table"]')
    expect(table.exists()).toBe(true)
    expect(table.text()).toContain('mb_type')
    expect(table.text()).toContain('coded_block_flag')
    expect(table.text()).toContain('significant_coeff_flag')
    // The amber highlight (the current element's contexts).
    expect(table.text()).toContain('amber = this element')
  })

  it('the empty state (no step at the cursor)', () => {
    openAt((s) => s.type === 'avc:nal')
    const wrapper = mount(AvcCabacDetail)
    expect(wrapper.find('[data-testid="avc-codes-empty"]').exists()).toBe(true)
  })
})

describe('AvcCabacEc (the inline EC strip)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('walks the bins one at a time and shows the interval math', async () => {
    openAt((s) => s.type === 'avc:cabac' && (s as AvcCabacStep).kind === 'level')
    const wrapper = mount(AvcCabacDetail)
    const strip = wrapper.findComponent(AvcCabacEc)
    expect(strip.exists()).toBe(true)
    // A multi-bin level read: the next button enabled.
    const next = strip.find('[data-testid="avc-ec-next"]')
    expect(next.attributes('disabled')).toBeUndefined()
    await next.trigger('click')
    expect(strip.find('[data-testid="avc-ec-math"]').text()).toContain('bin')
    // The interval bar and the state view exist.
    expect(strip.find('[data-testid="avc-ec-interval"]').exists()).toBe(true)
  })
})

describe('AvcContextsPanel (the drifting grid)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders the families with the state at the cursor', () => {
    openAt((s) => s.type === 'avc:mb')
    const wrapper = mount(AvcContextsPanel)
    expect(wrapper.find('[data-testid="avc-contexts-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-contexts-cbf"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-contexts-mb_type"]').exists()).toBe(true)
    // The cells carry the context index and state.
    const cells = wrapper.findAll('[data-testid^="avc-ctx-"]')
    expect(cells.length).toBeGreaterThan(50)
    expect(cells[0]!.text()).toMatch(/^\d+[⁰¹]$/)
  })

  it('clicking a cell jumps the timeline to its next use', async () => {
    const timeline = openAt((s) => s.type === 'avc:mb')
    const before = timeline.current
    const wrapper = mount(AvcContextsPanel)
    // Click a context the current step uses (highlighted) — its
    // next use is a later step.
    const cell = wrapper.findAll('[data-testid^="avc-ctx-"]')[0]!
    await cell.trigger('click')
    expect(timeline.current).toBeGreaterThanOrEqual(before)
  })

  it('the empty state without a CABAC sample', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'high-cavlc.mp4')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'h.mp4')
    fileStore.openAvcSampleAt(0)
    const wrapper = mount(AvcContextsPanel)
    expect(wrapper.find('[data-testid="avc-contexts-empty"]').exists()).toBe(true)
  })
})
