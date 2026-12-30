<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'

import { useFileStore } from '@/stores/file-store'
import { formatBytes } from '@/utils/format'

const router = useRouter()
const fileStore = useFileStore()

const stats = computed(() => {
  const model = fileStore.model
  if (!model) return null
  if (model.kind === 'zip') {
    return {
      compressed: model.fileSize,
      output: fileStore.scopeOutput.length,
      members: model.entries.length,
      membersLabel: `${model.entries.length} entr${model.entries.length === 1 ? 'y' : 'ies'}`,
      blocks: fileStore.scopeBlocks.length,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'zstd') {
    return {
      compressed: model.fileSize,
      output: model.output.length,
      members: model.frames.length,
      membersLabel: `${model.frames.length} frame${model.frames.length === 1 ? '' : 's'}`,
      blocks: model.frames.reduce((acc, f) => acc + f.blocks.length, 0),
      steps: model.steps.length,
    }
  }
  if (model.kind === 'png') {
    return {
      compressed: model.fileSize,
      output: model.pixels.length / 4,
      members: model.chunks.length,
      membersLabel: `${model.chunks.length} chunk${model.chunks.length === 1 ? '' : 's'}`,
      blocks: model.blocks.length,
      steps: model.steps.length,
    }
  }
  if (model.kind === 'lzma' || model.kind === 'xz') {
    const members = model.kind === 'lzma' ? 1 : model.streams.length
    const blocks = model.kind === 'lzma' ? 0 : model.streams.reduce((acc, s) => acc + s.blocks.length, 0)
    return {
      compressed: model.fileSize,
      output: model.output.length,
      members,
      membersLabel: members === 1 ? '1 stream' : `${members} streams`,
      blocks,
      steps: model.steps.length,
    }
  }
  if (model.kind === 'flac') {
    const info = model.container.streamInfo
    const frames = model.container.frames.length
    return {
      compressed: model.fileSize,
      output: info.totalSamples,
      members: frames,
      membersLabel: `${frames.toLocaleString()} frame${frames === 1 ? '' : 's'}`,
      blocks: fileStore.activeFlacSegment?.frames.length ?? 0,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'bzip2') {
    return {
      compressed: model.fileSize,
      output: model.output.length,
      members: model.streams.length,
      membersLabel:
        model.streams.length === 1 ? '1 stream' : `${model.streams.length} streams`,
      blocks: model.blocks.length,
      steps: model.steps.length,
    }
  }
  if (model.kind === 'lz4') {
    return {
      compressed: model.fileSize,
      output: model.output.length,
      members: model.frames.length,
      membersLabel: model.frames.length === 1 ? '1 frame' : `${model.frames.length} frames`,
      blocks: model.blocks.length,
      steps: model.steps.length,
    }
  }
  if (model.kind === 'webp') {
    return {
      compressed: model.fileSize,
      output: model.width * model.height,
      members: 1,
      membersLabel: `${model.width}×${model.height} image`,
      blocks: model.groups.length,
      steps: model.steps.length,
    }
  }
  if (model.kind === 'brotli') {
    const mb = model.result.metablocks
    return {
      compressed: model.fileSize,
      output: model.output.length,
      members: mb.length,
      membersLabel: mb.length === 1 ? '1 meta-block' : `${mb.length} meta-blocks`,
      blocks: mb.filter((m) => !m.isEmpty && !m.isMetadata).length,
      steps: model.steps.length,
    }
  }
  if (model.kind === 'jpeg') {
    return {
      compressed: model.fileSize,
      output: model.pixels ? model.pixels.length / 4 : 0,
      members: model.container.scans.length,
      membersLabel: model.container.scans.length === 1 ? '1 scan' : `${model.container.scans.length} scans`,
      blocks: fileStore.activeJpegScan ? 1 : 0,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === '7z') {
    return {
      compressed: model.fileSize,
      output: model.info.streams?.folders.reduce((n, f) => n + f.unpackSize, 0) ?? 0,
      members: model.info.streams?.folders.length ?? 0,
      membersLabel:
        (model.info.streams?.folders.length ?? 0) === 1
          ? '1 folder'
          : `${model.info.streams?.folders.length ?? 0} folders`,
      blocks: fileStore.activeSevenzFolder ? 1 : 0,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'gif') {
    return {
      compressed: model.fileSize,
      output: model.container.width * model.container.height,
      members: model.container.frames.length,
      membersLabel:
        model.container.frames.length === 1
          ? '1 frame'
          : `${model.container.frames.length} frames`,
      blocks: fileStore.activeGifFrame ? 1 : 0,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'opus') {
    const packets = model.container.audioPackets.length
    return {
      compressed: model.fileSize,
      output: model.container.totalSamples,
      members: packets,
      membersLabel: packets === 1 ? '1 packet' : `${packets.toLocaleString()} packets`,
      blocks: model.container.pages.length,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'vorbis') {
    const packets = model.audioPackets.length
    return {
      compressed: model.fileSize,
      output: model.totalSamples * model.identification.channels * 2,
      members: packets,
      membersLabel: packets === 1 ? '1 packet' : `${packets.toLocaleString()} packets`,
      blocks: model.pages.length,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'avif') {
    return {
      compressed: model.fileSize,
      output: 0,
      members: model.items.length,
      membersLabel: `${model.items.length} item${model.items.length === 1 ? '' : 's'}${model.sequenceBrand ? ' · image sequence brand' : ''}`,
      blocks: model.boxes.length,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'mp4') {
    const samples = model.videoTrack?.samples.length ?? 0
    return {
      compressed: model.fileSize,
      output: 0,
      members: model.tracks.length,
      membersLabel: `${model.tracks.length} track${model.tracks.length === 1 ? '' : 's'} · ${samples.toLocaleString()} video samples`,
      blocks: model.boxes.length,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'mp3') {
    const frames = model.frames.length
    let samples = 0
    for (const f of model.frames) samples += f.header.frameSamples
    return {
      compressed: model.fileSize,
      output: samples,
      members: frames,
      membersLabel: frames === 1 ? '1 frame' : `${frames.toLocaleString()} frames`,
      blocks: fileStore.activeMp3Segment ? fileStore.activeMp3Segment.frames.length : 0,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'mkv') {
    const samples = model.tracks.reduce((acc, t) => acc + t.samples.length, 0)
    return {
      compressed: model.fileSize,
      output: 0,
      members: model.tracks.length,
      membersLabel: `${model.tracks.length} track${model.tracks.length === 1 ? '' : 's'} · ${samples.toLocaleString()} samples`,
      blocks: 0,
      steps: fileStore.timelineSteps.length,
    }
  }
  if (model.kind === 'aac') {
    return {
      compressed: model.fileSize,
      output: model.totalSamples,
      members: model.accessUnits.length,
      membersLabel: `${model.accessUnits.length.toLocaleString()} AAC frame${model.accessUnits.length === 1 ? '' : 's'}`,
      blocks: fileStore.activeAacSegment ? fileStore.activeAacSegment.frames.length : 0,
      steps: fileStore.timelineSteps.length,
    }
  }
  return {
    compressed: model.fileSize,
    output: model.output.length,
    members: model.members.length,
    membersLabel: `${model.members.length} member${model.members.length === 1 ? '' : 's'}`,
    blocks: model.members.reduce((acc, m) => acc + m.blocks.length, 0),
    steps: model.steps.length,
  }
})

/** The format badge next to the file name. */
const kindLabel = computed(() => fileStore.model?.kind ?? 'file')

function loadAnother(): void {
  fileStore.reset()
  router.push('/')
}
</script>

<template>
  <header
    v-if="stats"
    data-testid="file-bar"
    class="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-slate-800 bg-slate-900/80 px-4 py-2"
  >
    <div class="flex min-w-0 items-center gap-3">
      <span class="text-xl text-sky-400"> {{ kindLabel }}</span>
      <div class="min-w-0">
        <p class="truncate text-sm font-bold text-slate-200" data-testid="file-name">
          {{ fileStore.fileName }}
        </p>
        <p class="text-[11px] text-slate-500">
          {{ formatBytes(stats.compressed) }} compressed → {{ formatBytes(stats.output) }} output ·
          {{ stats.membersLabel }} ·
          {{ stats.blocks }} block{{ stats.blocks === 1 ? '' : 's' }} ·
          {{ stats.steps.toLocaleString() }} steps
        </p>
      </div>
    </div>

    <div class="ml-auto flex items-center gap-4">
      <button
        type="button"
        class="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-slate-700"
        data-testid="load-another"
        @click="loadAnother"
      >
        Load another file
      </button>
    </div>
  </header>
</template>
