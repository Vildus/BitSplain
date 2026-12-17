<script setup lang="ts">
/**
 * The EC tab dispatcher: Opus's entropy coder for Opus scopes, the
 * range-coder view for the LZMA family (.lzma / xz / 7z folders).
 */
import { computed } from 'vue'

import LzmaEcPanel from '@/components/panels/LzmaEcPanel.vue'
import OpusEcPanel from '@/components/panels/OpusEcPanel.vue'
import { useFileStore } from '@/stores/file-store'

const fileStore = useFileStore()

const lzmaFamily = computed(() => {
  const kind = fileStore.scopeKind
  return kind === 'lzma' || kind === 'xz' || kind === '7z'
})
</script>

<template>
  <LzmaEcPanel v-if="lzmaFamily" />
  <OpusEcPanel v-else />
</template>
