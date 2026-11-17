<script setup lang="ts">
import { computed } from 'vue'

import BlockDetail from '@/components/BlockDetail.vue'
import ZstdBlockDetail from '@/components/ZstdBlockDetail.vue'
import LzmaChunkDetail from '@/components/LzmaChunkDetail.vue'
import FlacFrameDetail from '@/components/FlacFrameDetail.vue'
import type { BlockModel } from '@/lib/model'
import type { ZstdBlockModel } from '@/lib/zstd/zstd-model'
import type { XzChunkModel } from '@/lib/xz/xz-model'
import type { FlacFrameModel } from '@/lib/flac/decode-segment'
import { useViewStore } from '@/stores/view-store'

const viewStore = useViewStore()

const zstdBlock = computed<ZstdBlockModel | null>(() => {
  const block = viewStore.selectedBlock as unknown as ZstdBlockModel | null
  return block && block.tables && 'literalsType' in block.tables ? block : null
})

const xzChunk = computed<XzChunkModel | null>(() => {
  const block = viewStore.selectedBlock as unknown as XzChunkModel | null
  return block && 'control' in block ? block : null
})

const flacFrame = computed<FlacFrameModel | null>(() => {
  const block = viewStore.selectedBlock as unknown as FlacFrameModel | null
  return block && 'subframes' in block ? block : null
})

const deflateBlock = computed<BlockModel | null>(() => {
  if (zstdBlock.value || xzChunk.value || flacFrame.value) return null
  return viewStore.selectedBlock as unknown as BlockModel | null
})
</script>

<template>
  <div data-testid="blocks-panel" class="p-4">
    <ZstdBlockDetail v-if="zstdBlock" :block="zstdBlock" />
    <LzmaChunkDetail v-else-if="xzChunk" :chunk="xzChunk" />
    <FlacFrameDetail v-else-if="flacFrame" :frame="flacFrame" />
    <BlockDetail v-else :block="deflateBlock" />
  </div>
</template>
