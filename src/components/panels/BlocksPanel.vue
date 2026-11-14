<script setup lang="ts">
import { computed } from 'vue'

import BlockDetail from '@/components/BlockDetail.vue'
import ZstdBlockDetail from '@/components/ZstdBlockDetail.vue'
import type { BlockModel } from '@/lib/model'
import type { ZstdBlockModel } from '@/lib/zstd/zstd-model'
import { useViewStore } from '@/stores/view-store'

const viewStore = useViewStore()

/** Zstd blocks carry a frameIndex + literals metadata in their tables. */
const isZstdBlock = computed(() => {
  const block = viewStore.selectedBlock
  return !!block && 'frameIndex' in block && 'literalsType' in block.tables
})

const zstdBlock = computed<ZstdBlockModel | null>(() =>
  isZstdBlock.value ? (viewStore.selectedBlock as ZstdBlockModel) : null,
)

const deflateBlock = computed<BlockModel | null>(() =>
  isZstdBlock.value ? null : (viewStore.selectedBlock as BlockModel | null),
)
</script>

<template>
  <div data-testid="blocks-panel" class="p-4">
    <ZstdBlockDetail v-if="zstdBlock" :block="zstdBlock" />
    <BlockDetail v-else :block="deflateBlock" />
  </div>
</template>
