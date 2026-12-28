<script setup lang="ts">
import { computed } from 'vue'

import type { VorbisPcmPacket } from '@/lib/vorbis/decode-pcm'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const packet = computed<VorbisPcmPacket | null>(() => {
  const block = viewStore.selectedBlock as VorbisPcmPacket | null
  if (block && 'kind' in block && block.kind === 'vorbisPacket') return block
  const seg = fileStore.activeVorbisScope
  if (!seg) return null
  const base = fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
    ? fileStore.scopeModel?.steps.length ?? 0
    : 0
  const at = timeline.current - base
  if (at < 0) return null
  if (at === 0) return seg.packets[0] ?? null // the segment intro
  return seg.packets.find((p) => at >= p.stepStart && at < p.stepEnd) ?? seg.packets[seg.packets.length - 1] ?? null
})

const stage = computed<'packet' | 'floor' | 'residue' | 'coupling' | 'synthesis' | 'idle'>(() => {
  const step = timeline.currentStep
  if (!step) return 'idle'
  if (step.type === 'vorbis:packet') return 'packet'
  if (step.type === 'vorbis:floor-read' || step.type === 'vorbis:floor') return 'floor'
  if (step.type === 'vorbis:residue') return 'residue'
  if (step.type === 'vorbis:coupling') return 'coupling'
  if (step.type === 'vorbis:synthesis') return 'synthesis'
  return 'idle'
})

const allResidueSteps = computed(() =>
  packet.value?.steps.filter((s) => s.type === 'vorbis:residue') ?? [],
)
const residueSteps = computed(() => allResidueSteps.value.slice(0, 400))
const couplingSteps = computed(() => packet.value?.steps.filter((s) => s.type === 'vorbis:coupling') ?? [])
const synthesis = computed(() => {
  const step = packet.value?.steps.find((s) => s.type === 'vorbis:synthesis')
  return step && step.type === 'vorbis:synthesis' ? step : null
})
</script>

<template>
  <div v-if="packet" data-testid="vorbis-packet-detail" class="space-y-3 p-4">
    <header class="rounded-xl border border-slate-800 bg-slate-900/50 p-3">
      <h3 class="text-sm font-bold text-slate-200">
        packet #{{ packet.audioIndex }} · mode {{ packet.mode }} ·
        {{ packet.blockSize }}-sample {{ packet.longBlock ? 'long' : 'short' }} block
      </h3>
      <p class="mt-1 text-[11px] text-slate-500">
        {{ packet.samplesPerChannel }} samples/channel ·
        {{ packet.steps.length.toLocaleString() }} decode steps ·
        sample offset {{ packet.sampleOffset.toLocaleString() }}
      </p>
    </header>

    <section class="min-h-[22rem] rounded-xl border border-slate-800 bg-slate-900/50 p-3">
      <h4 class="text-xs font-bold uppercase tracking-wide text-slate-400">
        {{ stage === 'idle' ? 'Packet anatomy' : stage }}
      </h4>

      <div v-if="stage === 'packet' || stage === 'idle'" class="mt-2 space-y-2 text-xs text-slate-300">
        <p>Mode {{ packet.mode }} selects the {{ packet.longBlock ? 'long' : 'short' }} block size and mapping {{ packet.mapping }}.</p>
        <p v-if="packet.longBlock" class="text-slate-400">
          Window flags: previous {{ packet.previousWindowFlag ? 'long' : 'short' }}, next {{ packet.nextWindowFlag ? 'long' : 'short' }}.
          The long window is narrowed at the flagged edges to lap with a short neighbor.
        </p>
        <p v-else class="text-slate-400">
          Short blocks always use the symmetric short window.
        </p>
        <p class="text-[11px] text-slate-500">
          The packet type and mode bits are the only header; floors, residues and synthesis follow.
        </p>
      </div>

      <div v-else-if="stage === 'floor'" class="mt-2 space-y-2">
        <div v-for="(floor, c) in packet.floors" :key="c" class="rounded border border-slate-800 p-2">
          <p class="text-xs font-semibold text-slate-300">
            channel {{ c }} · floor {{ floor.nonzero ? 'nonzero' : 'silent' }} ·
            multiplier {{ floor.nonzero ? floor.multiplier : '—' }}
          </p>
          <p v-if="floor.nonzero" class="mt-1 font-mono text-[10px] leading-relaxed text-slate-400">
            Y [{{ floor.yValues.slice(0, 24).map((v) => v & 0x7fff).join(', ') }}{{ floor.yValues.length > 24 ? ', …' : '' }}]
          </p>
          <p v-else class="mt-1 text-[11px] text-slate-500">
            The floor is zero, so this channel carries no residue unless coupling marks it active.
          </p>
        </div>
        <p class="text-[11px] text-slate-500">
          Floor Y values are wrapped differences around a line prediction; the curve is rendered from the final posts and the inverse-dB table.
        </p>
      </div>

      <div v-else-if="stage === 'residue'" class="mt-2">
        <div class="max-h-72 overflow-auto">
          <table class="w-full text-left font-mono text-[10px] text-slate-400">
            <thead class="sticky top-0 bg-slate-900 text-slate-500">
              <tr>
                <th class="pr-2">stage</th><th class="pr-2">pass</th><th class="pr-2">part</th>
                <th class="pr-2">class</th><th class="pr-2">book</th><th class="pr-2">entry</th>
                <th class="pr-2">code</th><th class="pr-2">ch</th><th class="pr-2">offset</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(step, i) in residueSteps" :key="i" class="border-t border-slate-800/60">
                <td class="pr-2">{{ step.type === 'vorbis:residue' ? step.stage : '' }}</td>
                <td class="pr-2">{{ step.type === 'vorbis:residue' ? step.pass ?? '—' : '' }}</td>
                <td class="pr-2">{{ step.type === 'vorbis:residue' ? step.partition ?? '—' : '' }}</td>
                <td class="pr-2">{{ step.type === 'vorbis:residue' ? step.classification ?? '—' : '' }}</td>
                <td class="pr-2">{{ step.type === 'vorbis:residue' ? step.book ?? '—' : '' }}</td>
                <td class="pr-2">{{ step.type === 'vorbis:residue' ? step.entry ?? '—' : '' }}</td>
                <td class="pr-2">{{ step.type === 'vorbis:residue' && step.codeLen ? (step.code ?? 0).toString(2).padStart(step.codeLen, '0') : '—' }}</td>
                <td class="pr-2">{{ step.type === 'vorbis:residue' ? step.channel ?? '—' : '' }}</td>
                <td class="pr-2">{{ step.type === 'vorbis:residue' ? step.offset ?? '—' : '' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="mt-2 text-[11px] text-slate-500">
          Class words are read first per pass; each partition then decodes one or more VQ vectors from its class's cascade book.
          <span v-if="allResidueSteps.length > residueSteps.length">
            Showing the first {{ residueSteps.length }} of {{ allResidueSteps.length.toLocaleString() }} residue steps.
          </span>
        </p>
      </div>

      <div v-else-if="stage === 'coupling'" class="mt-2 space-y-2">
        <div v-for="(step, i) in couplingSteps" :key="i" class="rounded border border-slate-800 p-2 text-xs text-slate-300">
          pair {{ step.type === 'vorbis:coupling' ? step.pairIndex : i }}: magnitude ch
          {{ step.type === 'vorbis:coupling' ? step.magnitudeChannel : '—' }} ↔ angle ch
          {{ step.type === 'vorbis:coupling' ? step.angleChannel : '—' }} ·
          bins {{ step.type === 'vorbis:coupling' ? step.binStart : 0 }}–{{ step.type === 'vorbis:coupling' ? step.binEnd : 0 }}
        </div>
        <p class="text-[11px] text-slate-500">
          Coupling is square-polar reconstruction in reverse order. It consumes no bits.
        </p>
      </div>

      <div v-else class="mt-2 space-y-2 text-xs text-slate-300">
        <p>Synthesis: {{ packet.samplesPerChannel }} samples/channel at {{ packet.spectra.length }} channel{{ packet.spectra.length === 1 ? '' : 's' }}.</p>
        <p class="text-slate-400">
          The residue is multiplied by the floor curve and transformed by the inverse MDCT. The packet's windowed right tail is lapped with the next packet.
        </p>
        <p class="font-mono text-[10px] text-slate-500">
          PCM bytes {{ synthesis?.outputStart ?? 0 }}–{{ (synthesis?.outputStart ?? 0) + packet.pcm.byteLength }} of the segment output ·
          {{ packet.pcm.byteLength.toLocaleString() }} bytes
        </p>
      </div>
    </section>
  </div>
  <div v-else class="p-4 text-xs text-slate-500">
    The timeline is on the container/setup steps. Move it into a packet to inspect its decode.
  </div>
</template>