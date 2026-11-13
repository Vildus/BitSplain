<script setup lang="ts">
import BlockDetail from '@/components/BlockDetail.vue'
import { useViewStore } from '@/stores/view-store'

const viewStore = useViewStore()
</script>

<template>
  <div data-testid="blocks-panel" class="p-4">
    <BlockDetail :block="viewStore.selectedBlock" />
  </div>
</template>
