/**
 * viewStore: which tab is open, which block is selected, output navigation.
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
  /** null = auto-follow the block containing the current step. */
  const selectedBlockKey = ref<string | null>(null)

  const autoBlock = computed<BlockModel | null>(() => {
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

  const selectedBlock = computed<BlockModel | null>(() => {
    if (!selectedBlockKey.value) return autoBlock.value
    const [memberIndex, blockIndex] = selectedBlockKey.value.split(':').map(Number)
    return (
      fileStore.model?.members[memberIndex!]?.blocks.find((b) => b.index === blockIndex) ?? null
    )
  })

  function setTab(tab: WorkbenchTab): void {
    activeTab.value = tab
  }

  function selectBlock(memberIndex: number, blockIndex: number): void {
    selectedBlockKey.value = `${memberIndex}:${blockIndex}`
  }

  function followTimeline(): void {
    selectedBlockKey.value = null
  }

  function reset(): void {
    activeTab.value = 'overview'
    selectedBlockKey.value = null
  }

  return {
    activeTab,
    selectedBlockKey,
    autoBlock,
    selectedBlock,
    setTab,
    selectBlock,
    followTimeline,
    reset,
  }
})
