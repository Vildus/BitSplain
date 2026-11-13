import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

import { makeGz, repetitiveText } from '../helpers/gz'

function setup() {
  setActivePinia(createPinia())
  const fileStore = useFileStore()
  fileStore.loadBytes(makeGz(repetitiveText(3000), { level: 9 }), 't.gz')
  fileStore.setFineSteps(false)
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { fileStore, timeline, view }
}

describe('viewStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('defaults to the overview tab and auto-follow', () => {
    const { view } = setup()
    expect(view.activeTab).toBe('overview')
    expect(view.selectedBlockKey).toBeNull()
  })

  it('auto-selects the block containing the current step', () => {
    const { timeline, view, fileStore } = setup()
    const block = fileStore.model!.members[0]!.blocks[0]!
    const midBlockStep = Math.floor((block.stepStart + block.stepEnd) / 2)
    timeline.goTo(midBlockStep)
    expect(view.selectedBlock).not.toBeNull()
    expect(view.selectedBlock!.index).toBe(block.index)
  })

  it('selecting a block pins it, followTimeline() returns to auto', () => {
    const { view, fileStore } = setup()
    const block = fileStore.model!.members[0]!.blocks[0]!
    view.selectBlock(0, block.index)
    expect(view.selectedBlockKey).toBe(`0:${block.index}`)
    expect(view.selectedBlock!.index).toBe(block.index)
    view.followTimeline()
    expect(view.selectedBlockKey).toBeNull()
  })

  it('setTab switches tabs', () => {
    const { view } = setup()
    view.setTab('lz77')
    expect(view.activeTab).toBe('lz77')
  })
})
