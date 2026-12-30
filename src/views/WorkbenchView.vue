<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useRouter } from 'vue-router'

import { lazyPanel } from '@/components/async-chunk'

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
import Mp4Sidebar from '@/components/Mp4Sidebar.vue'
import AvifSidebar from '@/components/AvifSidebar.vue'
import MkvSidebar from '@/components/MkvSidebar.vue'
import WebpSidebar from '@/components/WebpSidebar.vue'
import Mp3Sidebar from '@/components/Mp3Sidebar.vue'
import AacSidebar from '@/components/AacSidebar.vue'
import VorbisSidebar from '@/components/VorbisSidebar.vue'
import BitStreamPanel from '@/components/panels/BitStreamPanel.vue'
import ImagePanel from '@/components/panels/ImagePanel.vue'
import LiteralsPanel from '@/components/panels/LiteralsPanel.vue'
import LzmaModelPanel from '@/components/panels/LzmaModelPanel.vue'
import AudioPanel from '@/components/panels/AudioPanel.vue'
import Mp3AudioPanel from '@/components/panels/Mp3AudioPanel.vue'
import AacAudioPanel from '@/components/panels/AacAudioPanel.vue'
import VorbisAudioPanel from '@/components/panels/VorbisAudioPanel.vue'
import VorbisSpectrumPanel from '@/components/panels/VorbisSpectrumPanel.vue'
import AacSpectrumPanel from '@/components/panels/AacSpectrumPanel.vue'
import Mp3SpectrumPanel from '@/components/panels/Mp3SpectrumPanel.vue'
import Mp3ReservoirPanel from '@/components/panels/Mp3ReservoirPanel.vue'
import EcPanel from '@/components/panels/EcPanel.vue'
import BlocksPanel from '@/components/panels/BlocksPanel.vue'
import Lz77Panel from '@/components/panels/Lz77Panel.vue'
import BwtPanel from '@/components/panels/BwtPanel.vue'
import MtfPanel from '@/components/panels/MtfPanel.vue'
import LzwPanel from '@/components/panels/LzwPanel.vue'
import DctPanel from '@/components/panels/DctPanel.vue'
import Vp8ModesPanel from '@/components/panels/Vp8ModesPanel.vue'
import Vp8DctPanel from '@/components/panels/Vp8DctPanel.vue'
import Vp8MotionPanel from '@/components/panels/Vp8MotionPanel.vue'
import Vp8PlaybackPanel from '@/components/panels/Vp8PlaybackPanel.vue'
import AvcModesPanel from '@/components/panels/AvcModesPanel.vue'
import AvcMotionPanel from '@/components/panels/AvcMotionPanel.vue'
import AvcPlaybackPanel from '@/components/panels/AvcPlaybackPanel.vue'
import ScopeTrail from '@/components/ScopeTrail.vue'
import AvcContextsPanel from '@/components/panels/AvcContextsPanel.vue'
import AvcDctPanel from '@/components/panels/AvcDctPanel.vue'
import BrotliPanel from '@/components/panels/BrotliPanel.vue'
import OutputPanel from '@/components/panels/OutputPanel.vue'
import OverviewPanel from '@/components/panels/OverviewPanel.vue'
import FilesPanel from '@/components/panels/FilesPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { TABS, useViewStore, type WorkbenchTab } from '@/stores/view-store'

// Format chunks: these components pull their codec's decoder modules
// into their own async chunks. They are fetched only when the matching
// sidebar/tab is actually rendered (the Opus pilot of the lazy-codec
// pattern; VP9 follows the same shape below).
const OpusSidebar = lazyPanel(() => import('@/components/OpusSidebar.vue'))
const OpusAudioPanel = lazyPanel(() => import('@/components/panels/OpusAudioPanel.vue'))
const CeltPanel = lazyPanel(() => import('@/components/panels/CeltPanel.vue'))
const SilkPanel = lazyPanel(() => import('@/components/panels/SilkPanel.vue'))
const Vp9ModesPanel = lazyPanel(() => import('@/components/panels/Vp9ModesPanel.vue'))
const Vp9DctPanel = lazyPanel(() => import('@/components/panels/Vp9DctPanel.vue'))
const Vp9MotionPanel = lazyPanel(() => import('@/components/panels/Vp9MotionPanel.vue'))
const Vp9PlaybackPanel = lazyPanel(() => import('@/components/panels/Vp9PlaybackPanel.vue'))
const Av1ModesPanel = lazyPanel(() => import('@/components/panels/Av1ModesPanel.vue'))
const Av1DctPanel = lazyPanel(() => import('@/components/panels/Av1DctPanel.vue'))
const Av1MotionPanel = lazyPanel(() => import('@/components/panels/Av1MotionPanel.vue'))
const Av1PlaybackPanel = lazyPanel(() => import('@/components/panels/Av1PlaybackPanel.vue'))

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
  celt: CeltPanel,
  silk: SilkPanel,
  ec: EcPanel,
  blocks: BlocksPanel,
  lz77: Lz77Panel,
  bwt: BwtPanel,
  mtf: MtfPanel,
  lzw: LzwPanel,
  dct: DctPanel,
  modes: Vp8ModesPanel,
  vp8dct: Vp8DctPanel,
  vp9dct: Vp9DctPanel,
  av1dct: Av1DctPanel,
  avcdct: AvcDctPanel,
  contexts: BrotliPanel,  spectrum: Mp3SpectrumPanel,
  reservoir: Mp3ReservoirPanel,
  output: OutputPanel,
} as const

const activePanel = computed(() => {
  if (effectiveTab.value === 'audio' && fileStore.isOpus) return OpusAudioPanel
  if (effectiveTab.value === 'audio' && fileStore.isMp3) return Mp3AudioPanel
  if (effectiveTab.value === 'audio' && fileStore.isAac) return AacAudioPanel
  if (effectiveTab.value === 'audio' && fileStore.isVorbis) return VorbisAudioPanel
  if (effectiveTab.value === 'spectrum' && fileStore.isVorbis) return VorbisSpectrumPanel
  if (effectiveTab.value === 'spectrum' && fileStore.isAac) return AacSpectrumPanel
  if (
    effectiveTab.value === 'playback' &&
    fileStore.vp9TrackPresent &&
    (fileStore.activeVideoKind === 'vp9' ||
      (!fileStore.avcTrackPresent && !fileStore.vp8TrackPresent))
  )
    return Vp9PlaybackPanel
  if (
    effectiveTab.value === 'playback' &&
    fileStore.vp8TrackPresent &&
    (fileStore.activeVideoKind === 'vp8' || !fileStore.avcTrackPresent)
  )
    return Vp8PlaybackPanel
  if (
    effectiveTab.value === 'playback' &&
    fileStore.av1TrackPresent &&
    (fileStore.activeVideoKind === 'av1' ||
      (!fileStore.avcTrackPresent && !fileStore.vp8TrackPresent && !fileStore.vp9TrackPresent))
  )
    return Av1PlaybackPanel
  if (effectiveTab.value === 'playback') return AvcPlaybackPanel
  if (effectiveTab.value === 'modes' && (fileStore.av1SampleOk || fileStore.avifItemOk)) return Av1ModesPanel
  if (effectiveTab.value === 'modes' && fileStore.vp9SampleOk) return Vp9ModesPanel
  if (effectiveTab.value === 'modes' && fileStore.avcSampleOk) return AvcModesPanel
  if (effectiveTab.value === 'motion' && fileStore.av1SampleInter) return Av1MotionPanel
  if (effectiveTab.value === 'motion' && fileStore.vp9SampleOk) return Vp9MotionPanel
  if (effectiveTab.value === 'motion' && fileStore.vp8SampleOk) return Vp8MotionPanel
  if (effectiveTab.value === 'motion') return AvcMotionPanel
  if (effectiveTab.value === 'contexts' && fileStore.avcSampleCabac) return AvcContextsPanel
  return panels[effectiveTab.value]
})

/** The tab that actually renders: the active one, or overview when the
 *  active tab is not visible in this scope (opening a zip entry can make
 *  e.g. the BWT tab appear or disappear — the panel must follow). */
const effectiveTab = computed<WorkbenchTab>(() =>
  visibleTabs.value.some((tab) => tab.id === viewStore.activeTab)
    ? viewStore.activeTab
    : 'overview',
)

/** The format of the current scope — a zip entry compressed with an inner
 *  codec (bzip2/zstd/LZMA/xz) presents as that format. */
const scopeKind = computed(() => fileStore.scopeKind)

/** Some tabs exist only for certain formats (of the current scope). */
const visibleTabs = computed(() =>
  TABS.filter(
    (tab) =>
      (tab.id !== 'files' || fileStore.isZip || fileStore.is7z) &&
      (tab.id !== 'literals' || scopeKind.value === 'zstd') &&
      (tab.id !== 'image' || fileStore.isPng || fileStore.isGif || fileStore.isJpeg || fileStore.isWebp || fileStore.avcSampleOk || fileStore.vp8SampleOk || fileStore.vp9SampleOk || fileStore.av1SampleOk || fileStore.avifItemOk) &&
      (tab.id !== 'playback' || fileStore.avcTrackPresent || fileStore.vp8TrackPresent || fileStore.vp9TrackPresent || fileStore.av1TrackPresent) &&
      (tab.id !== 'model' || scopeKind.value === 'lzma' || scopeKind.value === 'xz' || fileStore.is7z) &&
      (tab.id !== 'blocks' ||
        (!fileStore.av1SampleOk &&
          !fileStore.avifItemOk &&
          scopeKind.value !== 'lzma' &&
          scopeKind.value !== 'avif' &&
          // An mkv scope hides the generic blocks view — EXCEPT while
          // an AVC sample is open: the AVC codes tab (the CAVLC/CABAC
          // detail with the inline EC view) lives there.
          !(scopeKind.value === 'mkv' && !fileStore.avcSampleOk) &&
          !fileStore.isJpeg &&
          !fileStore.isLz4 &&
          !(fileStore.isLossyWebp && !fileStore.isLossyWebpWithAlpha))) &&
      (tab.id !== 'audio' || fileStore.isFlac || fileStore.isOpus || fileStore.isMp3 || fileStore.isAac || fileStore.isVorbis) &&
      (tab.id !== 'celt' || scopeKind.value === 'opus') &&
      (tab.id !== 'silk' || scopeKind.value === 'opus') &&
      (tab.id !== 'ec' ||
        scopeKind.value === 'opus' ||
        scopeKind.value === 'lzma' ||
        scopeKind.value === 'xz' ||
        scopeKind.value === '7z' ||
        fileStore.isLossyWebp ||
        fileStore.vp8SampleOk ||
        fileStore.vp9SampleOk ||
        fileStore.av1SampleOk ||
        fileStore.avifItemOk) &&
      (tab.id !== 'spectrum' || scopeKind.value === 'mp3' || scopeKind.value === 'aac' || scopeKind.value === 'vorbis') &&
      (tab.id !== 'reservoir' || scopeKind.value === 'mp3') &&
      (tab.id !== 'blocks' || scopeKind.value !== 'opus') &&
      (tab.id !== 'lz77' || scopeKind.value !== 'opus') &&
      (tab.id !== 'lz77' ||
        (scopeKind.value !== 'flac' &&
          scopeKind.value !== 'bzip2' &&
          scopeKind.value !== 'gif' &&
          scopeKind.value !== 'jpeg' &&
          scopeKind.value !== 'mp3' &&
          scopeKind.value !== 'aac' &&
          scopeKind.value !== 'vorbis' &&
          scopeKind.value !== 'webp' &&
          scopeKind.value !== 'mp4' &&
          scopeKind.value !== 'mkv' &&
          scopeKind.value !== 'avif')) &&
      (tab.id !== 'bwt' || scopeKind.value === 'bzip2') &&
      (tab.id !== 'mtf' || scopeKind.value === 'bzip2') &&
      (tab.id !== 'lzw' || fileStore.isGif) &&
      (tab.id !== 'dct' || fileStore.isJpeg) &&
      (tab.id !== 'modes' || fileStore.isLossyWebp || fileStore.avcSampleOk || fileStore.vp8SampleOk || fileStore.vp9SampleOk || fileStore.av1SampleOk || fileStore.avifItemOk) &&
      (tab.id !== 'vp8dct' || fileStore.isLossyWebp || fileStore.vp8SampleOk) &&
      (tab.id !== 'vp9dct' || fileStore.vp9SampleOk) &&
      (tab.id !== 'av1dct' || fileStore.av1SampleOk || fileStore.avifItemOk) &&
      (tab.id !== 'avcdct' || fileStore.avcSampleOk) &&
      (tab.id !== 'motion' || fileStore.avcSampleInter || fileStore.vp8SampleInter || fileStore.vp9SampleInter || fileStore.av1SampleInter) &&
      (tab.id !== 'contexts' || fileStore.isBrotli || fileStore.avcSampleCabac),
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
    <!-- A far click whose reference ancestry is genuinely large: the
         chunked decode's progress (never a silent freeze). -->
    <div
      v-if="fileStore.avcDecodeProgress"
      data-testid="avc-decode-progress"
      class="flex items-center gap-3 border-b border-slate-700/60 bg-sky-950/40 px-4 py-2 text-xs text-sky-200"
    >
      <span class="inline-block size-3 animate-pulse rounded-full bg-sky-400" />
      <span>
        decoding video sample {{ fileStore.avcDecodeProgress.sampleIndex + 1 }}'s reference pictures —
        {{ fileStore.avcDecodeProgress.done }} of {{ fileStore.avcDecodeProgress.total }}
        (the frames it was encoded against, which reference further frames in turn — this frame's
        prediction genuinely depends on all of them)
      </span>
    </div>

    <!-- VP8's far-frame open: the state walk from the keyframe (or
         the nearest cached state) to the target. VP8 has no AVC-style
         random-access dependency closure — every inter frame depends
         on the chain — so the walk decodes frames in chunks with
         visible progress instead of freezing. -->
    <div
      v-if="fileStore.vp8DecodeProgress"
      data-testid="vp8-decode-progress"
      class="flex items-center gap-3 border-b border-slate-700/60 bg-sky-950/40 px-4 py-2 text-xs text-sky-200"
    >
      <span class="inline-block size-3 animate-pulse rounded-full bg-sky-400" />
      <span>
        decoding VP8 sample {{ fileStore.vp8DecodeProgress.sampleIndex + 1 }} —
        frame {{ fileStore.vp8DecodeProgress.done }} of {{ fileStore.vp8DecodeProgress.total }}
        of the state chain since the last keyframe (cached states are skipped)
      </span>
    </div>

    <!-- VP9's far-frame open: the same state-walk progress shape,
         with its own prefixed state. -->
    <div
      v-if="fileStore.vp9DecodeProgress"
      data-testid="vp9-decode-progress"
      class="flex items-center gap-3 border-b border-slate-700/60 bg-sky-950/40 px-4 py-2 text-xs text-sky-200"
    >
      <span class="inline-block size-3 animate-pulse rounded-full bg-sky-400" />
      <span>
        decoding VP9 sample {{ fileStore.vp9DecodeProgress.sampleIndex + 1 }} —
        frame {{ fileStore.vp9DecodeProgress.done }} of {{ fileStore.vp9DecodeProgress.total }}
        of the state chain since the last keyframe (cached states are skipped)
      </span>
    </div>

    <!-- AV1's far-frame open: the dependent state chain decodes with
         visible progress, and a newer sample/track/file cancels it. -->
    <div
      v-if="fileStore.av1DecodeProgress"
      data-testid="av1-decode-progress"
      class="flex items-center gap-3 border-b border-slate-700/60 bg-sky-950/40 px-4 py-2 text-xs text-sky-200"
    >
      <span class="inline-block size-3 animate-pulse rounded-full bg-sky-400" />
      <span>
        decoding AV1 sample {{ fileStore.av1DecodeProgress.sampleIndex + 1 }}'s dependent frames —
        {{ fileStore.av1DecodeProgress.done }} of {{ fileStore.av1DecodeProgress.total }}
        since the last keyframe (a newer open supersedes this one)
      </span>
    </div>

    <!-- Timeline scope (zip: container vs. entry) — shown above the controls. -->
    <ScopeBreadcrumb />

    <!-- Timeline controls live between the title bar and the main view so the
         layout below them never shifts height as steps change. -->
    <TimelineBar />

    <div class="flex min-h-0 flex-1">
      <aside class="w-72 shrink-0 overflow-y-auto border-r border-slate-800 bg-slate-950/60">
        <!-- The zip sidebar owns the container scope (and stored/DEFLATE
             entries); an inner-codec entry (bzip2/zstd/LZMA/xz) shows that
             format's sidebar instead — the breadcrumb returns to the
             listing. -->
        <ZipSidebar v-if="fileStore.isZip && scopeKind === 'zip'" />
        <ZstdSidebar v-else-if="scopeKind === 'zstd'" />
        <PngSidebar v-else-if="fileStore.isPng" />
        <WebpSidebar v-else-if="fileStore.isWebp" />
        <XzSidebar v-else-if="scopeKind === 'xz' || scopeKind === 'lzma'" />
        <FlacSidebar v-else-if="fileStore.isFlac" />
        <BzSidebar v-else-if="scopeKind === 'bzip2'" />
        <GifSidebar v-else-if="fileStore.isGif" />
        <SevenzSidebar v-else-if="fileStore.is7z" />
        <JpegSidebar v-else-if="fileStore.isJpeg" />
        <BrSidebar v-else-if="fileStore.isBrotli" />
        <Lz4Sidebar v-else-if="fileStore.isLz4" />
        <OpusSidebar v-else-if="scopeKind === 'opus'" />
        <Mp3Sidebar v-else-if="scopeKind === 'mp3'" />
        <AacSidebar v-else-if="scopeKind === 'aac'" />
        <VorbisSidebar v-else-if="scopeKind === 'vorbis'" />
        <AvifSidebar v-else-if="fileStore.model?.kind === 'avif'" />
        <Mp4Sidebar v-else-if="fileStore.isMp4" />
        <MkvSidebar v-else-if="fileStore.isMkv" />
        <MemberTree
          v-else
          :members="gzipMembers"
          :selected-block-key="viewStore.selectedBlockKey"
          @select="onSelectBlock"
        />
      </aside>

      <main class="flex min-w-0 flex-1 flex-col overflow-hidden">
        <!-- The global breadcrumb bar (the container revolution's
             navigation): file › container › track › sample, one trail
             for every format, fixed height (§4.2). -->
        <ScopeTrail />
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
