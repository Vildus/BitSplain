import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import BzSidebar from '@/components/BzSidebar.vue'
import BzBlockDetail from '@/components/BzBlockDetail.vue'
import BwtPanel from '@/components/panels/BwtPanel.vue'
import MtfPanel from '@/components/panels/MtfPanel.vue'
import { getSampleBytes } from '../helpers/sample-bytes'
import { replayBzBlock } from '@/lib/bzip2/replay'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

function setup(sampleId = 'bzip2-text') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.txt.bz2')
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

/** Jump the timeline to the n-th step of a given type (relative to the log). */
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

describe('file store wiring for bzip2', () => {
  it('loads the sample with blocks, steps and output', () => {
    const { fileStore } = setup()
    expect(fileStore.status).toBe('ready')
    expect(fileStore.isBzip2).toBe(true)
    const model = fileStore.model
    if (model?.kind !== 'bzip2') throw new Error('expected bzip2')
    expect(model.streams).toHaveLength(1)
    expect(model.blocks).toHaveLength(1)
    expect(model.blocks[0]!.crcOk).toBe(true)
    expect(model.output.length).toBeGreaterThan(100)
    // The whole pipeline is in the step log.
    for (const type of ['bz:run', 'bz:mtf', 'bz:eob', 'bz:bwt-row', 'bz:rle-copy', 'bz:footer']) {
      expect(model.steps.some((s) => s.type === type), type).toBe(true)
    }
  })

  it('scopeBlocks keys are member=stream, index=global block', () => {
    const { fileStore } = setup('bzip2-multiblock')
    expect(fileStore.scopeBlocks.length).toBeGreaterThan(1)
    for (const block of fileStore.scopeBlocks) {
      if (!('blockIndex' in block)) continue
      expect(block.memberIndex).toBe(0)
      expect(block.index).toBe(block.blockIndex)
    }
  })
})

describe('BzSidebar', () => {
  it('lists streams, blocks and CRC badges', () => {
    const { pinia } = setup('bzip2-multiblock')
    const wrapper = mount(BzSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="bz-sidebar"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('stream #0')
    expect(wrapper.text()).toContain('block #2')
    expect(wrapper.text()).toContain('CRC ✓')
  })

  it('block buttons jump the timeline to the block step range', async () => {
    const { pinia, timeline } = setup('bzip2-multiblock')
    const wrapper = mount(BzSidebar, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="block-0-1"]').trigger('click')
    await nextTick()
    const model = timeline.steps // touch to ensure reactivity settled
    void model
    expect(timeline.current).toBeGreaterThanOrEqual(0)
    const view = useViewStore()
    expect(view.selectedBlockKey).toBe('0:1')
  })
})

describe('replayBzBlock', () => {
  it('replays the MTF list exactly as the decoder moved it', () => {
    const { fileStore, timeline } = setup()
    const model = fileStore.model
    if (model?.kind !== 'bzip2') throw new Error('expected bzip2')
    const block = model.blocks[0]!

    // Jump deep into the symbol stream and compare against a manual
    // replay of the mtf/run steps before the cursor.
    goToType(timeline, 'bz:mtf', 30)
    const state = replayBzBlock(block, timeline.steps, timeline.current)
    // Values = mtf steps + run steps decoded so far (runs repeat the front).
    const end = Math.min(timeline.current, block.stepEnd - 1)
    let expectedValues = 0
    for (let i = block.stepStart; i <= end; i++) {
      const step = timeline.steps[i]
      if (step?.type === 'bz:mtf' || step?.type === 'bz:run') expectedValues++
    }
    expect(state.values).toBe(expectedValues)
    // Symbol reads ≥ values: run digits (RUNA/RUNB) and EOB count as reads.
    expect(state.symbolReads).toBeGreaterThanOrEqual(expectedValues)

    const manual = [...block.usedBytes]
    for (let i = block.stepStart; i <= end; i++) {
      const step = timeline.steps[i]
      if (step?.type === 'bz:mtf') {
        const value = manual[step.position]!
        manual.splice(step.position, 1)
        manual.unshift(value)
      }
    }
    expect(state.list).toEqual(manual)
  })

  it('computes the active Huffman table from symbol reads', () => {
    const { fileStore, timeline } = setup()
    const model = fileStore.model
    if (model?.kind !== 'bzip2') throw new Error('expected bzip2')
    const block = model.blocks[0]!
    const eobIndex = goToType(timeline, 'bz:eob')
    const state = replayBzBlock(block, timeline.steps, timeline.current)
    // The EOB step itself records the decoder's total symbol reads — the
    // replay (which counts digits + values + EOB) must agree exactly.
    const eobStep = timeline.steps[eobIndex]!
    if (eobStep.type !== 'bz:eob') throw new Error('expected eob step')
    expect(state.symbolReads).toBe(eobStep.symbolReads)
    // The group index must fit the selector list.
    const group = Math.floor(state.symbolReads / 50)
    expect(group).toBeLessThan(block.selectors.length)
    expect(state.tableIndex).toBe(block.selectors[Math.min(group, block.selectors.length - 1)])
  })
})

describe('BzBlockDetail', () => {
  it('renders the symbol map, selector strip and huffman tables', () => {
    const { fileStore } = setup()
    const model = fileStore.model
    if (model?.kind !== 'bzip2') throw new Error('expected bzip2')
    const wrapper = mount(BzBlockDetail, { props: { block: model.blocks[0]! } })
    expect(wrapper.find('[data-testid="bz-block-detail"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid="bz-symbol-map"] > div').length).toBe(256)
    const strip = wrapper.findAll('[data-testid="bz-selector-strip"] > div')
    expect(strip.length).toBe(model.blocks[0]!.selectors.length)
    // One table section per Huffman table.
    for (let t = 0; t < model.blocks[0]!.tables.length; t++) {
      expect(wrapper.find(`[data-testid="bz-table-${t}"]`).exists()).toBe(true)
    }
  })

  it('reveals code lengths progressively as the timeline advances', async () => {
    const { fileStore, timeline } = setup()
    const model = fileStore.model
    if (model?.kind !== 'bzip2') throw new Error('expected bzip2')
    const block = model.blocks[0]!
    const wrapper = mount(BzBlockDetail, { props: { block } })

    // Before any code-length step: nothing revealed (dashed cells).
    const hiddenCount = () =>
      wrapper
        .findAll(`[data-testid="bz-table-0"] > div:last-child > div`)
        .filter((c) => c.classes().some((c) => c.includes('border-dashed'))).length
    const total = block.tables[0]!.lengths.length
    expect(hiddenCount()).toBe(total)

    // Jump to the table step (after all its code lengths) → all revealed.
    goToType(timeline, 'bz:table', 0)
    await nextTick()
    expect(hiddenCount()).toBe(0)
  })
})

describe('BwtPanel', () => {
  it('shows the matrix, F/L strips and the walk for a small block', async () => {
    const { pinia, fileStore, timeline } = setup()
    const model = fileStore.model
    if (model?.kind !== 'bzip2') throw new Error('expected bzip2')
    const wrapper = mount(BwtPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="bwt-panel"]').exists()).toBe(true)
    // The text sample's block is small: matrix + strips render.
    expect(wrapper.find('[data-testid="bwt-matrix"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="bwt-fl-strips"]').exists()).toBe(true)

    // Before the walk: no readout.
    expect(wrapper.find('[data-testid="bwt-walk-readout"]').exists()).toBe(false)

    // Jump to a bwt-row step: the walk readout appears and the
    // recovered preview grows with the cursor.
    goToType(timeline, 'bz:bwt-row', 10)
    await nextTick()
    expect(wrapper.find('[data-testid="bwt-walk-readout"]').exists()).toBe(true)
    const previewAt = wrapper.get('[data-testid="bwt-recovered"]').text().length
    goToType(timeline, 'bz:bwt-row', 40)
    await nextTick()
    expect(wrapper.get('[data-testid="bwt-recovered"]').text().length).toBeGreaterThan(
      previewAt,
    )
  })

  it('skips the matrix but keeps the strips for large blocks', () => {
    const { pinia, fileStore } = setup('bzip2-multiblock')
    const model = fileStore.model
    if (model?.kind !== 'bzip2') throw new Error('expected bzip2')
    const wrapper = mount(BwtPanel, { global: { plugins: [pinia] } })
    // The multiblock sample's blocks exceed the 2048-byte matrix cap.
    expect(wrapper.find('[data-testid="bwt-matrix"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="bwt-fl-strips"]').exists()).toBe(true)
  })
})

describe('BwtPanel paint performance (op-count regression)', () => {
  /**
   * The matrix heat map used to repaint per cell on EVERY timeline tick
   * (586² ≈ 343k fillRects for the text sample — the UI froze while
   * scrubbing). The layered architecture must build the heat map once
   * per block (one putImageData into an offscreen canvas) and keep every
   * later paint at one drawImage blit + a few overlay strokes. This test
   * fails if anyone reintroduces per-cell painting.
   */
  it('a timeline tick does not repaint the heat map', async () => {
    // Mock 2D context (jsdom has none) that counts the expensive ops.
    const calls = { fillRect: 0, drawImage: 0, putImageData: 0 }
    const mockCtx = {
      setTransform: () => {},
      clearRect: () => {},
      drawImage: () => {
        calls.drawImage++
      },
      putImageData: () => {
        calls.putImageData++
      },
      fillRect: () => {
        calls.fillRect++
      },
      strokeRect: () => {},
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      imageSmoothingEnabled: true,
    }
    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = (() =>
      mockCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext

    // Deterministic rAF: collect callbacks, flush manually.
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = window.requestAnimationFrame.bind(window)
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof window.requestAnimationFrame
    const flushFrames = () => {
      const queue = [...rafQueue]
      rafQueue.length = 0
      for (const cb of queue) cb(performance.now())
    }

    try {
      const { pinia, timeline } = setup()
      const wrapper = mount(BwtPanel, { global: { plugins: [pinia] } })
      flushFrames() // initial paint: heat map built + blitted

      const afterFirst = { ...calls }
      expect(afterFirst.putImageData).toBe(1) // the heat map, once
      expect(afterFirst.drawImage).toBe(1) // the blit
      expect(afterFirst.fillRect).toBeLessThanOrEqual(3) // bg + L marker (old code: ~343,000)

      // Scrub deep into the walk — same block, so no rebuild.
      goToType(timeline, 'bz:bwt-row', 100)
      await nextTick()
      flushFrames()
      expect(calls.putImageData).toBe(1) // NOT rebuilt
      expect(calls.drawImage).toBe(2) // one more blit
      expect(calls.fillRect).toBeLessThanOrEqual(6)
      void wrapper
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
      window.requestAnimationFrame = origRaf
    }
  })
})

describe('MtfPanel', () => {  it('renders the list, run readout and the position plot', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(MtfPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="mtf-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mtf-plot"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid="mtf-list"] > span').length).toBeGreaterThan(5)

    // At an mtf step: the readout names the position and byte.
    goToType(timeline, 'bz:mtf', 5)
    await nextTick()
    expect(wrapper.find('[data-testid="mtf-readout"]').exists()).toBe(true)
    const readout = wrapper.get('[data-testid="mtf-readout"]').text()
    expect(readout).toMatch(/position \d+ → byte 0x[0-9a-f]{2}/)

    // The front cell is highlighted (amber border).
    const front = wrapper.get('[data-testid="mtf-list"] > span')
    expect(front.classes()).toContain('border-amber-600')
  })

  it('shows the run math at a run step', async () => {
    const { pinia, timeline } = setup('bzip2-runs')
    const wrapper = mount(MtfPanel, { global: { plugins: [pinia] } })
    goToType(timeline, 'bz:run', 0)
    await nextTick()
    expect(wrapper.find('[data-testid="mtf-run-readout"]').exists()).toBe(true)
    const text = wrapper.get('[data-testid="mtf-run-readout"]').text()
    expect(text).toMatch(/RUNA|RUNB/)
    expect(text).toMatch(/the front byte/)
  })
})
