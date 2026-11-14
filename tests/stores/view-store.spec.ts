import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

import { makeGz, repetitiveText } from '../helpers/gz'
import { gzipModel } from '../helpers/store-helpers'

function setup() {
  setActivePinia(createPinia())
  const fileStore = useFileStore()
  fileStore.loadBytes(makeGz(repetitiveText(3000), { level: 9 }), 't.gz')
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { fileStore, timeline, view }
}

describe('viewStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('defaults to the overview tab', () => {
    const { view } = setup()
    expect(view.activeTab).toBe('overview')
  })

  it('the focused block always follows the timeline', () => {
    const { timeline, view, fileStore } = setup()
    const block = (fileStore.model?.kind === 'gzip' ? fileStore.model : gzipModel(fileStore)).members[0]!.blocks[0]!
    const midBlockStep = Math.floor((block.stepStart + block.stepEnd) / 2)
    timeline.goTo(midBlockStep)
    expect(view.selectedBlock).not.toBeNull()
    expect(view.selectedBlock!.index).toBe(block.index)
    expect(view.selectedBlockKey).toBe(`0:${block.index}`)
  })

  it('focuses the first block while the timeline is still in the header', () => {
    const { timeline, view } = setup()
    timeline.goTo(0) // gzip member-start / header-field steps
    expect(view.selectedBlock!.index).toBe(0)
    expect(view.selectedBlockKey).toBe('0:0')
  })

  it('selecting a block jumps the timeline to its first step and pauses', () => {
    const { timeline, view, fileStore } = setup()
    const block = (fileStore.model?.kind === 'gzip' ? fileStore.model : gzipModel(fileStore)).members[0]!.blocks[0]!
    // Move somewhere else first.
    timeline.goTo(block.stepEnd - 1)
    timeline.play()
    expect(timeline.playing).toBe(true)

    view.selectBlock(0, block.index)
    expect(timeline.current).toBe(block.stepStart)
    expect(timeline.playing).toBe(false)
    // And the focused block is the selected one (in sync).
    expect(view.selectedBlock!.index).toBe(block.index)
  })

  it('selecting an unknown block is a no-op', () => {
    const { timeline, view } = setup()
    timeline.goTo(20)
    view.selectBlock(0, 99)
    expect(timeline.current).toBe(20)
  })

  it('setTab switches tabs', () => {
    const { view } = setup()
    view.setTab('lz77')
    expect(view.activeTab).toBe('lz77')
  })
})
