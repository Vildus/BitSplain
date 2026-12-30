<script setup lang="ts">
/**
 * The EC tab dispatcher: Opus's entropy coder for Opus scopes, the
 * range-coder view for the LZMA family (.lzma / xz / 7z folders), the
 * bool-decoder view for lossy WebP.
 */
import { computed } from 'vue'

import { lazyPanel } from '@/components/async-chunk'
import LzmaEcPanel from '@/components/panels/LzmaEcPanel.vue'
import Vp8EcPanel from '@/components/panels/Vp8EcPanel.vue'
import { useFileStore } from '@/stores/file-store'

// The Opus and VP9 EC views pull their decoders' replay helpers into
// their own chunks; the dispatcher itself stays in the core bundle.
const OpusEcPanel = lazyPanel(() => import('@/components/panels/OpusEcPanel.vue'))
const Vp9EcPanel = lazyPanel(() => import('@/components/panels/Vp9EcPanel.vue'))
const Av1EcPanel = lazyPanel(() => import('@/components/panels/Av1EcPanel.vue'))

const fileStore = useFileStore()

const lzmaFamily = computed(() => {
  const kind = fileStore.scopeKind
  return kind === 'lzma' || kind === 'xz' || kind === '7z'
})

const vp8 = computed(() => fileStore.isLossyWebp || fileStore.vp8SampleOk)
const vp9 = computed(() => fileStore.vp9SampleOk)
const av1 = computed(() => fileStore.av1SampleOk || fileStore.avifItemOk)
</script>

<template>
  <LzmaEcPanel v-if="lzmaFamily" />
  <Vp9EcPanel v-else-if="vp9" />
  <Av1EcPanel v-else-if="av1" />
  <Vp8EcPanel v-else-if="vp8" />
  <OpusEcPanel v-else />
</template>
