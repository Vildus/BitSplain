/**
 * The AVC codes view (Blocks & Codes tab): the macroblock's own codes
 * as a scrub with per-code ANATOMY (the bit decomposition, the
 * mappings, the intra-mode derivation), a VLC step's anatomy with the
 * nC derivation and the level code's decomposition, and the VLC
 * table system — the JPEG treatment (chips to pin, the sticky
 * last-used table, the shared HuffmanTableView + tree).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import AvcCavlcDetail from '@/components/panels/AvcCavlcDetail.vue'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type { AvcCavlcStep, DecodeStep } from '@/lib/steps'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

/** The sample opened, with the timeline cursor at the first step of
 * the given kind (or type prefix). */
function openAt(find: (s: DecodeStep) => boolean): ReturnType<typeof useTimelineStore> {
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

  it('scrubs the macroblock codes with the substep scrubber', async () => {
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
    // The substep scrubber (the main-timeline-style slider): its max
    // is the last code index, its value follows the cursor.
    const slider = scrub.find('input[type="range"]')
    expect(slider.exists()).toBe(true)
    expect((slider.element as HTMLInputElement).max).toBe('19')
    expect((slider.element as HTMLInputElement).value).toBe('0')
    // The cursor moves: click the next button, the highlight advances.
    expect(rows[0]!.classes()).toContain('bg-cyan-950')
    await scrub.findAll('button')[1]!.trigger('click')
    expect(wrapper.findAll('li')[1]!.classes()).toContain('bg-cyan-950')
    expect((slider.element as HTMLInputElement).value).toBe('1')
  })

  it('the selected MB code has an anatomy: the bits, the mapping, the derivation', async () => {
    const timeline = openAt((s) => s.type === 'avc:mb')
    const wrapper = mount(AvcCavlcDetail)
    // mb_type (code 0): the Exp-Golomb decomposition + Table 7-11
    // with the matched row highlighted.
    let anatomy = wrapper.find('[data-testid="avc-mb-code-anatomy"]')
    expect(anatomy.exists()).toBe(true)
    expect(anatomy.text()).toContain('codeNum')
    const mbTypeTable = wrapper.find('[data-testid="avc-mbtype-table"]')
    expect(mbTypeTable.exists()).toBe(true)
    expect(mbTypeTable.text()).toContain('I_PCM')
    const matched = mbTypeTable.findAll('tr').filter((tr) => tr.classes().includes('bg-cyan-950'))
    expect(matched.length).toBe(1)
    expect(matched[0]!.text()).toContain('I_NxN')

    // A mode code (row 1 = intra4x4_pred_mode[0]): the flag+rem
    // decomposition and the DERIVATION from the neighbors — MB0 is
    // the picture's corner, so the neighbors are unavailable and the
    // predicted mode falls back to DC (2).
    await wrapper.findAll('li')[1]!.trigger('click')
    await nextTick()
    anatomy = wrapper.find('[data-testid="avc-mb-code-anatomy"]')
    expect(anatomy.text()).toContain('the prev_intra_pred_mode flag')
    const derivation = wrapper.find('[data-testid="avc-mode-derivation"]')
    expect(derivation.exists()).toBe(true)
    expect(derivation.text()).toContain('min(A, B)')
    expect(derivation.text()).toContain('unavailable')
    // The meanings are the honest derivation: the flag-only case or
    // the rem→mode arithmetic (mode = rem < pred ? rem : rem + 1).
    const meanings = wrapper.findAll('li').map((r) => r.text())
    expect(meanings.some((t) => /rem \d+ → mode \d+ of 9/.test(t))).toBe(true)
    expect(meanings.some((t) => t.includes('uses the predicted mode, min(A,B)'))).toBe(true)

    // A MB with real neighbors: MB (0,1) — its block 0 has a left
    // neighbor, so the derivation names its mode.
    const mb1 = timeline.steps.findIndex((s) => s.type === 'avc:mb' && (s as { mbCol?: number }).mbCol === 1)
    timeline.goTo(mb1)
    await nextTick()
    await wrapper.findAll('li')[1]!.trigger('click')
    await nextTick()
    const derived = wrapper.find('[data-testid="avc-mode-derivation"]').text()
    expect(derived).toMatch(/mode \d+/)
  })

  it('shows the coeff_token anatomy, the nC derivation, and the matched table entry', async () => {
    openAt((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === 'coeff-token')
    const wrapper = mount(AvcCavlcDetail)
    const anatomy = wrapper.find('[data-testid="avc-code-anatomy"]')
    expect(anatomy.exists()).toBe(true)
    expect(anatomy.text()).toContain('nC')
    // The nC derivation: where the context number came from (the
    // first block of the picture has no neighbors).
    expect(anatomy.text()).toContain('no neighbors available → 0')
    // The table the code came from, with the matched entry
    // highlighted (the shared view's sky highlight).
    const table = wrapper.find('[data-testid="avc-vlc-table"]')
    expect(table.exists()).toBe(true)
    expect(table.text()).toContain('Table 9-5')
    const matched = table.findAll('tr').filter((tr) => tr.classes().some((c) => c.startsWith('bg-sky-900')))
    expect(matched.length).toBe(1)
    expect(matched[0]!.text()).toContain('00000000001110')
    // The tree is there too, with the matched code's path.
    expect(table.find('svg').exists()).toBe(true)
    // The sort buttons genuinely reorder: canonical (the default) is
    // by code length, by-symbol by payload.
    const symbols = () =>
      table.findAll('tbody tr').map((tr) => Number((tr.attributes('data-testid') ?? '').replace('huffman-row-', '')))
    const canonical = symbols()
    expect(canonical.length).toBeGreaterThan(1)
    await table.find('[data-testid="huffman-sort-symbol"]').trigger('click')
    const bySymbol = symbols()
    expect(bySymbol).not.toEqual(canonical)
    expect([...bySymbol].sort((a, b) => a - b)).toEqual(bySymbol)
    await table.find('[data-testid="huffman-sort-canonical"]').trigger('click')
    expect(symbols()).toEqual(canonical)
  })

  it('the table is sticky and pinnable (auto by default, auto is the way back)', async () => {
    const timeline = openAt((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === 'coeff-token')
    const wrapper = mount(AvcCavlcDetail)
    // The reason: the current read decodes from it.
    expect(wrapper.find('[data-testid="avc-vlc-table"]').text()).toContain('the current read decodes from it')

    // The auto chip is there, selected by default: the standard
    // active fill, the label just "auto" (no appended text — the
    // followed chip's outline shows what auto picked).
    const auto = wrapper.find('[data-testid="auto-follow-chip"]')
    expect(auto.exists()).toBe(true)
    expect(auto.classes()).toContain('bg-sky-600')
    expect(auto.text()).toBe('auto')
    // The step-followed variant chip carries the amber OUTLINE (no
    // fill) while auto is on.
    const followed = wrapper.find('[data-testid="avc-family-token"]')
    expect(followed.classes()).toContain('border-amber-500')
    expect(followed.classes()).not.toContain('bg-amber-600')

    // Jump to an avc:mb step: the table STAYS (auto's sticky
    // fallback), the reason explains.
    const mbIdx = timeline.steps.findIndex((s) => s.type === 'avc:mb')
    timeline.goTo(mbIdx)
    await nextTick()
    const table = wrapper.find('[data-testid="avc-vlc-table"]')
    expect(table.exists()).toBe(true)
    expect(table.text()).toContain('not table reads')

    // Pin a variant: the chip goes slate-pinned, auto deactivates,
    // the reason says so. Clicking the pinned chip AGAIN does
    // nothing (pins never toggle-unpin).
    await wrapper.find('[data-testid="avc-variant-token:m1"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="avc-vlc-table"]').text()).toContain('pinned')
    expect(wrapper.find('[data-testid="avc-vlc-table"]').text()).toContain('chroma DC')
    expect(auto.classes()).not.toContain('bg-sky-600')
    // Pinned = the full slate fill (not the outline).
    expect(followed.classes()).not.toContain('border-amber-500')
    await wrapper.find('[data-testid="avc-variant-token:m1"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="avc-vlc-table"]').text()).toContain('pinned')

    // Auto is the only way back: following again.
    await auto.trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="avc-vlc-table"]').text()).not.toContain('pinned —')
    expect(auto.classes()).toContain('bg-sky-600')
  })

  it('shows the level code\'s structured decomposition (the slot swap: no table on levels)', () => {
    openAt((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === 'level')
    const wrapper = mount(AvcCavlcDetail)
    const anatomy = wrapper.find('[data-testid="avc-level-anatomy"]')
    expect(anatomy.exists()).toBe(true)
    expect(anatomy.text()).toContain('NOT table-coded')
    expect(anatomy.text()).toContain('leading zero')
    expect(anatomy.text()).toContain('suffixLength')
    // The SLOT SWAP: a level read has no table — the section HIDES
    // (its explainer takes the slot, right below the dl, on screen).
    expect(wrapper.find('[data-testid="avc-vlc-table"]').exists()).toBe(false)
    // The block-chips row never wraps — a horizontal scroller.
    const chips = wrapper.find('[data-testid="avc-block-chips"]')
    expect(chips.exists()).toBe(true)
    expect(chips.classes()).toContain('overflow-x-auto')
  })

  it('a PINNED table survives the slot swap (browsing wins)', async () => {
    const timeline = openAt((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === 'coeff-token')
    const wrapper = mount(AvcCavlcDetail)
    // Pin, then scrub to a level read: the table STAYS, the level
    // explainer drops below it.
    await wrapper.find('[data-testid="avc-variant-token:m1"]').trigger('click')
    const levelIdx = timeline.steps.findIndex((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === 'level')
    timeline.goTo(levelIdx)
    await nextTick()
    const table = wrapper.find('[data-testid="avc-vlc-table"]')
    expect(table.exists()).toBe(true)
    expect(table.text()).toContain('pinned')
    const anatomy = wrapper.find('[data-testid="avc-level-anatomy"]')
    expect(anatomy.exists()).toBe(true)
    // The table PRECEDES the explainer in document order.
    expect(
      (table.element as HTMLElement).compareDocumentPosition(anatomy.element as HTMLElement) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)
  })

  it('the anatomy rows are a FIXED set — six rows at every read kind, the rest disabled', () => {
    const kinds: AvcCavlcStep['kind'][] = ['coeff-token', 't1', 'level', 'total-zeros', 'run-before']
    for (const kind of kinds) {
      openAt((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === kind)
      const wrapper = mount(AvcCavlcDetail)
      const dl = wrapper.find('[data-testid="avc-code-rows"]')
      expect(dl.exists(), `${kind}: the rows block`).toBe(true)
      const dts = dl.findAll('dt')
      const dds = dl.findAll('dd')
      // Six fixed rows — the height never changes between kinds.
      expect(dts.length, `${kind}: six rows`).toBe(6)
      expect(dds.length, `${kind}: six values`).toBe(6)
      expect(dts.map((d) => d.text())).toEqual(['code', 'nC', 'level_prefix', 'value', 'total_zeros', 'run'])
      // The applicable row is live, the others disabled (dimmed,
      // with a placeholder naming why).
      const disabled = dts.filter((d) => d.classes().includes('text-slate-600'))
      expect(disabled.length, `${kind}: some disabled rows`).toBeGreaterThan(0)
      expect(dds.some((d) => d.classes().includes('text-slate-600')), `${kind}: dimmed placeholders`).toBe(true)
    }
  })

  it('shows the t1 sign bit\'s explanation (a raw bit, no code)', () => {
    openAt((s) => s.type === 'avc:cavlc' && (s as AvcCavlcStep).kind === 't1')
    const wrapper = mount(AvcCavlcDetail)
    expect(wrapper.find('[data-testid="avc-t1-anatomy"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-t1-anatomy"]').text()).toContain('RAW SIGN BIT')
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
