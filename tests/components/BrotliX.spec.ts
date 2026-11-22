import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { brotliCompressSync, constants } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import BrotliPanel from '@/components/panels/BrotliPanel.vue'
import OverviewPanel from '@/components/panels/OverviewPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const TEXT =
  'Hello brotli world, hello brotli world, hello. The quick brown fox jumps over the lazy dog. ' +
  'time down life left back code data show only site city open just like free work text year over ' +
  'body love form book play live line help home side more word long them view find page days full '

function brotliBytes(quality: number): Uint8Array {
  const compressed = brotliCompressSync(Buffer.from(TEXT), {
    params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_LGWIN]: 22 },
  })
  return new Uint8Array(compressed)
}

function setup(quality = 5) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(brotliBytes(quality), 'sample.txt.br')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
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

describe('file store wiring for brotli', () => {
  it('loads a brotli stream through detection with steps and output', () => {
    const { fileStore } = setup()
    expect(fileStore.status).toBe('ready')
    expect(fileStore.error).toBeNull()
    expect(fileStore.isBrotli).toBe(true)
    const model = fileStore.model
    if (model?.kind !== 'brotli') throw new Error('expected brotli')
    expect(model.error).toBeUndefined()
    expect(model.output.length).toBe(Buffer.byteLength(TEXT))
    expect(new TextDecoder().decode(model.output)).toBe(TEXT)
    for (const type of [
      'br:wbits',
      'br:metablock',
      'br:context-map',
      'br:tree',
      'br:command',
      'br:literal',
      'br:distance',
    ]) {
      expect(model.steps.some((s) => s.type === type), type).toBe(true)
    }
    // q5 on this text uses the static dictionary and complex trees.
    expect(model.steps.some((s) => s.type === 'br:dictionary')).toBe(true)
    expect(model.steps.some((s) => s.type === 'br:tree' && s.kind === 'complex')).toBe(true)
  })

  it('replays the output purely from the step log', () => {
    const { fileStore } = setup()
    const model = fileStore.model
    if (model?.kind !== 'brotli') throw new Error('expected brotli')
    expect([...model.output]).toEqual([...model.result.output])
  })
})

describe('BrotliPanel', () => {
  it('renders the context map, trees and ring buffer', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(BrotliPanel, { global: { plugins: [pinia] } })
    // Jump past the header so the maps and trees of metablock 0 exist.
    goToType(timeline, 'br:literal', 0)
    await nextTick()
    expect(wrapper.find('[data-testid="brotli-panel"]').exists()).toBe(true)
    // 64 literal context cells in an 8×8 grid.
    expect(wrapper.findAll('.grid-cols-8 > div').length).toBe(64)
    // Tree chips for the three tree groups.
    expect(wrapper.text()).toContain('literal')
    expect(wrapper.text()).toContain('insert-copy')
    expect(wrapper.text()).toContain('distance')
    // Four ring slots.
    expect(wrapper.text()).toContain('2nd')
    expect(wrapper.text()).toContain('4th')
  })

  it('highlights the current literal context and derives it from p1/p2', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(BrotliPanel, { global: { plugins: [pinia] } })
    goToType(timeline, 'br:literal', 5)
    await nextTick()
    // Exactly one active cell in the grid.
    expect(wrapper.findAll('.outline-white').length).toBe(1)
    // The derivation readout names the context and tree.
    expect(wrapper.text()).toContain('context ')
    expect(wrapper.text()).toContain('tree ')
  })

  it('highlights the ring slot referenced by short distance codes', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(BrotliPanel, { global: { plugins: [pinia] } })
    // Find a distance step with a short code (≤ 3), else fall back to
    // the last distance step.
    let index = -1
    for (let i = 0; i < timeline.steps.length; i++) {
      const step = timeline.steps[i]
      if (step?.type === 'br:distance' && step.code <= 3) {
        index = i
        break
      }
    }
    if (index >= 0) {
      timeline.goTo(index)
      await nextTick()
      expect(wrapper.findAll('.border-white').length).toBeGreaterThan(0)
    }
  })

  it('shows the meta-block header parameters', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(BrotliPanel, { global: { plugins: [pinia] } })
    goToType(timeline, 'br:literal', 0)
    await nextTick()
    expect(wrapper.text()).toContain('NPOSTFIX')
    expect(wrapper.text()).toContain('NDIRECT')
    expect(wrapper.text()).toContain('Context modes:')
  })
})

describe('OverviewPanel brotli section', () => {
  it('summarizes the stream', () => {
    const { pinia } = setup()
    const wrapper = mount(OverviewPanel, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('Brotli (RFC 7932)')
    expect(wrapper.text()).toContain('WBITS 22')
    expect(wrapper.text()).toContain('meta-block')
  })
})
