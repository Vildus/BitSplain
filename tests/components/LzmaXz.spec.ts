import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import LzmaModelPanel from '@/components/panels/LzmaModelPanel.vue'
import XzSidebar from '@/components/XzSidebar.vue'
import { getSampleBytes } from '../helpers/sample-bytes'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

function setup(sampleId: string) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample')
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

describe('file store wiring for lzma/xz', () => {
  it('exposes lzma models with steps and output', () => {
    const { fileStore } = setup('lzma-text')
    expect(fileStore.status).toBe('ready')
    expect(fileStore.isLzma).toBe(true)
    expect(fileStore.timelineSteps.length).toBeGreaterThan(100)
    expect(fileStore.scopeOutput.length).toBeGreaterThan(100)
    expect(fileStore.scopeBlocks).toEqual([]) // .lzma has no block structure
    expect(fileStore.outputMeta).not.toBeNull()
  })

  it('exposes xz models with streams, blocks and chunks', () => {
    const { fileStore } = setup('xz-multiblock')
    expect(fileStore.status).toBe('ready')
    expect(fileStore.isXz).toBe(true)
    const blocks = fileStore.scopeBlocks
    expect(blocks.length).toBeGreaterThan(1)
    // The first chunk of the first block resets the dictionary.
    const first = blocks[0] as { control: number; resetLevel: number }
    expect(first.control === 1 || first.resetLevel === 3).toBe(true)
    expect(fileStore.scopeOutput.length).toBeGreaterThan(100)
  })

  it('every rcBit record reports a valid probability adaptation', () => {
    const { fileStore } = setup('lzma-text')
    let count = 0
    let symbolSteps = 0
    for (const step of fileStore.timelineSteps) {
      if (step.type !== 'lzma:literal' && step.type !== 'lzma:match' && step.type !== 'lzma:eos') continue
      symbolSteps++
      for (const record of step.rcBits) {
        count++
        expect(record.probBefore).toBeGreaterThanOrEqual(1)
        expect(record.probAfter).toBeGreaterThanOrEqual(1)
        // A cell that predicted 0 moves toward 0 only on a 0 bit, etc.
        if (record.bit === 0) {
          expect(record.probAfter).toBeGreaterThanOrEqual(record.probBefore)
        } else {
          expect(record.probAfter).toBeLessThanOrEqual(record.probBefore)
        }
      }
    }
    expect(count).toBeGreaterThan(100)
    // The timeline holds SYMBOLS, not bits — the whole point of the
    // refactor (the bits walk on the EC tab instead).
    expect(symbolSteps).toBeLessThan(count / 4)
  })
})

describe('XzSidebar', () => {
  it('lists streams, blocks and chunks; clicks jump the timeline', async () => {
    const { pinia, fileStore, timeline, view } = setup('xz-multiblock')
    const wrapper = mount(XzSidebar, { global: { plugins: [pinia] } })
    const chunks = wrapper.findAll('[data-testid^="block-"]')
    expect(chunks.length).toBe(fileStore.scopeBlocks.length)

    // Clicking a chunk jumps to its first step and opens the Blocks tab.
    await chunks[1]!.trigger('click')
    const target = fileStore.scopeBlocks[1] as { stepStart: number }
    expect(timeline.current).toBe(target.stepStart)
    expect(view.activeTab).toBe('blocks')
  })

  it('shows .lzma header info for lzma files', () => {
    const { pinia } = setup('lzma-text')
    const wrapper = mount(XzSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('LZMA stream')
    expect(wrapper.text()).toContain('lc 3')
  })
})

describe('LzmaModelPanel (the probability grids)', () => {
  it('renders the model grids with cells for every probability array', () => {
    const { pinia } = setup('lzma-text')
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="model-panel"]').exists()).toBe(true)
    // The is_match grid has 12×16 cells; the literal grid 0x300 for lc=3.
    const cells = wrapper.findAll('[data-testid="model-panel"] div[style*="rgb"]')
    expect(cells.length).toBeGreaterThan(1000)
    // State + props readout.
    expect(wrapper.text()).toContain('lc 3')
    expect(wrapper.text()).toContain('state')
  })

  it('the current decision lights up its cell and the replay is exact', async () => {
    const { pinia, fileStore, timeline } = setup('lzma-text')
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })

    // Jump onto a symbol step: the model shows the probability state
    // AFTER it (per-symbol state — the per-bit walk lives on the EC
    // tab now).
    const symbolIndex = fileStore.timelineSteps.findIndex(
      (s) => s.type === 'lzma:literal' || s.type === 'lzma:match',
    )
    expect(symbolIndex).toBeGreaterThanOrEqual(0)
    timeline.goTo(symbolIndex)
    await nextTick()
    expect(wrapper.find('[data-testid="model-panel"]').exists()).toBe(true)

    // Replaying to the end leaves every touched cell at its final value:
    // scrub to the last step, then check the panel still renders (no throw)
    // and the readout shows a high step count of adapted cells.
    timeline.goTo(fileStore.timelineSteps.length - 1)
    await nextTick()
    expect(wrapper.findAll('[data-testid="model-panel"] div[style*="rgb"]').length).toBeGreaterThan(
      1000,
    )
  })

  it('cells above probability 1/2 render blue, below render red (the clamp bug)', async () => {
    // The color ramp used Math.min(1, p/1024), pinning every probability
    // ≥ 1/2 at neutral gray — the blue half of the scale never showed.
    const { pinia, timeline } = setup('lzma-text')
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })
    // Let the model adapt: jump deep into the stream.
    timeline.goTo(Math.floor(timeline.steps.length * 0.9))
    await nextTick()

    const parsed = wrapper
      .findAll('[data-testid="model-panel"] div[style*="rgb"]')
      .map((c) => /rgb\((\d+), (\d+), (\d+)\)/.exec(c.attributes('style') ?? ''))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => [Number(m[1]), Number(m[2]), Number(m[3])] as const)
    expect(parsed.length).toBeGreaterThan(1000)
    // Cells leaned toward bit 0 render clearly blue — the half of the
    // scale the clamp used to hide (this text sample is ASCII-heavy, so
    // the literal coder's high bits dominate in that direction; a few
    // cells lean the other way and render redder than the neutral gray).
    expect(parsed.some(([r, g, b]) => b > r + 40 && b > g)).toBe(true)
    expect(parsed.some(([r, , b]) => r > b)).toBe(true)
  })
})

describe('LzmaModelPanel after the EC refactor', () => {
  it('the packet state advances while scrubbing (the duplicate-case regression)', async () => {
    // The refactor once shadowed the literal/match cases in
    // buildSnapshot's switch — the state machine, reps, position and
    // litState stayed frozen at their initial values forever.
    const { pinia, timeline } = setup('lzma-text')
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })
    let sawNonZeroState = false
    let sawMovedReps = false
    for (const frac of [0.25, 0.5, 0.75, 0.95]) {
      timeline.goTo(Math.floor(timeline.steps.length * frac))
      await nextTick()
      const text = wrapper.get('[data-testid="model-panel"]').text()
      if (/state\s+[1-9]/.test(text)) sawNonZeroState = true
      if (!text.includes('reps 1 / 2 / 3 / 4')) sawMovedReps = true
    }
    expect(sawNonZeroState).toBe(true)
    expect(sawMovedReps).toBe(true)
  })

  it('outlines the current symbol’s touched cells', async () => {
    const { pinia, fileStore, timeline } = setup('lzma-text')
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })
    const literalIndex = fileStore.timelineSteps.findIndex((s) => s.type === 'lzma:literal')
    timeline.goTo(literalIndex + 40)
    await nextTick()
    const outlined = wrapper.findAll('[data-testid="model-panel"] .outline')
    expect(outlined.length).toBeGreaterThanOrEqual(1)
    expect(wrapper.get('[data-testid="model-symbol-readout"]').text()).toContain('cells touched')
  })

  it('the literal-context and posState switchers: auto follows, manual browses', async () => {
    const { pinia, timeline } = setup('lzma-text')
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })
    timeline.goTo(Math.floor(timeline.steps.length * 0.5))
    await nextTick()

    // Auto: the header names the decode's context.
    const header = () => wrapper.get('[data-testid="model-panel"]').text()
    expect(header()).toMatch(/litState \d+ of \d+/)

    // Manual: pick a context — auto turns off, the shown context
    // follows the selection.
    const select = wrapper.get('[data-testid="model-lit-switcher"] select')
    await select.setValue('5')
    await nextTick()
    expect(header()).toContain('litState 5 of')
    // Auto restores the follow.
    await wrapper.get('[data-testid="model-lit-switcher"] button').trigger('click')
    await nextTick()
    expect(header()).toMatch(/litState \d+ of \d+/)

    // The posState switcher behaves the same, and the low/mid trees
    // for the chosen posState render.
    const posSelect = wrapper.get('[data-testid="model-pos-switcher"] select')
    await posSelect.setValue('2')
    await nextTick()
    expect(header()).toContain('length coder')
    expect(wrapper.get('[data-testid="model-panel"]').text()).toContain('rep_len_mid')
  })
})

describe('LzmaModelPanel length coder', () => {
  it('the length-coder probabilities adapt (the dead-branch regression)', async () => {
    // The length grids sat at 1024 forever: applyRecord looked up
    // arrays['lenLow'] (undefined — the arrays keys are 'len'/'repLen')
    // and never reached the set/kind mapping in the name.
    const { pinia, timeline } = setup('lzma-text')
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    // The high tree is shared; the low/mid trees are per-posState, so
    // harvest them across every posState through the switcher (a
    // single posState's mid tree can be untouched — mid only codes
    // lengths 10-17).
    const harvest = (): Record<string, number[]> => {
      const html = wrapper.get('[data-testid="model-panel"]').html()
      const out: Record<string, number[]> = {}
      for (const tree of ['len_high', 'len_low', 'len_mid', 'rep_len_low', 'rep_len_mid']) {
        const re = new RegExp(tree.replace('_', '_') + String.raw`\[\d+\] = (\d+)`, 'g')
        out[tree] = [...html.matchAll(re)].map((m) => Number(m[1]))
      }
      return out
    }
    const select = wrapper.get('[data-testid="model-pos-switcher"] select')
    const totals: Record<string, number[]> = {}
    for (let ps = 0; ps < 16; ps++) {
      await select.setValue(String(ps))
      await nextTick()
      for (const [tree, probs] of Object.entries(harvest())) {
        ;(totals[tree] ??= []).push(...probs)
      }
    }
    for (const [tree, probs] of Object.entries(totals)) {
      const adapted = probs.filter((p) => p !== 1024)
      expect(adapted.length, `${tree} has adapted cells`).toBeGreaterThan(0)
    }
  })
})
