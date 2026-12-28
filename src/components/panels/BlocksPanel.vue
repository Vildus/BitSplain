<script setup lang="ts">
import { computed } from 'vue'

import BlockDetail from '@/components/BlockDetail.vue'
import ZstdBlockDetail from '@/components/ZstdBlockDetail.vue'
import LzmaChunkDetail from '@/components/LzmaChunkDetail.vue'
import FlacFrameDetail from '@/components/FlacFrameDetail.vue'
import BzBlockDetail from '@/components/BzBlockDetail.vue'
import GifFrameDetail from '@/components/GifFrameDetail.vue'
import SevenzFolderDetail from '@/components/SevenzFolderDetail.vue'
import BrBlockDetail from '@/components/BrBlockDetail.vue'
import WebpBlockDetail from '@/components/WebpBlockDetail.vue'
import Mp3FrameDetail from '@/components/Mp3FrameDetail.vue'
import AacFrameDetail from '@/components/AacFrameDetail.vue'
import VorbisPacketDetail from '@/components/VorbisPacketDetail.vue'
import AvcCabacDetail from './AvcCabacDetail.vue'
import AvcCavlcDetail from '@/components/panels/AvcCavlcDetail.vue'
import type { GifFrameModel } from '@/lib/gif/gif-model'
import type { SevenzFolderModel } from '@/lib/7z/7z-model'
import type { BlockModel } from '@/lib/model'
import type { ZstdBlockModel } from '@/lib/zstd/zstd-model'
import type { XzChunkModel } from '@/lib/xz/xz-model'
import type { FlacFrameModel } from '@/lib/flac/decode-segment'
import type { BzBlockModel } from '@/lib/bzip2/bzip2-model'
import type { BrMetablockModel } from '@/lib/brotli/brotli-model'
import type { WebpGroupModel } from '@/lib/webp/webp-model'
import { useViewStore } from '@/stores/view-store'
import { useFileStore } from '@/stores/file-store'

const viewStore = useViewStore()
const fileStore = useFileStore()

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

const bzBlock = computed<BzBlockModel | null>(() => {
  const block = viewStore.selectedBlock as unknown as BzBlockModel | null
  return block && 'selectors' in block ? block : null
})

const gifFrame = computed<GifFrameModel | null>(() => {
  const block = viewStore.selectedBlock as unknown as GifFrameModel | null
  return block && block.kind === 'gifFrame' ? block : null
})

const sevenzFolder = computed<SevenzFolderModel | null>(() => {
  const block = viewStore.selectedBlock as unknown as SevenzFolderModel | null
  return block && block.kind === '7zFolder' ? block : null
})

const brBlock = computed<BrMetablockModel | null>(() => {
  const block = viewStore.selectedBlock as unknown as BrMetablockModel | null
  return block && block.kind === 'brMetablock' ? block : null
})

const webpGroup = computed<WebpGroupModel | null>(() => {
  const block = viewStore.selectedBlock as unknown as WebpGroupModel | null
  return block && block.kind === 'webpGroup' ? block : null
})

const mp3Frame = computed(() => {
  const block = viewStore.selectedBlock as unknown as import('@/lib/mp3/mp3-model').Mp3FrameModel | null
  return block && block.kind === 'mp3Frame' ? block : null
})

const aacFrame = computed(() => {
  const block = viewStore.selectedBlock as unknown as import('@/lib/aac/aac-model').AacFrameModel | null
  return block && block.kind === 'aacFrame' ? block : null
})

/** True while an AVC sample scope is open (its codes view keys off the
 * current timeline step, not a block model). */
const avcOpen = computed(() => fileStore.avcSampleOk)

const deflateBlock = computed<BlockModel | null>(() => {
  if (zstdBlock.value || xzChunk.value || flacFrame.value || bzBlock.value || gifFrame.value || sevenzFolder.value || brBlock.value || webpGroup.value || mp3Frame.value || aacFrame.value) {
    return null
  }
  return viewStore.selectedBlock as unknown as BlockModel | null
})
</script>

<template>
  <div data-testid="blocks-panel" class="p-4">
    <ZstdBlockDetail v-if="zstdBlock" :block="zstdBlock" />
    <LzmaChunkDetail v-else-if="xzChunk" :chunk="xzChunk" />
    <FlacFrameDetail v-else-if="flacFrame" :frame="flacFrame" />
    <BzBlockDetail v-else-if="bzBlock" :block="bzBlock" />
    <GifFrameDetail v-else-if="gifFrame" :frame="gifFrame" />
    <SevenzFolderDetail v-else-if="sevenzFolder" :folder="sevenzFolder" />
    <BrBlockDetail v-else-if="brBlock" :block="brBlock" />
    <WebpBlockDetail v-else-if="webpGroup" :block="webpGroup" />
    <Mp3FrameDetail v-else-if="mp3Frame" :frame="mp3Frame" />
    <AacFrameDetail v-else-if="aacFrame" :frame="aacFrame" />
    <VorbisPacketDetail v-else-if="fileStore.scopeKind === 'vorbis'" />
    <AvcCabacDetail v-else-if="avcOpen && fileStore.avcSampleCabac" />
    <AvcCavlcDetail v-else-if="avcOpen" />
    <BlockDetail v-else :block="deflateBlock" />
  </div>
</template>
