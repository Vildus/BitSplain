<script setup lang="ts">
import { computed } from 'vue'

import Lz77Window from '@/components/Lz77Window.vue'
import type { DecodeStep } from '@/lib/steps'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

/** Bytes as a human window size ("32 KiB", "4 MiB", "512 KiB"). */
function formatWindow(bytes: number): string {
  if (bytes >= 1 << 20) {
    const mib = bytes / (1 << 20)
    return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`
  }
  if (bytes >= 1 << 10) return `${Math.round(bytes / 1024)} KiB`
  return `${bytes} B`
}

/**
 * The scope's REAL window: the panel used to hardcode 32 KiB, which
 * is true only for DEFLATE — zstd/LZMA/brotli windows are
 * parameterized (and routinely far larger, which silently clipped
 * the source markers off the drawn window), and LZ4 has none (its
 * matches reach within the 64 KiB block).
 */
const windowInfo = computed<{ size: number; label: string }>(() => {
  const kind = fileStore.scopeKind
  const m = fileStore.model
  const steps = timeline.steps
  if (kind === 'zstd' && m?.kind === 'zstd') {
    const size = Math.max(32768, ...m.frames.map((f) => f.windowSize ?? 0))
    return { size, label: `${formatWindow(size)} zstd window` }
  }
  if (kind === 'lzma' && m?.kind === 'lzma') {
    const size = Math.max(4096, m.header.dictSize) // LZMA_DIC_MIN
    return { size, label: `${formatWindow(size)} LZMA dictionary window` }
  }
  if (kind === 'xz') {
    // The filter-flags field step carries the LZMA2 dict size.
    const flag = steps.find(
      (s): s is Extract<DecodeStep, { type: 'xz:field' }> =>
        s.type === 'xz:field' && s.field === 'filter-flags' && typeof s.value === 'number',
    )
    const size = typeof flag?.value === 'number' ? flag.value : 1 << 24
    return { size, label: `${formatWindow(size)} xz dictionary window` }
  }
  if (kind === '7z') {
    // The folder scope's steps carry the coder's dictionary.
    const props = steps.find((s): s is Extract<DecodeStep, { type: '7z:coder-props' }> => s.type === '7z:coder-props')
    const size = props?.dictSize ?? 1 << 24
    return { size, label: `${formatWindow(size)} LZMA dictionary window` }
  }
  if (kind === 'brotli' && m?.kind === 'brotli') {
    const size = 1 << m.result.windowBits
    return { size, label: `${formatWindow(size)} brotli window` }
  }
  if (kind === 'lz4') {
    return { size: 65536, label: '64 KiB LZ4 block window' }
  }
  // DEFLATE (gzip, zip entries, PNG's zlib stream): the 32 KiB window.
  return { size: 32768, label: '32 KiB LZ77 window' }
})

const output = computed(() => fileStore.scopeOutput)

const match = computed(() => {
  const step = timeline.currentStep
  if (step?.type === 'deflate:token:match') {
    return { distance: step.distance, length: step.length, outputStart: step.outputStart }
  }
  if (step?.type === 'zstd:sequence' && step.matchLength > 0) {
    return { distance: step.offset, length: step.matchLength, outputStart: step.outputStart + step.literalsLength }
  }
  if (step?.type === 'lzma:match') {
    return { distance: step.distance + 1, length: step.length, outputStart: step.outputStart }
  }
  if (step?.type === 'br:copy') {
    return { distance: step.distance, length: step.length, outputStart: step.outputStart }
  }
  if (step?.type === 'lz4:match') {
    return { distance: step.offset, length: step.length, outputStart: step.outputStart }
  }
  return null
})

/** Output position of the current step (for the window marker). */
const position = computed(() => {
  const steps = timeline.steps
  for (let i = timeline.current; i >= 0; i--) {
    const step = steps[i]
    if (step?.type === 'deflate:token:literal') return step.outputStart + 1
    if (step?.type === 'deflate:token:match') return step.outputStart + step.length
    if (step?.type === 'deflate:stored-copy') return step.outputStart + step.length
    if (step?.type === 'zstd:sequence') {
      return step.outputStart + step.literalsLength + step.matchLength
    }
    if (step?.type === 'zstd:raw-block') return step.outputStart + step.length
    if (step?.type === 'zstd:rle-block') return step.outputStart + step.count
    if (step?.type === 'zstd:trailing-literals') return step.outputStart + step.length
    if (step?.type === 'lzma:literal') return step.outputStart + 1
    if (step?.type === 'lzma:match') return step.outputStart + step.length
    if (step?.type === 'lzma2:uncompressed-chunk') return step.outputStart + step.length
    if (step?.type === 'br:literal') return step.outputStart + 1
    if (step?.type === 'br:copy') return step.outputStart + step.length
    if (step?.type === 'br:dictionary') return step.outputEnd
    if (step?.type === 'br:uncompressed') return step.outputEnd
    if (step?.type === 'lz4:literals') return step.outputStart + step.length
    if (step?.type === 'lz4:match') return step.outputStart + step.length
    if (step?.type === 'lz4:raw-block') return step.outputStart + step.length
  }
  return 0
})
</script>

<template>
  <div data-testid="lz77-panel" class="p-4">
    <Lz77Window
      :output="output"
      :byte-is-match="fileStore.outputMeta?.byteIsMatch ?? null"
      :match="match"
      :position="position"
      :window-size="windowInfo.size"
      :window-label="windowInfo.label"
    />
  </div>
</template>
