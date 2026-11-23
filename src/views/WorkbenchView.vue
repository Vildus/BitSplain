<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useRouter } from 'vue-router'

import FileBar from '@/components/FileBar.vue'
import MemberTree from '@/components/MemberTree.vue'
import ScopeBreadcrumb from '@/components/ScopeBreadcrumb.vue'
import StepInspector from '@/components/StepInspector.vue'
import TimelineBar from '@/components/TimelineBar.vue'
import WarningBanner from '@/components/WarningBanner.vue'
import PngSidebar from '@/components/PngSidebar.vue'
import ZstdSidebar from '@/components/ZstdSidebar.vue'
import ZipSidebar from '@/components/ZipSidebar.vue'
import XzSidebar from '@/components/XzSidebar.vue'
import FlacSidebar from '@/components/FlacSidebar.vue'
import BzSidebar from '@/components/BzSidebar.vue'
import GifSidebar from '@/components/GifSidebar.vue'
import SevenzSidebar from '@/components/SevenzSidebar.vue'
import JpegSidebar from '@/components/JpegSidebar.vue'
import BrSidebar from '@/components/BrSidebar.vue'
import Lz4Sidebar from '@/components/Lz4Sidebar.vue'
import BitStreamPanel from '@/components/panels/BitStreamPanel.vue'
import ImagePanel from '@/components/panels/ImagePanel.vue'
import LiteralsPanel from '@/components/panels/LiteralsPanel.vue'
import LzmaModelPanel from '@/components/panels/LzmaModelPanel.vue'
import AudioPanel from '@/components/panels/AudioPanel.vue'
import BlocksPanel from '@/components/panels/BlocksPanel.vue'
import Lz77Panel from '@/components/panels/Lz77Panel.vue'
import BwtPanel from '@/components/panels/BwtPanel.vue'
import MtfPanel from '@/components/panels/MtfPanel.vue'
import LzwPanel from '@/components/panels/LzwPanel.vue'
import DctPanel from '@/components/panels/DctPanel.vue'
import BrotliPanel from '@/components/panels/BrotliPanel.vue'
import OutputPanel from '@/components/panels/OutputPanel.vue'
import OverviewPanel from '@/components/panels/OverviewPanel.vue'
import FilesPanel from '@/components/panels/FilesPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { TABS, useViewStore } from '@/stores/view-store'

const router = useRouter()
const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const panels = {
  overview: OverviewPanel,
  files: FilesPanel,
  bitstream: BitStreamPanel,
  literals: LiteralsPanel,
  model: LzmaModelPanel,
  image: ImagePanel,
  audio: AudioPanel,
  blocks: BlocksPanel,
  lz77: Lz77Panel,
  bwt: BwtPanel,
  mtf: MtfPanel,
  lzw: LzwPanel,
  dct: DctPanel,
  contexts: BrotliPanel,
  output: OutputPanel,
} as const

const activePanel = computed(() => panels[viewStore.activeTab])

/** Some tabs exist only for certain formats. */
const visibleTabs = computed(() =>
  TABS.filter(
    (tab) =>
      (tab.id !== 'files' || fileStore.isZip || fileStore.is7z) &&
      (tab.id !== 'literals' || fileStore.isZstd) &&
      (tab.id !== 'image' || fileStore.isPng || fileStore.isGif || fileStore.isJpeg) &&
      (tab.id !== 'model' || fileStore.isLzma || fileStore.isXz || fileStore.is7z) &&
      (tab.id !== 'blocks' || (!fileStore.isLzma && !fileStore.isJpeg && !fileStore.isLz4)) &&
      (tab.id !== 'audio' || fileStore.isFlac) &&
      (tab.id !== 'lz77' || (!fileStore.isFlac && !fileStore.isBzip2 && !fileStore.isGif && !fileStore.isJpeg)) &&
      (tab.id !== 'bwt' || fileStore.isBzip2) &&
      (tab.id !== 'mtf' || fileStore.isBzip2) &&
      (tab.id !== 'lzw' || fileStore.isGif) &&
      (tab.id !== 'dct' || fileStore.isJpeg) &&
      (tab.id !== 'contexts' || fileStore.isBrotli),
  ),
)

const gzipMembers = computed(() => {
  const model = fileStore.model
  return model?.kind === 'gzip' ? model.members : []
})

// Guard: without a decoded file there is nothing to show.
watch(
  () => fileStore.status,
  (status) => {
    if (status !== 'ready') router.replace('/')
  },
  { immediate: true },
)

function onSelectBlock(memberIndex: number, blockIndex: number): void {
  viewStore.selectBlock(memberIndex, blockIndex)
  viewStore.setTab('blocks')
}

// Keyboard navigation: ← → step, space toggles playback.
function onKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  ) {
    return
  }
  switch (event.key) {
    case 'ArrowRight':
      event.preventDefault()
      timeline.next()
      break
    case 'ArrowLeft':
      event.preventDefault()
      timeline.prev()
      break
    case ' ':
      event.preventDefault()
      if (timeline.playing) timeline.pause()
      else timeline.play()
      break
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div v-if="fileStore.model" class="flex h-screen flex-col" data-testid="workbench">
    <FileBar />
    <WarningBanner
      v-if="fileStore.warning"
      :warning="fileStore.warning"
      @dismiss="fileStore.clearWarning()"
    />

    <!-- Timeline scope (zip: container vs. entry) — shown above the controls. -->
    <ScopeBreadcrumb />

    <!-- Timeline controls live between the title bar and the main view so the
         layout below them never shifts height as steps change. -->
    <TimelineBar />

    <div class="flex min-h-0 flex-1">
      <aside class="w-72 shrink-0 overflow-y-auto border-r border-slate-800 bg-slate-950/60">
        <ZipSidebar v-if="fileStore.isZip" />
        <ZstdSidebar v-else-if="fileStore.isZstd" />
        <PngSidebar v-else-if="fileStore.isPng" />
        <XzSidebar v-else-if="fileStore.isXz || fileStore.isLzma" />
        <FlacSidebar v-else-if="fileStore.isFlac" />
        <BzSidebar v-else-if="fileStore.isBzip2" />
        <GifSidebar v-else-if="fileStore.isGif" />
        <SevenzSidebar v-else-if="fileStore.is7z" />
        <JpegSidebar v-else-if="fileStore.isJpeg" />
        <BrSidebar v-else-if="fileStore.isBrotli" />
        <Lz4Sidebar v-else-if="fileStore.isLz4" />
        <MemberTree
          v-else
          :members="gzipMembers"
          :selected-block-key="viewStore.selectedBlockKey"
          @select="onSelectBlock"
        />
      </aside>

      <main class="flex min-w-0 flex-1 flex-col overflow-hidden">
        <nav
          class="flex shrink-0 gap-1 border-b border-slate-800 bg-slate-950/90 px-4 py-2 backdrop-blur"
          data-testid="tab-bar"
        >
          <button
            v-for="tab in visibleTabs"
            :key="tab.id"
            type="button"
            :data-testid="`tab-${tab.id}`"
            class="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
            :class="
              viewStore.activeTab === tab.id
                ? 'bg-sky-600 text-white'
                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            "
            @click="viewStore.setTab(tab.id)"
          >
            {{ tab.label }}
          </button>
        </nav>
        <!-- Panels that want to fill the height (Output) size themselves
             against this box, which excludes the tab bar — so no overflow. -->
        <div class="min-h-0 flex-1 overflow-y-auto">
          <component :is="activePanel" />
        </div>
      </main>

      <!-- Current step inspector: docked right, mirroring the block tree on
           the left. Fixed column height — only its inner fields scroll. -->
      <aside class="w-80 shrink-0 overflow-hidden border-l border-slate-800 bg-slate-950/60">
        <StepInspector />
      </aside>
    </div>
  </div>
</template>
