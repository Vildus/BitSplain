/**
 * viewStore: which tab is open and which block is focused.
 *
 * The block selection is always in sync with the timeline: the focused block
 * is the one containing the current step, and manually selecting a block
 * jumps the timeline to that block's first step (so the two can never
 * disagree).
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import type { BlockModel } from '@/lib/model'
import { useFileStore } from './file-store'
import { useTimelineStore } from './timeline-store'

export type WorkbenchTab = 'overview' | 'bitstream' | 'blocks' | 'lz77' | 'output'

export const TABS: { id: WorkbenchTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'bitstream', label: 'Bit stream' },
  { id: 'blocks', label: 'Blocks & Huffman' },
  { id: 'lz77', label: 'LZ77 window' },
  { id: 'output', label: 'Output' },
]

export const useViewStore = defineStore('view', () => {
  const fileStore = useFileStore()
  const timeline = useTimelineStore()

  const activeTab = ref<WorkbenchTab>('overview')

  /** The block containing the current timeline step (null before the first block). */
  const selectedBlock = computed<BlockModel | null>(() => {
    const model = fileStore.model
    if (!model) return null
    const index = timeline.current
    for (const member of model.members) {
      if (index >= member.stepEnd) continue
      for (const block of member.blocks) {
        if (index < block.stepEnd) return block
      }
    }
    return null
  })

  /** Stable key of the focused block, e.g. "0:2" (member 0, block 2). */
  const selectedBlockKey = computed<string | null>(() => {
    const block = selectedBlock.value
    return block ? `${block.memberIndex}:${block.index}` : null
  })

  function setTab(tab: WorkbenchTab): void {
    activeTab.value = tab
  }

  /** Selecting a block jumps the timeline to its first step — selection
   *  and timeline position can never disagree. Playback stops so the
   *  block doesn't immediately scroll away again. */
  function selectBlock(memberIndex: number, blockIndex: number): void {
    const member = fileStore.model?.members[memberIndex]
    const block = member?.blocks.find((b) => b.index === blockIndex)
    if (!block) return
    timeline.pause()
    timeline.goTo(block.stepStart)
  }

  function reset(): void {
    activeTab.value = 'overview'
  }

  return {
    activeTab,
    selectedBlock,
    selectedBlockKey,
    setTab,
    selectBlock,
    reset,
  }
})
