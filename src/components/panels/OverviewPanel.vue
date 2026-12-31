<script setup lang="ts">
import { computed, watch } from 'vue'

import GzipHeaderCard from '@/components/GzipHeaderCard.vue'
import { formatDosTime, methodName } from '@/lib/zip/decode-zip'
import { methodName as sevenzMethodName } from '@/lib/7z/header'
import type { ZipEntryVerifyStep } from '@/lib/steps'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { aacDuration } from '@/lib/aac/aac-model'
import { avifItemDimensions, avifItemTypeName } from '@/lib/avif/avif-model'
import { avifMetadataFor, type AvifMetadataEntry } from '@/lib/avif/avif-metadata'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const entry = computed(() => fileStore.activeZipEntry)

const avifModel = computed(() => {
  const m = fileStore.model
  return m?.kind === 'avif' ? m : null
})
const avifPrimary = computed(() => {
  const m = avifModel.value
  if (!m) return null
  return m.items.find((item) => item.id === m.primaryItemId) ?? null
})
const avifMetadata = computed<AvifMetadataEntry[]>(() => {
  const m = avifModel.value
  const primary = avifPrimary.value
  const bytes = fileStore.bytes
  if (!m || !primary || !bytes) return []
  return avifMetadataFor(primary, m, bytes)
})

const zstdModel = computed(() => {
  const m = fileStore.scopeModel
  return m?.kind === 'zstd' ? m : null
})

const pngModel = computed(() => {
  const m = fileStore.model
  return m?.kind === 'png' ? m : null
})

const lzmaModel = computed(() => {
  const m = fileStore.scopeModel
  return m?.kind === 'lzma' ? m : null
})

const xzModel = computed(() => {
  const m = fileStore.scopeModel
  return m?.kind === 'xz' ? m : null
})

const bzModel = computed(() => {
  const m = fileStore.scopeModel
  return m?.kind === 'bzip2' ? m : null
})

const gifModel = computed(() => {
  const m = fileStore.model
  return m?.kind === 'gif' ? m : null
})

const opusModel = computed(() => {
  // The opus model in SCOPE (the zstd/bz precedent): a direct opus
  // file, or an MKV audio track's scope presenting as one — the
  // Overview follows the scope, not the container.
  const scope = fileStore.scopeModel
  if (scope?.kind === 'opus') return scope
  const m = fileStore.model
  return m?.kind === 'opus' ? m : null
})

/** The opus scope is an MKV audio track: the Ogg-page fields (page
 *  count, CRCs) do not apply and must stay absent, not read 0. */
const opusScopeIsMkvTrack = computed(
  () => opusModel.value !== null && fileStore.model?.kind === 'mkv',
)
const vorbisModel = computed(() => {
  const scope = fileStore.scopeModel
  if (scope?.kind === 'vorbis') return scope
  const m = fileStore.model
  return m?.kind === 'vorbis' ? m : null
})
const vorbisPacketPage = ref(0)
const vorbisPacketsPage = computed(() => {
  const m = vorbisModel.value
  if (!m) return []
  return m.audioPackets.slice(
    vorbisPacketPage.value * PACKETS_PER_PAGE,
    (vorbisPacketPage.value + 1) * PACKETS_PER_PAGE,
  )
})
const vorbisPacketPageCount = computed(() =>
  Math.max(1, Math.ceil((vorbisModel.value?.audioPackets.length ?? 0) / PACKETS_PER_PAGE)),
)
watch(vorbisModel, () => {
  vorbisPacketPage.value = 0
})
function openVorbisPacket(position: number): void {
  fileStore.openVorbisPacketAt(position)
  const scope = fileStore.activeVorbisScope
  if (!scope) return
  const local = Math.max(0, position - scope.packetStart)
  const base = fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
    ? fileStore.scopeModel?.steps.length ?? 0
    : 0
  timeline.goTo(base + (scope.packetStepIndex[local] ?? 0))
}

// ---- opus packets: the decode-on-demand grid ----
import { ref } from 'vue'
import { opusConfig } from '@/lib/opus/config'

const PACKETS_PER_PAGE = 150
const opusPacketPage = ref(0)

/** The packets on the current grid page. */
const opusPacketsPage = computed(() => {
  const m = opusModel.value
  if (!m) return []
  return m.container.audioPackets.slice(
    opusPacketPage.value * PACKETS_PER_PAGE,
    (opusPacketPage.value + 1) * PACKETS_PER_PAGE,
  )
})

const opusPacketPageCount = computed(() =>
  Math.max(1, Math.ceil((opusModel.value?.container.audioPackets.length ?? 0) / PACKETS_PER_PAGE)),
)

/** The TOC byte of a packet, read straight from the file. */
function opusTocInfo(start: number): { mode: string; bandwidth: string; ms: number } | null {
  const bytes = fileStore.bytes
  if (!bytes || start >= bytes.length) return null
  const { mode, bandwidth, frameDurationMs } = opusConfig(bytes[start]! >> 3)
  return { mode, bandwidth, ms: frameDurationMs }
}

/** The packet the timeline currently sits in (byte → packet), if any. */
const opusCurrentPacket = computed<number | null>(() => {
  const m = opusModel.value
  const step = timeline.currentStep
  if (!m || !step) return null
  const byte = step.bitStart / 8
  const packets = m.container.audioPackets
  for (let i = packets.length - 1; i >= 0; i--) {
    if (byte >= packets[i]!.start) return i
  }
  return null
})

/** Open a packet — its segment's decode steps become the timeline,
 *  positioned at the packet's first step. */
function openOpusPacket(position: number): void {
  fileStore.openOpusPacketAt(position)
  const scope = fileStore.activeOpusScope
  if (scope) {
    const local = Math.max(0, position - scope.segment.packetStart)
    timeline.goTo(scope.packetStepIndex[local] ?? 0)
  }
}

const sevenzModel = computed(() => {
  const m = fileStore.model
  return m?.kind === '7z' ? m : null
})

const jpegModel = computed(() => {
  const m = fileStore.model
  return m?.kind === 'jpeg' ? m : null
})

const brotliModel = computed(() => {
  const m = fileStore.model
  return m?.kind === 'brotli' ? m : null
})

const lz4Model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'lz4' ? m : null
})

const webpModel = computed(() => {
  const m = fileStore.model
  return m?.kind === 'webp' ? m : null
})

const mp3Model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'mp3' ? m : null
})

// AAC follows the SCOPE (a direct .aac file or an MP4/MKV audio
// track's native AAC scope), like the opus/MP3 container adapters.
const aacModel = computed(() => {
  const scope = fileStore.scopeModel
  return scope?.kind === 'aac' ? scope : null
})

const aacStats = computed(() => {
  const m = aacModel.value
  if (!m) return null
  let bits = 0
  for (const unit of m.accessUnits) bits += (unit.byteEnd - unit.byteStart) * 8
  const seconds = aacDuration(m)
  return {
    seconds,
    frames: m.accessUnits.length,
    meanKbps: seconds > 0 ? bits / seconds / 1000 : 0,
  }
})

const mp4Model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'mp4' ? m : null
})

const mkvModel = computed(() => {
  const m = fileStore.model
  return m?.kind === 'mkv' ? m : null
})

/** The video track's picture-kind mix: "5 I · 1471 P · 595 B" (from
 *  each sample's slice header; sync-only fallback when the peek
 *  failed). */
const mp4SliceSummary = computed(() => {
  const samples = mp4Model.value?.videoTrack?.samples
  if (!samples) return ''
  const counts = new Map<string, number>()
  for (const s of samples) {
    const k = s.sliceKind ?? (s.sync ? 'I' : '?')
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  return ['I', 'P', 'B', 'SP', 'SI', '?']
    .filter((k) => counts.get(k))
    .map((k) => `${counts.get(k)!.toLocaleString()} ${k}`)
    .join(' · ')
})

// ---- mp3 summary stats ----
const mp3Stats = computed(() => {
  const m = mp3Model.value
  if (!m || m.frames.length === 0) return null
  let bits = 0
  let samples = 0
  let minKbps = Infinity
  let maxKbps = 0
  let vbr = false
  let prevKbps = m.frames[0]!.header.bitrateKbps
  for (const f of m.frames) {
    bits += (f.byteEnd - f.byteStart) * 8
    samples += f.header.frameSamples
    const kbps = f.header.bitrateKbps
    minKbps = Math.min(minKbps, kbps)
    maxKbps = Math.max(maxKbps, kbps)
    if (kbps !== prevKbps) vbr = true
    prevKbps = kbps
  }
  const seconds = samples / (m.frames[0]!.header.sampleRateHz || 44100)
  return {
    seconds,
    meanKbps: seconds > 0 ? bits / seconds / 1000 : 0,
    minKbps,
    maxKbps,
    vbr,
    stereoModes: new Set(m.frames.map((f) => f.header.channelMode)).size > 1,
  }
})


function colorTypeName(colorType: number): string {
  switch (colorType) {
    case 0:
      return 'greyscale'
    case 2:
      return 'truecolour'
    case 3:
      return 'palette'
    case 4:
      return 'grey+alpha'
    case 6:
      return 'RGBA'
    default:
      return `unknown (${colorType})`
  }
}

function jumpToFrame(frameIndex: number): void {
  const frame = zstdModel.value?.frames[frameIndex]
  if (frame) timeline.goTo(frame.stepStart)
  viewStore.setTab('blocks')
}

function jumpToBlockZstd(frameIndex: number, blockIndex: number): void {
  const frame = zstdModel.value?.frames[frameIndex]
  const block = frame?.blocks.find((b) => b.index === blockIndex)
  if (block) timeline.goTo(block.stepStart)
  viewStore.setTab('blocks')
}

const gzipMembers = computed(() => {
  const model = fileStore.model
  return model?.kind === 'gzip' ? model.members : []
})

const container = computed(() => {
  const model = fileStore.model
  return model?.kind === 'zip' ? model.container : null
})

const verify = computed<ZipEntryVerifyStep | null>(() => {
  const steps = fileStore.timelineSteps
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]
    if (step?.type === 'zip:entry-verify') return step
  }
  return null
})

/** Local header fields vs. central directory values, with mismatch flags. */
const localHeaderRows = computed(() => {
  const e = entry.value
  if (!e) return []
  const rows: { field: string; local: string; central: string; differs: boolean }[] = []
  const push = (field: string, local: string, central: string, differs: boolean) =>
    rows.push({ field, local, central, differs })
  const steps = e.decoded?.steps ?? []
  const headerFields = steps.filter((s) => s.type === 'zip:local-header-field')
  for (const step of headerFields) {
    if (step.type !== 'zip:local-header-field') continue
    push(
      step.field,
      String(step.value ?? ''),
      step.centralValue !== undefined ? String(step.centralValue) : '(not compared)',
      step.centralValue !== undefined && String(step.centralValue) !== String(step.value),
    )
  }
  return rows
})

function jumpToBlock(memberIndex: number, blockIndex: number): void {
  const member = fileStore.model?.kind === 'gzip' ? fileStore.model.members[memberIndex] : null
  const block = member?.blocks.find((b) => b.index === blockIndex)
  if (block) timeline.goTo(block.stepStart)
  viewStore.setTab('blocks')
}
</script>

<template>
  <div data-testid="overview-panel" class="space-y-5 p-4">
    <!-- ============ zstd ============ -->
    <template v-if="fileStore.scopeKind === 'zstd' && zstdModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">file</p>
          <p class="mt-1 truncate font-mono text-lg text-sky-300">{{ zstdModel.fileName }}</p>
          <p class="text-xs text-slate-500">{{ zstdModel.fileSize.toLocaleString() }} bytes</p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">decoded output</p>
          <p class="mt-1 font-mono text-lg text-emerald-300">
            {{ fileStore.scopeOutput.length.toLocaleString() }}
          </p>
          <p class="text-xs text-slate-500">bytes across {{ zstdModel.frames.length }} frame(s)</p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">decoder steps</p>
          <p class="mt-1 font-mono text-lg text-amber-300">
            {{ fileStore.timelineSteps.length.toLocaleString() }}
          </p>
          <p class="text-xs text-slate-500">use the timeline to walk them</p>
        </div>
      </section>

      <section
        v-if="zstdModel.error"
        class="rounded-xl border border-red-900 bg-red-950/50 p-4 text-sm text-red-300"
      >
        Container error: {{ zstdModel.error }}
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-3 text-sm font-bold text-slate-200">Frames</h3>
        <div class="overflow-x-auto">
          <table class="w-full min-w-lg font-mono text-xs">
            <thead class="text-slate-500">
              <tr>
                <th class="px-3 py-1.5 text-left font-semibold">#</th>
                <th class="px-3 py-1.5 text-left font-semibold">bytes</th>
                <th class="px-3 py-1.5 text-right font-semibold">window</th>
                <th class="px-3 py-1.5 text-right font-semibold">blocks</th>
                <th class="px-3 py-1.5 text-right font-semibold">output</th>
                <th class="px-3 py-1.5 text-left font-semibold">checksum</th>
                <th class="px-3 py-1.5" />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="frame in zstdModel.frames"
                :key="frame.index"
                class="border-t border-slate-800/60 hover:bg-slate-900"
              >
                <td class="px-3 py-1 text-slate-500">{{ frame.index }}</td>
                <td class="px-3 py-1 text-slate-400">{{ frame.byteStart }}–{{ frame.byteEnd }}</td>
                <td class="px-3 py-1 text-right text-slate-500">
                  {{ frame.windowSize ? frame.windowSize.toLocaleString() : '—' }}
                </td>
                <td class="px-3 py-1 text-right text-sky-300">{{ frame.blocks.length }}</td>
                <td class="px-3 py-1 text-right text-emerald-300">
                  {{ (frame.outputEnd - frame.outputStart).toLocaleString() }}
                </td>
                <td class="px-3 py-1">
                  <span
                    v-if="frame.checksum"
                    class="rounded px-2 py-0.5 font-semibold"
                    :class="frame.checksum.ok ? 'bg-emerald-950 text-emerald-400' : 'bg-red-950 text-red-400'"
                  >
                    XXH64 {{ frame.checksum.ok ? '✓ verified' : '✗ MISMATCH' }}
                  </span>
                  <span v-else class="text-slate-600">not stored</span>
                </td>
                <td class="px-3 py-1 text-right">
                  <button
                    type="button"
                    class="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700"
                    @click="jumpToFrame(frame.index)"
                  >
                    walk →
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-3 text-sm font-bold text-slate-200">All blocks</h3>
        <div class="overflow-x-auto">
          <table class="w-full min-w-lg font-mono text-xs">
            <thead class="text-slate-500">
              <tr>
                <th class="px-3 py-1.5 text-left font-semibold">frame</th>
                <th class="px-3 py-1.5 text-left font-semibold">block</th>
                <th class="px-3 py-1.5 text-left font-semibold">type</th>
                <th class="px-3 py-1.5 text-left font-semibold">last</th>
                <th class="px-3 py-1.5 text-right font-semibold">bits</th>
                <th class="px-3 py-1.5 text-right font-semibold">sequences</th>
                <th class="px-3 py-1.5 text-right font-semibold">output</th>
                <th class="px-3 py-1.5" />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="block in zstdModel.frames.flatMap((f) => f.blocks)"
                :key="`${block.frameIndex}-${block.index}`"
                class="border-t border-slate-800/60 hover:bg-slate-900"
              >
                <td class="px-3 py-1 text-slate-500">{{ block.frameIndex }}</td>
                <td class="px-3 py-1 text-slate-300">{{ block.index }}</td>
                <td class="px-3 py-1 text-slate-300">{{ block.type }}</td>
                <td class="px-3 py-1 text-slate-500">{{ block.last ? 'yes' : 'no' }}</td>
                <td class="px-3 py-1 text-right text-slate-500">
                  {{ block.bitStart }}–{{ block.bitEnd }}
                </td>
                <td class="px-3 py-1 text-right text-amber-400">{{ block.stats.sequences }}</td>
                <td class="px-3 py-1 text-right text-sky-300">{{ block.stats.outputBytes }}</td>
                <td class="px-3 py-1 text-right">
                  <button
                    type="button"
                    class="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700"
                    @click="jumpToBlockZstd(block.frameIndex, block.index)"
                  >
                    walk →
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <!-- ============ PNG ============ -->
    <template v-if="fileStore.isPng && pngModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">image</p>
          <p class="mt-1 font-mono text-lg text-sky-300">
            {{ pngModel.info.width }}×{{ pngModel.info.height }}
          </p>
          <p class="text-xs text-slate-500">
            {{ pngModel.info.bitDepth }}-bit, {{ colorTypeName(pngModel.info.colorType) }}
            <template v-if="pngModel.info.interlaced">· Adam7 interlaced</template>
            <template v-if="pngModel.animation">
              · APNG · {{ pngModel.animation.frames.length }} frame{{ pngModel.animation.frames.length === 1 ? '' : 's' }}
            </template>
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">chunks</p>
          <p class="mt-1 font-mono text-lg text-emerald-300">
            {{ pngModel.chunks.length }}
          </p>
          <p class="text-xs text-slate-500">
            {{ pngModel.chunks.filter((c) => c.critical).length }} critical ·
            {{ pngModel.chunks.every((c) => c.crcOk) ? 'all CRCs ✓' : 'CRC MISMATCH present' }}
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">decoder steps</p>
          <p class="mt-1 font-mono text-lg text-amber-300">
            {{ fileStore.timelineSteps.length.toLocaleString() }}
          </p>
          <p class="text-xs text-slate-500">
            {{ (fileStore.activeApngFrame?.scanlines.length ?? pngModel.scanlines.length).toLocaleString() }} scanlines ·
            {{ fileStore.activeApngFrame?.blocks.length ?? pngModel.blocks.length }} deflate block(s)
          </p>
        </div>
      </section>

      <section
        v-if="pngModel.animation"
        class="rounded-xl border border-slate-800 bg-slate-900/40 p-4"
        data-testid="apng-overview"
      >
        <h3 class="mb-2 text-sm font-bold text-slate-200">Animation</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          {{ pngModel.animation.frames.length }} frames ·
          {{ pngModel.animation.numPlays === 0 ? 'loops forever' : `${pngModel.animation.numPlays} plays` }} ·
          {{ pngModel.animation.defaultImageIsFrame0 ? 'IDAT is frame 0' : 'IDAT is a separate default image' }}.
          Frames decode lazily with their own zlib/DEFLATE stream; open one in the Image tab or
          sidebar to walk its scanlines.
        </p>
      </section>

      <section v-if="pngModel.error" class="rounded-xl border border-red-900 bg-red-950/50 p-4 text-sm text-red-300">
        Decode error: {{ pngModel.error }}
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-3 text-sm font-bold text-slate-200">Chunks</h3>
        <div class="overflow-x-auto">
          <table class="w-full min-w-lg font-mono text-xs">
            <thead class="text-slate-500">
              <tr>
                <th class="px-3 py-1.5 text-left font-semibold">#</th>
                <th class="px-3 py-1.5 text-left font-semibold">type</th>
                <th class="px-3 py-1.5 text-right font-semibold">bytes</th>
                <th class="px-3 py-1.5 text-right font-semibold">size</th>
                <th class="px-3 py-1.5 text-left font-semibold">CRC-32</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(chunk, i) in pngModel.chunks"
                :key="i"
                class="border-t border-slate-800/60 hover:bg-slate-900"
              >
                <td class="px-3 py-1 text-slate-500">{{ i }}</td>
                <td class="px-3 py-1 text-slate-300">
                  {{ chunk.type }}
                  <span v-if="chunk.critical" class="text-[9px] text-red-400"> critical </span>
                </td>
                <td class="px-3 py-1 text-right text-slate-500">
                  {{ chunk.byteStart }}–{{ chunk.byteEnd }}
                </td>
                <td class="px-3 py-1 text-right text-slate-400">
                  {{ chunk.byteEnd - chunk.byteStart }}
                </td>
                <td class="px-3 py-1">
                  <span :class="chunk.crcOk ? 'text-emerald-400' : 'text-red-400'">
                    {{ chunk.crcOk ? '✓' : '✗' }}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section v-if="pngModel.palette && pngModel.palette.rgb.length > 0" class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-3 text-sm font-bold text-slate-200">Palette (PLTE)</h3>
        <div class="flex flex-wrap gap-1">
          <span
            v-for="i in pngModel.palette.rgb.length / 3"
            :key="i"
            class="h-6 w-6 rounded-sm border border-black/30"
            :style="{
              backgroundColor: `rgb(${pngModel.palette!.rgb[(i - 1) * 3]}, ${pngModel.palette!.rgb[(i - 1) * 3 + 1]}, ${pngModel.palette!.rgb[(i - 1) * 3 + 2]})`,
            }"
            :title="`index ${i - 1}`"
          />
        </div>
      </section>
    </template>

    <!-- ============ zip: entry scope ============ -->
    <template v-else-if="fileStore.isZip">
      <section v-if="entry" class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">entry</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">📄 {{ entry.name }}</p>
          <p class="text-xs text-slate-500">{{ methodName(entry.method) }}</p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">sizes</p>
          <p class="mt-1 font-mono text-lg text-amber-300">
            {{ entry.compressedSize.toLocaleString() }}
          </p>
          <p class="text-xs text-slate-500">
            compressed → {{ entry.uncompressedSize.toLocaleString() }} uncompressed
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">verification</p>
          <p class="mt-1 font-mono text-sm">
            <span :class="verify?.crcOk ? 'text-emerald-400' : 'text-red-400'">
              CRC-32 {{ verify?.crcOk ? '✓' : '✗' }}
            </span>
            <span class="mx-2 text-slate-600">·</span>
            <span :class="verify?.sizeOk ? 'text-emerald-400' : 'text-red-400'">
              size {{ verify?.sizeOk ? '✓' : '✗' }}
            </span>
          </p>
          <p class="text-xs text-slate-500">
            modified {{ formatDosTime(entry.mtimeDos) }}
          </p>
        </div>
      </section>

      <section
        v-if="entry?.decodeError"
        class="rounded-xl border border-red-900 bg-red-950/50 p-4 text-sm text-red-300"
      >
        Entry decode error: {{ entry.decodeError }}
      </section>

      <section v-if="entry" class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-3 text-sm font-bold text-slate-200">Local header vs. central directory</h3>
        <p class="mb-3 text-xs leading-relaxed text-slate-500">
          Real decoders trust the central directory; the local header can carry placeholders when
          the entry was streamed (data descriptor). Fields that disagree are highlighted.
        </p>
        <div class="overflow-x-auto">
          <table class="w-full min-w-lg font-mono text-xs">
            <thead class="text-slate-500">
              <tr>
                <th class="px-3 py-1.5 text-left font-semibold">field</th>
                <th class="px-3 py-1.5 text-left font-semibold">local header</th>
                <th class="px-3 py-1.5 text-left font-semibold">central directory</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in localHeaderRows"
                :key="row.field"
                class="border-t border-slate-800/60"
                :class="{ 'bg-red-950/40': row.differs }"
              >
                <td class="px-3 py-1 text-orange-300">{{ row.field }}</td>
                <td class="px-3 py-1 text-slate-300">{{ row.local }}</td>
                <td class="px-3 py-1 text-slate-400">{{ row.central }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <!-- ============ zip: container scope ============ -->
    <template v-else-if="fileStore.isZip && container">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">archive</p>
          <p class="mt-1 truncate font-mono text-lg text-sky-300">{{ fileStore.model?.fileName }}</p>
          <p class="text-xs text-slate-500">{{ fileStore.model?.fileSize.toLocaleString() }} bytes</p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">entries</p>
          <p class="mt-1 font-mono text-lg text-emerald-300">
            {{ container.entryCount.toLocaleString() }}
          </p>
          <p class="text-xs text-slate-500">
            listed from the central directory — nothing decompressed
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">container steps</p>
          <p class="mt-1 font-mono text-lg text-amber-300">
            {{ fileStore.timelineSteps.length.toLocaleString() }}
          </p>
          <p class="text-xs text-slate-500">open an entry to decode it</p>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-3 text-sm font-bold text-slate-200">End Of Central Directory</h3>
        <dl class="grid grid-cols-2 gap-x-8 gap-y-1 font-mono text-xs sm:grid-cols-3">
          <div>
            <dt class="text-slate-500">EOCD offset</dt>
            <dd class="text-slate-300">{{ container.eocdOffset.toLocaleString() }}</dd>
          </div>
          <div>
            <dt class="text-slate-500">CD offset</dt>
            <dd class="text-slate-300">{{ container.cdOffset.toLocaleString() }}</dd>
          </div>
          <div>
            <dt class="text-slate-500">CD size</dt>
            <dd class="text-slate-300">{{ container.cdSize.toLocaleString() }} B</dd>
          </div>
          <div>
            <dt class="text-slate-500">entries</dt>
            <dd class="text-slate-300">{{ container.entryCount }}</dd>
          </div>
          <div>
            <dt class="text-slate-500">prefix (SFX stub)</dt>
            <dd class="text-slate-300">{{ container.prefixBytes.toLocaleString() }} B</dd>
          </div>
          <div>
            <dt class="text-slate-500">comment</dt>
            <dd class="truncate text-slate-300">{{ container.comment || '(none)' }}</dd>
          </div>
        </dl>
      </section>

      <section
        v-if="fileStore.model?.error"
        class="rounded-xl border border-red-900 bg-red-950/50 p-4 text-sm text-red-300"
      >
        Container error: {{ fileStore.model.error }}
      </section>
    </template>

    <!-- ============ lzma / xz ============ -->
    <template v-else-if="lzmaModel || xzModel">
      <section v-if="lzmaModel" class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">📄 {{ lzmaModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            .lzma — one range-coded stream, {{ lzmaModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">properties</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            lc {{ lzmaModel.header.lc }} · lp {{ lzmaModel.header.lp }} · pb {{ lzmaModel.header.pb }}
          </p>
          <p class="text-xs text-slate-500">
            {{ lzmaModel.header.dictSize.toLocaleString() }} B dictionary ·
            {{
              lzmaModel.header.uncompressedSize === null
                ? 'terminated by the end-of-stream marker'
                : `${lzmaModel.header.uncompressedSize.toLocaleString()} B promised`
            }}
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">output</p>
          <p class="mt-1 font-mono text-sm text-amber-300">
            {{ lzmaModel.output.length.toLocaleString() }} bytes
          </p>
          <p class="text-xs text-slate-500">{{ lzmaModel.steps.length.toLocaleString() }} steps</p>
        </div>
      </section>

      <section v-if="xzModel" class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">📄 {{ xzModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            .xz — {{ xzModel.streams.length }} stream{{ xzModel.streams.length === 1 ? '' : 's' }},
            {{ xzModel.streams.reduce((n, s) => n + s.blocks.length, 0) }} blocks,
            {{ xzModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">checks</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ xzModel.streams[0]?.checkType ?? 'crc32' }}
          </p>
          <p class="text-xs text-slate-500">
            {{ xzModel.streams.flatMap((s) => s.blocks).filter((b) => b.check?.ok).length }} verified
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">output</p>
          <p class="mt-1 font-mono text-sm text-amber-300">
            {{ xzModel.output.length.toLocaleString() }} bytes
          </p>
          <p class="text-xs text-slate-500">{{ xzModel.steps.length.toLocaleString() }} steps</p>
        </div>
      </section>


      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          LZMA replaces Huffman coding with an adaptive binary arithmetic coder: every decision is
          one probability cell (11 bits) updated toward the observed bit, and the input is consumed
          only when the range narrows. Open the <span class="text-slate-200">Model</span> tab to
          watch the probability grids adapt as you scrub the timeline, the
          <span class="text-slate-200">LZ77 window</span> to see matches and the four rep
          distances, and the <span class="text-slate-200">Output</span> tab for the decoded bytes.
        </p>
      </section>
    </template>

    <!-- ============ bzip2 ============ -->
    <template v-else-if="bzModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">📄 {{ bzModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            .bz2 — {{ bzModel.streams.length }} stream{{ bzModel.streams.length === 1 ? '' : 's' }},
            {{ bzModel.blocks.length }} block{{ bzModel.blocks.length === 1 ? '' : 's' }},
            {{ bzModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">integrity</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ bzModel.blocks.filter((b) => b.crcOk).length }} / {{ bzModel.blocks.length }} blocks ✓
          </p>
          <p class="text-xs text-slate-500">
            non-reflected CRC-32 per block, rotate+xor combined per stream
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">output</p>
          <p class="mt-1 font-mono text-sm text-amber-300">
            {{ bzModel.output.length.toLocaleString() }} bytes
          </p>
          <p class="text-xs text-slate-500">{{ bzModel.steps.length.toLocaleString() }} steps</p>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          bzip2 stacks four transforms: an initial run-length pass (RLE1) caps runs at 4 bytes + a
          count, the Burrows-Wheeler Transform sorts whole-block rotations, move-to-front coding
          turns the sorted result into small numbers, and a final run-length pass (RUNA/RUNB)
          feeds 2-6 rotating Huffman tables. Scrub the timeline to watch each stage — the sidebar
          lists every block with its CRC.
        </p>
      </section>
    </template>

    <!-- ============ vorbis ============ -->
    <template v-else-if="vorbisModel">
      <p v-if="vorbisModel.error" class="mb-3 rounded-lg border border-red-900 bg-red-950/50 p-3 text-xs text-red-300">
        {{ vorbisModel.error }}
      </p>
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🎵 {{ vorbisModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            {{ vorbisModel.transport === 'ogg' ? 'Ogg Vorbis' : 'Matroska Vorbis track' }} —
            {{ vorbisModel.identification.channels }} channel{{ vorbisModel.identification.channels === 1 ? '' : 's' }},
            {{ vorbisModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">stream</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ (vorbisModel.totalSamples / Math.max(1, vorbisModel.sampleRateHz)).toFixed(2) }} s
          </p>
          <p class="text-xs text-slate-500">
            {{ vorbisModel.audioPackets.length.toLocaleString() }} audio packets ·
            {{ vorbisModel.sampleRateHz.toLocaleString() }} Hz ·
            blocks {{ vorbisModel.identification.blocksize0 }}/{{ vorbisModel.identification.blocksize1 }}
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">setup</p>
          <p class="mt-1 font-mono text-sm text-slate-300">
            {{ vorbisModel.setup.codebooks.length }} codebooks · {{ vorbisModel.setup.modes.length }} modes
          </p>
          <p class="text-xs text-slate-500">
            {{ vorbisModel.setup.floors.length }} floors · {{ vorbisModel.setup.residues.length }} residues
          </p>
        </div>
      </section>

      <section
        class="mt-3 rounded-xl border border-slate-800 bg-slate-900/40 p-4"
        data-testid="vorbis-comments"
      >
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Comments</h4>
          <p class="font-mono text-[11px] text-slate-400">
            vendor "{{ vorbisModel.comments.vendor }}"
          </p>
        </div>
        <p v-if="vorbisModel.comments.comments.length === 0" class="mt-2 text-[11px] text-slate-500">
          no user comments
        </p>
        <ul v-else class="mt-2 max-h-48 space-y-1 overflow-y-auto text-[11px] text-slate-300">
          <li
            v-for="(comment, i) in vorbisModel.comments.comments"
            :key="i"
            class="break-words rounded bg-slate-950/50 px-2 py-1 font-mono"
          >
            {{ comment }}
          </li>
        </ul>
      </section>

      <section class="mt-3" data-testid="vorbis-packet-grid">
        <div class="mb-2 flex items-baseline justify-between">
          <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            Audio packets — click to decode
          </h4>
          <p v-if="vorbisPacketPageCount > 1" class="flex items-center gap-2 text-[10px] text-slate-500">
            <button type="button" data-testid="vorbis-packets-prev" class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 disabled:opacity-30" :disabled="vorbisPacketPage === 0" @click="vorbisPacketPage--">←</button>
            page {{ vorbisPacketPage + 1 }} / {{ vorbisPacketPageCount }}
            <button type="button" data-testid="vorbis-packets-next" class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 disabled:opacity-30" :disabled="vorbisPacketPage >= vorbisPacketPageCount - 1" @click="vorbisPacketPage++">→</button>
          </p>
        </div>
        <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-4">
          <button
            v-for="(packet, i) in vorbisPacketsPage"
            :key="packet.index"
            type="button"
            :data-testid="`vorbis-packet-${vorbisPacketPage * PACKETS_PER_PAGE + i}`"
            class="rounded-lg border px-2 py-1.5 text-left transition-colors hover:bg-slate-900"
            :class="[
              fileStore.activeVorbisScope !== null && fileStore.activeVorbisScope.packetStart <= packet.audioIndex && fileStore.activeVorbisScope.packetStart + fileStore.activeVorbisScope.packetCount > packet.audioIndex
                ? 'border-amber-500 bg-amber-950/30'
                : 'border-slate-800 bg-slate-900/60',
            ]"
            :title="`audio packet #${packet.audioIndex}: ${packet.source.size.toLocaleString()} bytes`"
            @click="openVorbisPacket(packet.audioIndex)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold text-slate-300">#{{ packet.audioIndex }}</span>
              <span class="text-[10px] text-slate-500">{{ packet.source.size.toLocaleString() }} B</span>
            </span>
            <span class="mt-0.5 block text-[10px] text-slate-500">
              {{ packet.source.complete ? 'complete packet' : 'truncated packet' }}
            </span>
          </button>
        </div>
      </section>
    </template>

    <!-- ============ opus ============ -->
    <template v-else-if="opusModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🎵 {{ opusModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            {{ opusScopeIsMkvTrack ? 'Matroska track' : 'Ogg Opus' }} —
            {{ opusModel.container.head.channels }} channel{{
              opusModel.container.head.channels === 1 ? '' : 's'
            }}, {{ opusModel.fileSize.toLocaleString() }} bytes<template
              v-if="opusModel.container.pages.length > 0"
            >, {{ opusModel.container.pages.length.toLocaleString() }} Ogg pages</template>
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">stream</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ (opusModel.container.totalSamples / 48000).toFixed(2) }} s
          </p>
          <p class="text-xs text-slate-500">
            {{ opusModel.container.audioPackets.length.toLocaleString() }} audio packets ·
            pre-skip {{ opusModel.container.head.preSkip.toLocaleString() }} samples ·
            gain {{ (opusModel.container.head.outputGain / 256).toFixed(2) }} dB
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">integrity</p>
          <template v-if="opusModel.container.pages.length > 0">
            <p class="mt-1 font-mono text-sm" :class="opusModel.container.pages.every((p) => p.crcOk) ? 'text-emerald-300' : 'text-red-400'">
              {{ opusModel.container.pages.filter((p) => p.crcOk).length }}/{{
                opusModel.container.pages.length
              }}
              page CRCs OK
            </p>
          </template>
          <p v-else class="mt-1 font-mono text-sm text-slate-400">no Ogg pages — the packets are Matroska blocks</p>
          <p class="text-xs text-slate-500">
            vendor "{{ opusModel.container.vendor.slice(0, 40) }}" ·
            {{ opusModel.container.comments.length }} comments
          </p>
        </div>
      </section>

      <!-- The packet grid: decode-on-demand, one packet per click. -->
      <section class="mt-3" data-testid="opus-packet-grid">
        <div class="mb-2 flex items-baseline justify-between">
          <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            Audio packets — click to decode
          </h4>
          <p v-if="opusPacketPageCount > 1" class="flex items-center gap-2 text-[10px] text-slate-500">
            <button
              type="button"
              data-testid="opus-packets-prev"
              class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:bg-slate-700 disabled:opacity-30"
              :disabled="opusPacketPage === 0"
              @click="opusPacketPage--"
            >
              ←
            </button>
            page {{ opusPacketPage + 1 }} / {{ opusPacketPageCount }}
            <button
              type="button"
              data-testid="opus-packets-next"
              class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:bg-slate-700 disabled:opacity-30"
              :disabled="opusPacketPage >= opusPacketPageCount - 1"
              @click="opusPacketPage++"
            >
              →
            </button>
          </p>
        </div>
        <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-4">
          <button
            v-for="(packet, i) in opusPacketsPage"
            :key="packet.index"
            type="button"
            :data-testid="`opus-packet-${opusPacketPage * PACKETS_PER_PAGE + i}`"
            class="rounded-lg border px-2 py-1.5 text-left transition-colors hover:bg-slate-900"
            :class="[
              fileStore.activeOpusScope !== null && fileStore.activeOpusScope.segment.packetStart <= opusPacketPage * PACKETS_PER_PAGE + i && fileStore.activeOpusScope.segment.packetEnd > opusPacketPage * PACKETS_PER_PAGE + i
                ? 'border-amber-500 bg-amber-950/30'
                : opusCurrentPacket === opusPacketPage * PACKETS_PER_PAGE + i
                  ? 'border-sky-700 bg-sky-950/30'
                  : 'border-slate-800 bg-slate-900/60',
            ]"
            :title="`audio packet #${packet.index}: ${packet.size.toLocaleString()} bytes, bytes ${packet.start.toLocaleString()}–${packet.end.toLocaleString()} (Ogg packet ${packet.index})`"
            @click="openOpusPacket(opusPacketPage * PACKETS_PER_PAGE + i)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold text-slate-300">
                #{{ packet.index }}
                <span v-if="fileStore.activeOpusScope !== null && fileStore.activeOpusScope.segment.packetStart <= opusPacketPage * PACKETS_PER_PAGE + i && fileStore.activeOpusScope.segment.packetEnd > opusPacketPage * PACKETS_PER_PAGE + i" class="text-amber-400">◀ open</span>
                <span v-else-if="opusCurrentPacket === opusPacketPage * PACKETS_PER_PAGE + i" class="text-sky-400">◀ here</span>
              </span>
              <span class="text-[10px] text-slate-500">{{ packet.size.toLocaleString() }} B</span>
            </span>
            <span class="mt-0.5 block text-[10px] text-slate-500">
              <template v-if="opusTocInfo(packet.start)">
                {{ opusTocInfo(packet.start)!.mode }} {{ opusTocInfo(packet.start)!.bandwidth }} ·
                {{ opusTocInfo(packet.start)!.ms }} ms
              </template>
              <template v-else>—</template>
            </span>
          </button>
        </div>
      </section>
    </template>

    <template v-else-if="aacModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🎵 {{ aacModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            AAC-LC · object type {{ aacModel.config.audioObjectType }} ·
            {{ aacModel.config.source === 'adts' ? 'ADTS transport' : 'AudioSpecificConfig' }} ·
            {{ aacModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">stream</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ aacStats?.seconds.toFixed(2) }} s
          </p>
          <p class="text-xs text-slate-500">
            {{ aacStats?.frames.toLocaleString() }} frames ·
            {{ aacStats?.meanKbps.toFixed(0) }} kbps payload mean ·
            {{ aacModel.sampleRateHz.toLocaleString() }} Hz
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">configuration</p>
          <p class="mt-1 font-mono text-sm text-slate-200">
            {{ aacModel.config.channels }} channel{{ aacModel.config.channels === 1 ? '' : 's' }} ·
            {{ aacModel.config.frameLength }} samples
          </p>
          <p class="text-xs text-slate-500">
            channel configuration {{ aacModel.config.channelConfiguration }} ·
            sample-rate index {{ aacModel.config.sampleRateIndex }}
          </p>
        </div>
      </section>

      <section
        v-if="aacModel.trimStart > 0"
        class="mt-3 rounded-xl border border-emerald-900 bg-emerald-950/30 p-4"
      >
        <h3 class="text-sm font-bold text-emerald-300">Presentation trim (the edit list)</h3>
        <p class="mt-1 text-xs leading-relaxed text-emerald-200/80">
          The container's edit list skips encoder priming: the audible range is samples
          {{ aacModel.trimStart.toLocaleString() }}–{{ aacModel.trimEnd.toLocaleString() }} of
          {{ (aacModel.accessUnits.length * aacModel.config.frameLength).toLocaleString() }} decoded
          per channel ({{ aacModel.totalSamples.toLocaleString() }} presented). AAC itself has no
          MP3-style bit reservoir — each access unit is independently framed here.
        </p>
      </section>

      <section
        v-if="aacModel.error"
        data-testid="aac-overview-error"
        class="mt-3 rounded-xl border border-rose-900 bg-rose-950/40 p-4 text-sm text-rose-300"
      >
        AAC decode error: {{ aacModel.error }}
      </section>

      <section class="mt-3 rounded-xl border border-slate-800 bg-slate-900/40 p-4 text-xs leading-relaxed text-slate-400">
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          how AAC decodes
        </h4>
        <p>
          An access unit is a raw_data_block: SCE/CPE/LFE elements carry individual channel
          streams. Each channel's ICS names its window sequence (long, long-start/stop, or eight
          short), window shape and scalefactor-band count; sections assign a Huffman codebook to
          runs of bands; scalefactor codes set the per-band gain (and the noise/intensity
          positions); then spectral Huffman tuples fill the MDCT lines, with pulse escape and
          escape-coded large magnitudes where present. M/S and intensity stereo unmatrix a
          common-window CPE, PNS regenerates noise bands, and TNS filters the coefficients over
          time before the IMDCT and window/overlap-add synthesize PCM.
        </p>
        <p class="mt-1">
          The timeline walks every one of those decisions. The
          <button type="button" class="text-sky-300 underline" @click="viewStore.setTab('blocks')">Blocks &amp; Codes</button>
          tab shows the frame's sections, scalefactors, TNS filters and current spectral tuple;
          the
          <button type="button" class="text-sky-300 underline" @click="viewStore.setTab('spectrum')">Spectrum</button>
          tab shows the actual dequantized coefficient buffer; the
          <button type="button" class="text-sky-300 underline" @click="viewStore.setTab('audio')">Audio</button>
          tab plays the synthesized waveform.
        </p>
      </section>
    </template>

    <template v-else-if="mp4Model">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">container</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🎬 {{ mp4Model.fileName }}</p>
          <p class="text-xs text-slate-500">
            MP4 (ISO BMFF) · brand {{ mp4Model.brand || '?' }} ·
            {{ mp4Model.fileSize.toLocaleString() }} bytes ·
            {{ mp4Model.boxes.length }} top-level box{{ mp4Model.boxes.length === 1 ? '' : 'es' }}
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">tracks</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ mp4Model.tracks.length }} track{{ mp4Model.tracks.length === 1 ? '' : 's' }}
          </p>
          <p class="text-xs text-slate-500">
            <template v-for="(t, i) in mp4Model.tracks" :key="t.id">
              <template v-if="i > 0"> · </template>
              {{ t.handler }} ({{ t.sampleType || '?' }}),
              {{ t.samples.length }} samples
            </template>
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">video</p>
          <p v-if="mp4Model.videoTrack" class="mt-1 font-mono text-sm text-emerald-300">
            {{ mp4Model.videoTrack.width }}×{{ mp4Model.videoTrack.height }}
          </p>
          <p v-else class="mt-1 font-mono text-sm text-rose-400">no AVC video track</p>
          <p class="text-xs text-slate-500">
            <template v-if="mp4Model.videoTrack">
              {{ mp4SliceSummary }} ·
              {{ mp4Model.videoTrack.samples.length.toLocaleString() }} total ·
              {{ mp4Model.durationSec.toFixed(2) }} s
            </template>
            <template v-else>the AVC decoder arrives in the next stages</template>
          </p>
        </div>
      </section>
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          An MP4 file is a tree of <span class="text-slate-200">boxes</span> (ISO BMFF): each is a
          4-character type, a size, and a payload — some containing others. The
          <span class="text-slate-200">moov</span> box holds the movie: tracks, their sample
          tables (which bytes of <span class="text-slate-200">mdat</span> belong to which
          sample, in what order, for how long), and the decoder configuration — for AVC video,
          the <span class="text-slate-200">avcC</span> record with the SPS and PPS. The step
          log walks the tree box by box, field by field; the sidebar's tree mirrors it and
          jumps to any box. Sample decoding (the AVC bitstream inside
          <span class="text-slate-200">mdat</span>) arrives in the next stages.
        </p>
      </section>
    </template>

    <template v-else-if="mkvModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">container</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🎬 {{ mkvModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            {{ mkvModel.docType === 'webm' ? 'WebM' : 'MKV' }} (EBML) · DocType
            {{ mkvModel.docType }} v{{ mkvModel.docTypeVersion }} ·
            {{ mkvModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">tracks</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ mkvModel.tracks.length }} track{{ mkvModel.tracks.length === 1 ? '' : 's' }}
          </p>
          <p class="text-xs text-slate-500">
            <template v-for="(t, i) in mkvModel.tracks" :key="t.trackNumber">
              <template v-if="i > 0"> · </template>
              {{ t.trackType }} ({{ t.codec.label }}),
              {{ t.samples.length }} samples
            </template>
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">video</p>
          <p v-if="mkvModel.tracks.some((t) => t.trackType === 'video' && t.width)" class="mt-1 font-mono text-sm text-emerald-300">
            {{ mkvModel.tracks.filter((t) => t.trackType === 'video').map((t) => `${t.width}×${t.height}`).join(' · ') }}
          </p>
          <p v-else class="mt-1 font-mono text-sm text-slate-500">no video track</p>
          <p class="text-xs text-slate-500">
            {{ mkvModel.tracks.filter((t) => t.trackType === 'video' && t.codec.supported).length }} of
            {{ mkvModel.tracks.filter((t) => t.trackType === 'video').length }} video tracks decodable
          </p>
        </div>
      </section>
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          A Matroska file is a tree of <span class="text-slate-200">EBML elements</span>: every
          element is a variable-length ID and a variable-length size (the marker bits are the
          length — a size vint of all ones means "unknown, runs to the parent's end"). The
          <span class="text-slate-200">Segment</span> holds the movie: the Info and Tracks
          describe the streams (each track's <span class="text-slate-200">CodecPrivate</span> is
          the codec's config record — for AVC it IS an avcC, for Opus an OpusHead), and the
          <span class="text-slate-200">Clusters</span> carry the media as timestamped Blocks.
          The step log walks the framing element by element, one step per Cluster — its blocks
          are the tracks' samples, listed in the sidebar and decodable per track.
        </p>
      </section>
    </template>

    <template v-else-if="mp3Model && mp3Stats">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🎵 {{ mp3Model.fileName }}</p>
          <p class="text-xs text-slate-500">
            {{ mp3Model.frames[0]?.header.version }} Layer III ·
            {{ mp3Model.frames[0]?.header.channelMode }} ·
            {{ mp3Model.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">stream</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ mp3Stats.seconds.toFixed(2) }} s
          </p>
          <p class="text-xs text-slate-500">
            {{ mp3Model.frames.length.toLocaleString() }} frames ·
            {{ mp3Stats.meanKbps.toFixed(0) }} kbps mean
            ({{ mp3Stats.vbr ? `${mp3Stats.minKbps}–${mp3Stats.maxKbps} VBR` : 'CBR' }}) ·
            {{ mp3Model.frames[0]?.header.sampleRateHz.toLocaleString() }} Hz
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">gapless (LAME tag)</p>
          <p v-if="mp3Model.gapless" class="mt-1 font-mono text-sm text-emerald-300">
            delay {{ mp3Model.gapless.delay }} · padding {{ mp3Model.gapless.padding }}
          </p>
          <p v-else class="mt-1 font-mono text-sm text-slate-400">no tag</p>
          <p class="text-xs text-slate-500">
            <template v-if="mp3Model.gapless">
              the audible range is samples {{ mp3Model.gapless.startSkip.toLocaleString() }}–{{
                mp3Model.gapless.endKeep.toLocaleString()
              }}
            </template>
            <template v-else>players cannot trim the encoder delay</template>
          </p>
        </div>
      </section>

      <section class="mt-3 rounded-xl border border-slate-800 bg-slate-900/40 p-4 text-xs leading-relaxed text-slate-400">
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          how MP3 decodes
        </h4>
        <p>
          Each frame carries a 4-byte header, side info for its granules (1–2 per frame,
          576 samples each), and a slice of a shared <em>bit reservoir</em> — a frame's main data
          may begin up to 511 bytes back, in bytes earlier frames left over. Scalefactors and
          Huffman codes in the main data are requantized into 576 MDCT lines per granule;
          mid/side and intensity stereo unmatrix the channels; each granule then runs the inverse
          MDCT (36-point long windows or three 12-point short windows per band), and the polyphase
          synthesis filterbank turns 32 subbands into PCM.
        </p>
        <p class="mt-1">
          The timeline walks every step of that pipeline: segment by segment in the sidebar,
          per-granule spectra in the Spectrum tab, and the reservoir's borrow/spend ledger in the
          Bit Reservoir tab.
        </p>
      </section>
    </template>

    <template v-else-if="gifModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🖼 {{ gifModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            GIF{{ gifModel.container.version }} — {{ gifModel.container.width }}×{{
              gifModel.container.height
            }}
            screen,
            {{ gifModel.container.frames.length }} frame{{
              gifModel.container.frames.length === 1 ? '' : 's'
            }},
            {{ gifModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">animation</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ gifModel.container.frames.reduce((n, f) => n + (f.gce?.delayCs ?? 0), 0) / 100 }}s
          </p>
          <p class="text-xs text-slate-500">
            loop:
            {{
              gifModel.container.loopCount === null
                ? 'none'
                : gifModel.container.loopCount === 0
                  ? 'forever'
                  : `${gifModel.container.loopCount}×`
            }}
            · frames decode on demand
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">decoded</p>
          <p class="mt-1 font-mono text-sm text-amber-300">
            {{ gifModel.frames.size }} / {{ gifModel.container.frames.length }} frames
          </p>
          <p class="text-xs text-slate-500">{{ gifModel.steps.length.toLocaleString() }} container steps</p>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          GIF compresses palette indices with LZW and animates by compositing frames onto the
          logical screen, honouring per-frame delays, transparency and disposal methods.
          Only the container parses on load — frames decode when you open them. The
          <span class="text-slate-200">Image</span> tab paints the composited screen
          progressively (interlace passes fill in visibly) and plays the animation with its
          real delays; the <span class="text-slate-200">LZW</span> tab walks the dictionary
          filling in and the code widths growing.
        </p>
      </section>
    </template>

    <!-- ============ 7z ============ -->
    <template v-else-if="sevenzModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">📦 {{ sevenzModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            7z {{ sevenzModel.info.versionMajor }}.{{
              sevenzModel.info.versionMinor
            }}
            — {{ sevenzModel.info.streams?.folders.length ?? 0 }} folder{{
              (sevenzModel.info.streams?.folders.length ?? 0) === 1 ? '' : 's'
            }}, {{ sevenzModel.info.files.length }} entr{{ sevenzModel.info.files.length === 1 ? 'y' : 'ies' }},
            {{ sevenzModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">compression</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ sevenzModel.info.streams?.folders.map((f) => f.coders.map((c) => sevenzMethodName(c.methodId)).join(' → ')).join(', ') ?? '—' }}
          </p>
          <p class="text-xs text-slate-500">
            {{
              (
                (sevenzModel.info.streams?.folders.reduce((n, f) => n + f.unpackSize, 0) ?? 0) /
                Math.max(1, sevenzModel.fileSize)
              ).toFixed(2)
            }}× — the end header is itself an LZMA stream
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">decoded</p>
          <p class="mt-1 font-mono text-sm text-amber-300">
            {{ sevenzModel.folders.size }} / {{ sevenzModel.info.streams?.folders.length ?? 0 }} folders
          </p>
          <p class="text-xs text-slate-500">{{ sevenzModel.steps.length.toLocaleString() }} container steps</p>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          7z compresses folders — whole concatenations of files — with a chain of coders
          (LZMA, LZMA2, Copy here), then slices the output back into files by size. The archive's
          file list lives in an end header that is itself compressed: its decode is the first
          thing on the timeline. Only the header parses on load; folders decode when opened.
          The <span class="text-slate-200">Model</span> tab shows the LZMA probability grids for
          the open folder, the <span class="text-slate-200">Files</span> tab lists the archive,
          and the <span class="text-slate-200">Blocks &amp; Codes</span> tab shows the coder
          chain sandwich.
        </p>
      </section>
    </template>

    <!-- ============ jpeg ============ -->
    <template v-else-if="jpegModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🖼 {{ jpegModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            JPEG baseline · {{ jpegModel.container.width }}×{{
              jpegModel.container.height
            }}
            · {{ jpegModel.container.components.length === 1 ? 'grayscale' : 'YCbCr' }}
            · {{ jpegModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">decoded</p>
          <p class="mt-1 font-mono text-sm text-amber-300">
            {{ jpegModel.scans.size }} / {{ jpegModel.container.scans.length }} scans
          </p>
          <p class="text-xs text-slate-500">{{ jpegModel.steps.length.toLocaleString() }} container steps</p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">compression</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{
              (
                (jpegModel.pixels ? jpegModel.pixels.length / 4 : 0) /
                Math.max(1, jpegModel.fileSize)
              ).toFixed(1)
            }}×
          </p>
          <p class="text-xs text-slate-500">
            lossy: DCT + quantization + Huffman — byte-exact reconstruction
          </p>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          JPEG cuts image data three ways: chroma subsampling, quantized DCT coefficients and
          Huffman coding of what remains{{ jpegModel.container.progressive ? ' — progressively: the scans below re-slice the coefficients by zigzag band (spectral selection) and bit precision (successive approximation), so the image sharpens scan by scan' : '' }}. The decode shown here is byte-exact with
          libjpeg/PIL — every IDCT rounding bit matches. The <span class="text-slate-200">Image</span> tab
          reconstructs the picture block by block with Y/Cb/Cr channel views (the chroma
          planes' true resolution shows the subsampling); the
          <span class="text-slate-200">DCT</span> tab walks the coefficients, the quantization
          tables and the zigzag order — where exactly the loss happens.
        </p>
      </section>
    </template>

    <!-- ============ brotli ============ -->
    <template v-else-if="brotliModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">📄 {{ brotliModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            Brotli (RFC 7932) · {{ brotliModel.fileSize.toLocaleString() }} bytes ·
            WBITS {{ brotliModel.result.windowBits }} ({{ (1 << brotliModel.result.windowBits).toLocaleString() }} B window)
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">meta-blocks</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ brotliModel.result.metablocks.length.toLocaleString() }}
          </p>
          <p class="text-xs text-slate-500">
            {{
              brotliModel.result.metablocks.filter((mb) => mb.isUncompressed).length
            }} uncompressed ·
            {{ brotliModel.result.metablocks.filter((mb) => mb.isMetadata).length }} metadata
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">output</p>
          <p class="mt-1 font-mono text-sm text-amber-300">
            {{ brotliModel.output.length.toLocaleString() }} bytes
          </p>
          <p class="text-xs text-slate-500">
            {{ brotliModel.steps.length.toLocaleString() }} steps ·
            {{
              (
                brotliModel.output.length / Math.max(1, brotliModel.fileSize)
              ).toFixed(1)
            }}× ratio
          </p>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          Brotli is DEFLATE's modern sibling with three big additions: the window carries a
          static 122&nbsp;KB dictionary of common words (with 121 prefix/omit/case transforms),
          every stream is cut into meta-blocks that each rebuild their Huffman trees, and the
          literal trees are context-modeled — the previous two output bytes pick which tree
          decodes the next literal. The decode shown here is byte-exact with the reference
          implementation. Pick a meta-block in the sidebar to inspect its Huffman tables and
          watch them build read-by-read in <span class="text-slate-200">Blocks &amp; Codes</span>,
          the <span class="text-slate-200">Contexts</span> tab shows the context maps and the
          distance ring, the <span class="text-slate-200">LZ77 window</span> the matches and
          dictionary words, and the bit stream (LSB-first, like DEFLATE) the insert-and-copy
          commands.
        </p>
      </section>
    </template>

    <!-- ============ webp ============ -->
    <template v-else-if="webpModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">image</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🖼️ {{ webpModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            {{ webpModel.lossy ? 'WebP lossy (VP8 keyframe)' : 'WebP lossless (VP8L)' }}{{
              webpModel.alphaPlane ? ' + ALPH alpha' : ''
            }} ·
            {{ webpModel.width }}×{{ webpModel.height }} ·
            {{ (webpModel.width * webpModel.height).toLocaleString() }} pixels ·
            {{ webpModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div v-if="!webpModel.lossy" class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">entropy coding</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ webpModel.groups.length }} prefix code group{{ webpModel.groups.length === 1 ? '' : 's' }}
          </p>
          <p class="text-xs text-slate-500">
            {{ webpModel.transforms.map((t) => t.type).join(' · ') || 'no transforms' }} ·
            color cache {{ webpModel.colorCacheBits ? `${1 << webpModel.colorCacheBits} entries` : 'off' }}
          </p>
        </div>
        <div v-else class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">prediction</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ webpModel.steps.filter((s) => s.type === 'vp8:mb').length.toLocaleString() }} macroblocks
          </p>
          <p class="text-xs text-slate-500">
            intra prediction + DCT residuals, deblocked in-loop —
            bit-exact with dwebp
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">decode</p>
          <p class="mt-1 font-mono text-sm text-amber-300">
            {{ webpModel.steps.length.toLocaleString() }} steps
          </p>
          <p class="text-xs text-slate-500">
            {{ webpModel.rows.length.toLocaleString() }} scanlines ·
            {{ (webpModel.width * webpModel.height * 4 / Math.max(1, webpModel.fileSize)).toFixed(1) }}× ratio
          </p>
        </div>
      </section>

      <section v-if="webpModel.error" class="rounded-xl border border-red-900 bg-red-950/50 p-4 text-sm text-red-300">
        {{ webpModel.error }}
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p v-if="webpModel.lossy" class="text-xs leading-relaxed text-slate-400">
          WebP lossy is a single <span class="text-slate-200">VP8 keyframe</span> — the intra path
          of the WebM video codec — wrapped in a RIFF container. Everything is decoded through a
          boolean arithmetic coder: the frame header (segmentation, loop-filter strength, the
          1056 token-probability updates), then per macroblock the prediction modes (16×16
          DC/vertical/horizontal/true-motion, or ten 4×4 directional modes picked from the
          neighbors' context), then the DCT coefficients as tokens through context-modeled
          probability trees — the Y2 Walsh–Hadamard path carries the luma DCs. Reconstruction
          predicts each block from its neighbors, adds the fixed-point IDCT of its residuals,
          and an in-loop deblocking filter smooths the block edges before the YUV→RGB
          conversion with "fancy" chroma upsampling. The decode is bit-exact with dwebp.
        </p>
        <p v-if="webpModel.lossy && webpModel.alphaPlane" class="mt-2 text-xs leading-relaxed text-slate-400">
          The transparency rides in an <span class="text-slate-200">ALPH chunk</span> — a second,
          whole VP8L-coded image that decodes before the VP8 data (file order), then composites
          onto the keyframe. The Image tab's <span class="text-slate-200">alpha view</span>
          renders it alone, grayscale.
        </p>
        <p v-else class="text-xs leading-relaxed text-slate-400">
          WebP lossless is DEFLATE's cousin tuned for pixels: the image goes through reversible
          transforms (predictors that leave only residuals, color decorrelation, or a palette with
          bundled indices) — read in one order, undone in reverse — and the residual pixels are then
          coded with spatially-variant prefix codes plus LZ77 copies whose distances are
          <em>two-dimensional</em> plane codes (up, up-left, up-right…) and a hash-based
          <span class="text-slate-200">color cache</span> of recently seen pixels. The bitstream is
          LSB-first like DEFLATE's; a group whose code has a single leaf reads that symbol with
          zero bits. The Image tab paints the final image row by row (all transforms are
          row-local), shows the pre-transform residual, and explains each pixel's prediction on
          hover. The decode is pixel-exact with libwebp (the cwebp/PIL reference).
        </p>
      </section>
    </template>

    <!-- ============ lz4 ============ -->
    <template v-else-if="lz4Model">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">format</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">📄 {{ lz4Model.fileName }}</p>
          <p class="text-xs text-slate-500">
            LZ4 frame format v1.6 · {{ lz4Model.frames.length }}
            frame{{ lz4Model.frames.length === 1 ? '' : 's' }} ·
            {{ lz4Model.blocks.length }} block{{ lz4Model.blocks.length === 1 ? '' : 's' }} ·
            {{ lz4Model.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">integrity</p>
          <p class="mt-1 font-mono text-sm text-emerald-300">
            {{ lz4Model.frames.filter((f) => f.contentChecksum?.ok).length }} content checks
          </p>
          <p class="text-xs text-slate-500">
            {{ lz4Model.blocks.filter((b) => b.checksumOk).length }} block checks ·
            header checksums {{ lz4Model.frames.every((f) => f.headerChecksumOk) ? '✓' : '✗' }}
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">output</p>
          <p class="mt-1 font-mono text-sm text-amber-300">
            {{ lz4Model.output.length.toLocaleString() }} bytes
          </p>
          <p class="text-xs text-slate-500">
            {{ lz4Model.steps.length.toLocaleString() }} steps ·
            {{ (lz4Model.output.length / Math.max(1, lz4Model.fileSize)).toFixed(1) }}× ratio
          </p>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          LZ4 trades ratio for speed: every command is one token byte — a literal-run length and a
          match length in two nibbles, extended by 255-bytes when needed — followed by the literals
          and a plain 16-bit offset. No Huffman, no entropy coding, no bit-level packing: the format
          is so literal you can read the commands off the bytes. Matches may overlap themselves
          (offset &lt; length repeats the pattern), and dependent frames (-BD) let matches cross
          block borders. The decode shown here is byte-exact with the reference implementation —
          every xxHash32 checksum verified. Watch the <span class="text-slate-200">LZ77 window</span>
          tab for the matches and the output tab for amber copy-written bytes.
        </p>
      </section>
    </template>

    <!-- ============ AVIF ============ -->
    <template v-else-if="avifModel">
      <section class="grid gap-3 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">file</p>
          <p class="mt-1 truncate font-mono text-sm text-sky-300">🖼 {{ avifModel.fileName }}</p>
          <p class="text-xs text-slate-500">
            AVIF · brand {{ avifModel.brand || '?' }} ·
            {{ avifModel.fileSize.toLocaleString() }} bytes
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">item graph</p>
          <p class="mt-1 font-mono text-sm text-slate-200">
            {{ avifModel.items.length }} item{{ avifModel.items.length === 1 ? '' : 's' }}
          </p>
          <p class="text-xs text-slate-500">
            primary #{{ avifModel.primaryItemId }}
            <template v-if="avifPrimary">
              · {{ avifItemTypeName(avifPrimary.itemType) }}
              <template v-if="avifItemDimensions(avifPrimary)">
                · {{ avifItemDimensions(avifPrimary)!.width }}×{{ avifItemDimensions(avifPrimary)!.height }}
              </template>
            </template>
          </p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">decoded item</p>
          <p v-if="fileStore.activeAvifItemModel" class="mt-1 font-mono text-sm text-emerald-300">
            item {{ fileStore.activeAvifItemId }} ·
            {{ fileStore.activeAvifItemModel.width }}×{{ fileStore.activeAvifItemModel.height }}
          </p>
          <p v-else-if="fileStore.activeAv1SampleModel" class="mt-1 font-mono text-sm text-emerald-300">
            frame {{ fileStore.activeAv1SampleIndex + 1 }} ·
            {{ fileStore.activeAv1SampleModel.width }}×{{ fileStore.activeAv1SampleModel.height }}
          </p>
          <p v-else class="mt-1 font-mono text-sm text-slate-400">not decoded</p>
          <p class="text-xs text-slate-500">
            {{ fileStore.timelineSteps.length.toLocaleString() }} steps in this scope
          </p>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">Items and properties</h3>
        <ul class="space-y-1 font-mono text-[11px] text-slate-300">
          <li v-for="item in avifModel.items" :key="item.id">
            #{{ item.id }} · {{ avifItemTypeName(item.itemType) }}
            <span v-if="item.primary" class="text-sky-300">· primary</span>
            <span v-if="item.hidden" class="text-slate-500">· hidden</span>
            <span class="text-slate-500">
              <template v-for="property in item.properties" :key="property.index">
                · {{ property.type }}{{ property.essential ? '!' : '' }}
              </template>
            </span>
          </li>
        </ul>
        <p v-if="avifModel.sequenceBrand" class="mt-2 text-xs text-sky-300">
          This file declares the avis image-sequence brand. The pict track opens as a
          frame-by-frame AV1 sequence; the Playback tab decodes a manual window.
        </p>
        <p v-if="fileStore.avifColorNote" class="mt-2 text-xs text-amber-300">
          {{ fileStore.avifColorNote }}
        </p>
      </section>

      <section
        v-if="avifMetadata.length"
        class="rounded-xl border border-slate-800 bg-slate-900/40 p-4"
        data-testid="avif-metadata"
      >
        <h3 class="mb-2 text-sm font-bold text-slate-200">Metadata</h3>
        <div v-for="entry in avifMetadata" :key="entry.item.id" class="mb-3 last:mb-0">
          <p class="text-[11px] uppercase tracking-wider text-slate-500">
            {{ entry.kind }} · item {{ entry.item.id }}
            <span v-if="entry.item.contentType" class="normal-case">· {{ entry.item.contentType }}</span>
          </p>
          <p v-if="entry.error" class="text-xs text-rose-300">{{ entry.error }}</p>
          <template v-else-if="entry.exif">
            <dl class="mt-1 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 font-mono text-[11px]">
              <template v-for="tag in entry.exif" :key="tag.tag">
                <dt class="text-slate-500">{{ tag.tag }}</dt>
                <dd class="text-slate-300">{{ tag.value }}</dd>
              </template>
            </dl>
            <p v-if="entry.exif.length === 0" class="text-xs text-slate-500">no common tags decoded</p>
          </template>
          <pre
            v-else-if="entry.text"
            class="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-slate-950/60 p-2 font-mono text-[10px] text-slate-300"
          >{{ entry.text }}</pre>
        </div>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          AVIF stores AV1 images as <span class="text-slate-200">items</span>, not movie tracks.
          The item table says where each coded payload lives, which properties describe it, and
          how derived images reference their inputs. Open the primary item to walk its AV1
          sequence header and frame decode; the item scope replaces the container steps, and the
          breadcrumb returns here. Alpha auxiliary still images and avis tracks decode as
          monochrome mattes and composite with the color picture; unsupported alpha forms are
          named rejections.
        </p>
      </section>
    </template>

    <!-- ============ gzip ============ -->
    <template v-else>
    <section class="grid gap-3 sm:grid-cols-3">
      <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <p class="text-[10px] uppercase tracking-wider text-slate-500">file</p>
        <p class="mt-1 font-mono text-lg text-sky-300">{{ fileStore.model?.fileName }}</p>
        <p class="text-xs text-slate-500">
          {{ fileStore.model?.fileSize.toLocaleString() }} compressed bytes
        </p>
      </div>
      <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <p class="text-[10px] uppercase tracking-wider text-slate-500">decoded output</p>
        <p class="mt-1 font-mono text-lg text-emerald-300">
          {{ fileStore.scopeOutput.length.toLocaleString() }}
        </p>
        <p class="text-xs text-slate-500">bytes across all members</p>
      </div>
      <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <p class="text-[10px] uppercase tracking-wider text-slate-500">decoder steps recorded</p>
        <p class="mt-1 font-mono text-lg text-amber-300">
          {{ fileStore.model?.steps.length.toLocaleString() }}
        </p>
        <p class="text-xs text-slate-500">use the timeline to walk them</p>
      </div>
    </section>

    <GzipHeaderCard
      v-for="member in gzipMembers"
      :key="member.index"
      :member="member"
    />

    <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <h3 class="mb-3 text-sm font-bold text-slate-200">All blocks</h3>
      <div class="overflow-x-auto">
        <table class="w-full min-w-lg font-mono text-xs">
          <thead class="text-slate-500">
            <tr>
              <th class="px-3 py-1.5 text-left font-semibold">member</th>
              <th class="px-3 py-1.5 text-left font-semibold">block</th>
              <th class="px-3 py-1.5 text-left font-semibold">type</th>
              <th class="px-3 py-1.5 text-left font-semibold">final</th>
              <th class="px-3 py-1.5 text-right font-semibold">bits</th>
              <th class="px-3 py-1.5 text-right font-semibold">literals</th>
              <th class="px-3 py-1.5 text-right font-semibold">matches</th>
              <th class="px-3 py-1.5 text-right font-semibold">output</th>
              <th class="px-3 py-1.5" />
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="block in gzipMembers.flatMap((m) => m.blocks)"
              :key="`${block.memberIndex}-${block.index}`"
              class="border-t border-slate-800/60 hover:bg-slate-900"
            >
              <td class="px-3 py-1 text-slate-500">{{ block.memberIndex }}</td>
              <td class="px-3 py-1 text-slate-300">{{ block.index }}</td>
              <td class="px-3 py-1 text-slate-300">{{ block.type }}</td>
              <td class="px-3 py-1 text-slate-500">{{ block.final ? 'yes' : 'no' }}</td>
              <td class="px-3 py-1 text-right text-slate-500">
                {{ block.bitStart }}–{{ block.bitEnd }}
              </td>
              <td class="px-3 py-1 text-right text-emerald-400">{{ block.stats.literals }}</td>
              <td class="px-3 py-1 text-right text-amber-400">{{ block.stats.matches }}</td>
              <td class="px-3 py-1 text-right text-sky-300">{{ block.stats.outputBytes }}</td>
              <td class="px-3 py-1 text-right">
                <button
                  type="button"
                  class="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700"
                  @click="jumpToBlock(block.memberIndex, block.index)"
                >
                  walk →
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
    </template>
  </div>
</template>
