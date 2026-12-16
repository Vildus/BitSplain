<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import type { Mp3FrameModel, Mp3SegmentModel } from '@/lib/mp3/mp3-model'
import { granuleProgressAt, granuleScfAt, type GranuleScf } from '@/lib/mp3/decode-state'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import Mp3HuffmanView from '@/components/Mp3HuffmanView.vue'

const props = defineProps<{ frame: Mp3FrameModel }>()

const fileStore = useFileStore()
const timeline = useTimelineStore()

const segment = computed(() => {
  const seg = fileStore.activeMp3Segment
  return seg?.frames.some((f) => f.index === props.frame.index) ? (seg as Mp3SegmentModel) : null
})

/** The stage the timeline is in — the view follows the decoder. */
type Stage = 'idle' | 'header' | 'reservoir' | 'side-info' | 'scf' | 'huffman' | 'granule' | 'stereo' | 'synthesis'
const stage = computed<Stage>(() => {
  const step = timeline.currentStep
  if (!step) return 'idle'
  switch (step.type) {
    case 'mp3:frame-header': return 'header'
    case 'mp3:reservoir': return 'reservoir'
    case 'mp3:side-info': return 'side-info'
    case 'mp3:scf': return 'scf'
    case 'mp3:huffman':
    case 'mp3:count1': return 'huffman'
    case 'mp3:granule': return 'granule'
    case 'mp3:stereo': return 'stereo'
    case 'mp3:synthesis': return 'synthesis'
    default: return 'idle'
  }
})

const stageLabel = computed(() => {
  switch (stage.value) {
    case 'header': return 'frame header'
    case 'reservoir': return 'bit reservoir'
    case 'side-info': return 'side info'
    case 'scf': return 'scalefactors'
    case 'huffman': return 'Huffman decode'
    case 'granule': return 'granule complete'
    case 'stereo': return 'stereo processing'
    case 'synthesis': return 'synthesis'
    default: return 'idle'
  }
})

/** The live granule decode state (shared with the Spectrum tab). */
const progress = computed(() => {
  const seg = segment.value
  if (!seg) return null
  return granuleProgressAt(seg, timeline.current - seg.stepStart)
})

/** The granule's scalefactor state (shared with the Spectrum floor). */
const scf = computed<GranuleScf | null>(() => {
  const seg = segment.value
  if (!seg) return null
  return granuleScfAt(seg, timeline.current - seg.stepStart)
})

/** The current step, for the stage views. */
const currentStep = computed(() => timeline.currentStep)

function jumpTo(step: number): void {
  timeline.pause()
  timeline.goTo(step)
}

/** Sparkline of a finished spectrum (24 log-scale columns). */
function sparkline(values: Float32Array | null): string {
  if (!values) return ''
  let max = 0
  for (let i = 0; i < values.length; i++) max = Math.max(max, Math.abs(values[i]!))
  if (max <= 0) return ''
  const cols = 24
  let out = ''
  for (let c = 0; c < cols; c++) {
    let m = 0
    const from = Math.floor((c * values.length) / cols)
    const to = Math.floor(((c + 1) * values.length) / cols)
    for (let i = from; i < to; i++) m = Math.max(m, Math.abs(values[i]!))
    const h = Math.round((Math.log10(1 + (m / max) * 9) / 1) * 4)
    out += '▁▂▃▄▅▆▇█'[Math.min(7, h)]!
  }
  return out
}

// ---- the progressive mini-spectrum canvas (huffman stage) ----
const miniRef = ref<HTMLCanvasElement | null>(null)
let miniFrame: number | null = null

function paintMini(): void {
  miniFrame = null
  const canvas = miniRef.value
  const p = progress.value
  if (!canvas || !p) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 260
  const cssH = canvas.clientHeight || 64
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)

  let max = 0
  for (let i = 0; i < p.lines; i++) max = Math.max(max, Math.abs(p.values[i]!))
  const barW = cssW / 576
  // Band shading (alternating).
  for (let b = 0; b + 1 < p.bands.length; b++) {
    if (b % 2 === 0) continue
    ctx.fillStyle = 'rgba(148, 163, 184, 0.07)'
    ctx.fillRect((p.bands[b]! / 576) * cssW, 0, ((p.bands[b + 1]! - p.bands[b]!) / 576) * cssW, cssH)
  }
  // Decoded lines.
  for (let i = 0; i < 576; i++) {
    const v = i < p.lines ? p.values[i]! : 0
    const x = i * barW
    if (v === 0) {
      ctx.fillStyle = 'rgba(51, 65, 85, 0.5)'
      ctx.fillRect(x, cssH - 1, Math.max(barW - 0.3, 0.5), 1)
      continue
    }
    const h = Math.max(1, (Math.log10(1 + (Math.abs(v) / Math.max(max, 1e-9)) * 9)) * (cssH - 4))
    ctx.fillStyle = i >= p.currentLine && i < p.currentLine + p.currentWidth
      ? '#fbbf24'
      : v > 0
        ? '#38bdf8'
        : '#f472b6'
    ctx.fillRect(x, cssH - 1 - h, Math.max(barW - 0.3, 0.5), h)
  }
}

function requestMiniPaint(): void {
  if (miniFrame !== null) return
  miniFrame = requestAnimationFrame(paintMini)
}

watch([progress, miniRef], requestMiniPaint)
watch(stage, requestMiniPaint)

// ---- the scalefactor staircase canvas (scf stage) ----
const scfRef = ref<HTMLCanvasElement | null>(null)
let scfFrame: number | null = null
const scfHoverBand = ref<number | null>(null)

/** The local palette order of the four groups (matches the spectrum). */
const GROUP_COLORS = ['#38bdf8', '#fbbf24', '#a78bfa', '#34d399']

function paintScf(): void {
  scfFrame = null
  const canvas = scfRef.value
  const s = scf.value
  if (!canvas || !s) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 260
  const cssH = canvas.clientHeight || 96
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)

  const nBands = Math.min(s.db.length, s.bands.length - 1)
  if (nBands <= 0) return

  // dB range: 0 (loudest band) at top, down to the quietest (≥ −60 dB).
  let dbMin = -15
  for (let b = 0; b < nBands; b++) if (Number.isFinite(s.db[b])) dbMin = Math.min(dbMin, s.db[b]!)
  dbMin = Math.max(dbMin, -60)
  const yOf = (db: number): number => 4 + ((0 - Math.max(db, dbMin)) / (0 - dbMin)) * (cssH - 10)

  // Grid: 6 dB lines.
  ctx.font = '9px monospace'
  ctx.fillStyle = 'rgba(100, 116, 139, 0.7)'
  ctx.textAlign = 'left'
  for (let db = 0; db > dbMin; db -= 6) {
    const y = yOf(db)
    ctx.strokeStyle = db === 0 ? 'rgba(148, 163, 184, 0.35)' : 'rgba(148, 163, 184, 0.12)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(cssW, y)
    ctx.stroke()
    if (db !== 0) ctx.fillText(`${db}`, 2, y - 2)
  }

  const currentGroup = currentStep.value?.type === 'mp3:scf' ? currentStep.value.group : -1

  // The staircase: one step per band, x aligned with the spectrum's line
  // axis (the same band edges the Spectrum tab shades).
  for (let b = 0; b < nBands; b++) {
    const g = s.groups.find((gr) => b >= gr.bandStart && b < gr.bandStart + gr.values.length)
    const from = (s.bands[b]! / 576) * cssW
    const to = (s.bands[b + 1]! / 576) * cssW
    if (!g || !g.read) {
      // Not read yet at this timeline position: a faint tick at the bottom.
      ctx.fillStyle = 'rgba(51, 65, 85, 0.5)'
      ctx.fillRect(from, cssH - 2, Math.max(to - from - 0.5, 0.75), 2)
      continue
    }
    const db = s.db[b]!
    const color = GROUP_COLORS[g.group % 4]!
    const y = yOf(Number.isFinite(db) ? db : dbMin)
    const h = cssH - 4 - y
    if (g.reused) {
      // scfsi reuse: dimmed + hatched — these bands were free.
      ctx.fillStyle = `${color}33`
      ctx.fillRect(from, y, to - from, h)
      ctx.save()
      ctx.beginPath()
      ctx.rect(from, y, to - from, h)
      ctx.clip()
      ctx.strokeStyle = `${color}66`
      ctx.lineWidth = 1
      for (let x = from - h; x < to; x += 5) {
        ctx.beginPath()
        ctx.moveTo(x, cssH - 4)
        ctx.lineTo(x + h, y)
        ctx.stroke()
      }
      ctx.restore()
    } else {
      ctx.fillStyle = g.group === currentGroup ? '#fbbf24' : `${color}bb`
      ctx.fillRect(from, y, to - from, h)
    }
  }

  // The hovered band's guide.
  const hover = scfHoverBand.value
  if (hover !== null && hover < nBands) {
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.5)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo((s.bands[hover]! / 576) * cssW, 0)
    ctx.lineTo((s.bands[hover]! / 576) * cssW, cssH)
    ctx.stroke()
  }
}

function requestScfPaint(): void {
  if (scfFrame !== null) return
  scfFrame = requestAnimationFrame(paintScf)
}

watch([scf, scfRef, scfHoverBand, stage], requestScfPaint)

/** Hover readout: band number, raw value, dB, frequency span. */
const scfHoverInfo = computed(() => {
  const s = scf.value
  const b = scfHoverBand.value
  if (!s || b === null || b >= s.db.length) return null
  const g = s.groups.find((gr) => b >= gr.bandStart && b < gr.bandStart + gr.values.length)
  const rate = segment.value?.sampleRateHz || 44100
  const hzFrom = (s.bands[b]! / 576) * (rate / 2)
  const hzTo = ((s.bands[b + 1] ?? 576) / 576) * (rate / 2)
  return {
    band: b,
    value: g ? g.values[b - g.bandStart] : null,
    db: Number.isFinite(s.db[b]) ? s.db[b]!.toFixed(1) : '−∞',
    hz: `${hzFrom.toFixed(0)}–${hzTo.toFixed(0)} Hz`,
    group: g?.group,
    read: g?.read ?? false,
  }
})

function onScfPointerMove(event: PointerEvent): void {
  const canvas = scfRef.value
  const s = scf.value
  if (!canvas || !s) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  const line = (x / rect.width) * 576
  let band = 0
  while (band + 1 < s.bands.length && s.bands[band + 1]! <= line) band++
  scfHoverBand.value = band
}
</script>

<template>
  <div data-testid="mp3-frame-detail" class="space-y-2 text-xs">
    <header class="flex items-baseline justify-between">
      <h4 class="text-sm font-bold text-slate-200">frame #{{ frame.index }}</h4>
      <span class="font-mono text-[10px] text-slate-500">
        bytes {{ frame.byteStart.toLocaleString() }}–{{ frame.byteEnd.toLocaleString() }} ·
        {{ frame.stepEnd - frame.stepStart }} steps
      </span>
    </header>

    <!-- Static frame facts (always visible, compact). -->
    <dl class="grid grid-cols-3 gap-x-3 gap-y-1 rounded-lg border border-slate-800 bg-slate-900/60 p-2 font-mono text-[10px]">
      <dt class="text-slate-500">{{ frame.header.version }} III</dt>
      <dd class="text-slate-300">{{ frame.header.bitrateKbps }} kbps</dd>
      <dd class="text-slate-300">{{ frame.header.sampleRateHz.toLocaleString() }} Hz</dd>
      <dt class="col-span-2 text-slate-500">
        {{ frame.header.channelMode }}<template v-if="frame.header.msStereo"> +MS</template><template v-if="frame.header.intensityStereo"> +intensity</template>
      </dt>
      <dd class="text-slate-300">mdb {{ frame.mainDataBegin }} B</dd>
    </dl>

    <p v-if="frame.error" class="rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
      {{ frame.error }}
    </p>

    <!-- What a granule is — the vocabulary every stage below needs. -->
    <p class="rounded-lg border border-slate-800 bg-slate-900/40 p-2 text-[10px] leading-relaxed text-slate-400">
      A <span class="font-semibold text-slate-300">granule</span> is the decoder's unit of work:
      <span class="font-mono">576</span> spectral lines covering half a second's worth of
      frequency bins (≈13 ms of audio). An MPEG-1 frame carries two granules per channel; each
      decodes in the stages below — side info → scalefactors → Huffman → requantized spectrum.
    </p>

    <!-- The stage view: whatever the timeline is decoding right now. -->
    <div data-testid="mp3-stage-view" class="space-y-2">
      <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        decoding now — <span class="text-sky-400">{{ stageLabel }}</span>
      </p>

      <!-- Frame header -->
      <template v-if="stage === 'header' && currentStep?.type === 'mp3:frame-header'">
        <dl class="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-sky-900 bg-sky-950/40 p-2 font-mono text-[10px]">
          <dt class="text-slate-500">version / layer</dt>
          <dd class="text-slate-300">{{ currentStep.version }} / III</dd>
          <dt class="text-slate-500">bitrate · rate</dt>
          <dd class="text-slate-300">{{ currentStep.bitrateKbps }} kbps · {{ currentStep.sampleRateHz.toLocaleString() }} Hz</dd>
          <dt class="text-slate-500">mode</dt>
          <dd class="text-slate-300">{{ currentStep.channelMode }}{{ currentStep.msStereo ? ' + MS' : '' }}{{ currentStep.intensityStereo ? ' + intensity' : '' }}</dd>
          <dt class="text-slate-500">size</dt>
          <dd class="text-slate-300">{{ currentStep.frameBytes }} B{{ currentStep.padding ? ' (padded)' : '' }}</dd>
        </dl>
        <p class="text-[10px] text-slate-500">
          32 bits of sync + parameters. The padding bit borrows one extra byte when the fixed
          frame size rounds down — that slack is the bit reservoir's raw material.
        </p>
      </template>

      <!-- Bit reservoir -->
      <template v-else-if="stage === 'reservoir' && currentStep?.type === 'mp3:reservoir'">
        <dl class="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-teal-900 bg-teal-950/30 p-2 font-mono text-[10px]">
          <dt class="text-slate-500">main_data_begin</dt>
          <dd class="text-slate-300">{{ currentStep.mainDataBegin }} B back</dd>
          <dt class="text-slate-500">from reservoir</dt>
          <dd class="text-slate-300">{{ currentStep.bytesFromReservoir }} B</dd>
          <dt class="text-slate-500">earliest source</dt>
          <dd class="text-slate-300">
            <template v-if="currentStep.oldestReservoirFrame < currentStep.frameIndex">frame #{{ currentStep.oldestReservoirFrame }}</template>
            <template v-else>this frame</template>
          </dd>
        </dl>
        <p class="text-[10px] text-slate-500">
          This frame's main data starts {{ currentStep.mainDataBegin }} bytes before the frame —
          in bytes earlier frames left unspent. The Bit Reservoir tab shows the whole ledger.
        </p>
      </template>

      <!-- Side info -->
      <template v-else-if="stage === 'side-info' && currentStep?.type === 'mp3:side-info'">
        <dl class="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-sky-900 bg-sky-950/40 p-2 font-mono text-[10px]">
          <dt class="text-slate-500">part2_3_length</dt>
          <dd class="text-slate-300">{{ currentStep.part23Length }} bits</dd>
          <dt class="text-slate-500">big_values</dt>
          <dd class="text-slate-300">{{ currentStep.bigValues }} pairs</dd>
          <dt class="text-slate-500">global_gain</dt>
          <dd class="text-slate-300">{{ currentStep.globalGain }}</dd>
          <dt class="text-slate-500">scalefac_compress</dt>
          <dd class="text-slate-300">{{ currentStep.scalefacCompress }}</dd>
          <dt class="text-slate-500">tables (regions)</dt>
          <dd class="text-slate-300">{{ currentStep.tableSelect.join(', ') }}</dd>
          <dt class="text-slate-500">region0/1 counts</dt>
          <dd class="text-slate-300">{{ currentStep.region0Count }}, {{ currentStep.region1Count }}</dd>
          <template v-if="currentStep.windowSwitching">
            <dt class="text-slate-500">block type</dt>
            <dd class="text-slate-300">{{ ['?', 'start', '3 short', 'end'][currentStep.blockType] ?? currentStep.blockType }}{{ currentStep.mixedBlock ? ' (mixed)' : '' }}</dd>
            <dt class="text-slate-500">subblock gain</dt>
            <dd class="text-slate-300">{{ currentStep.subblockGain.join(', ') }}</dd>
          </template>
          <template v-if="currentStep.scfsi">
            <dt class="text-slate-500">scfsi</dt>
            <dd class="text-slate-300">0b{{ currentStep.scfsi.toString(2).padStart(4, '0') }}</dd>
          </template>
        </dl>
        <p class="text-[10px] text-slate-500">
          Per granule-channel: how many bits the Huffman data may use (part2_3_length), which of
          the 32 codebooks decode each of the three big-value regions, and the global gain that
          scales everything. scfsi marks scalefactor groups reused from granule 0.
        </p>
      </template>

      <!-- Scalefactors -->
      <template v-else-if="stage === 'scf' && currentStep?.type === 'mp3:scf'">
        <div class="rounded-lg border border-amber-900 bg-amber-950/20 p-2">
          <p class="font-mono text-[10px] text-slate-300">
            granule {{ currentStep.granule }} · ch {{ currentStep.channel }} · group {{ currentStep.group }}
            (bands {{ currentStep.bandStart }}–{{ currentStep.bandStart + currentStep.values.length - 1 }})
            <template v-if="currentStep.reused"> — reused from granule 0 via scfsi (no bits read)</template>
            <template v-else-if="currentStep.bits > 0"> — {{ currentStep.values.length }} × {{ currentStep.bits }}-bit reads</template>
            <template v-else> — slen 0, all values implicit zeros</template>
          </p>
          <p v-if="!currentStep.reused" class="mt-1 font-mono text-[11px] text-amber-300">
            {{ currentStep.values.join(', ') }}
          </p>
        </div>

        <!-- The staircase: each band's quantizer gain in dB, building
             group by group as the timeline reads them. -->
        <canvas
          ref="scfRef"
          data-testid="mp3-scf-staircase"
          class="h-24 w-full cursor-crosshair rounded border border-slate-800 bg-slate-950"
          @pointermove="onScfPointerMove"
          @pointerleave="scfHoverBand = null"
        />
        <div class="flex items-center justify-between font-mono text-[10px] text-slate-500">
          <span v-if="scfHoverInfo">
            band {{ scfHoverInfo.band }} · value {{ scfHoverInfo.value }} ·
            {{ scfHoverInfo.db }} dB · {{ scfHoverInfo.hz }}
            <template v-if="scfHoverInfo.read === false"> · not read yet</template>
          </span>
          <span v-else>hover a band for its scalefactor — 0 dB = the granule's loudest band</span>
          <span v-if="scf">global_gain {{ scf.gains.globalGain }} · step {{ scf.gains.scalefacScale ? '3.01' : '1.5' }} dB</span>
        </div>
        <p class="text-[10px] text-slate-500">
          A <span class="font-semibold text-slate-300">scalefactor</span> is a per-band volume knob: MP3
          groups the 576 lines into ~21 bands and stores one small integer for each, read here group by
          group. Every line in a band is multiplied by its factor (each unit ≈
          {{ scf?.gains.scalefacScale ? '3' : '1.5' }} dB) on top of the frame-wide
          <span class="font-mono">global_gain</span> — the coarse shape of the spectrum, with the Huffman
          codes carrying the fine detail inside each band. Hatched groups were free: their values were
          reused from granule 0 (scfsi).
        </p>
      </template>

      <!-- Huffman / count1: the codebook walk -->
      <template v-else-if="stage === 'huffman' && (currentStep?.type === 'mp3:huffman' || currentStep?.type === 'mp3:count1')">
        <Mp3HuffmanView :step="currentStep" />
        <div class="space-y-1">
          <canvas
            ref="miniRef"
            data-testid="mp3-mini-spectrum"
            class="h-16 w-full rounded border border-slate-800 bg-slate-950"
          />
          <p class="font-mono text-[10px] text-slate-500">
            spectrum so far: {{ progress?.lines ?? 0 }}/576 lines
            <template v-if="progress && progress.band >= 0 && progress.bands.length > 1">
              · band {{ progress.band }} (lines {{ progress.bands[progress.band] }}–{{ progress.bands[progress.band + 1] ?? 576 }})
            </template>
            — amber = the pair/quad just decoded
          </p>
        </div>
      </template>

      <!-- Granule complete -->
      <template v-else-if="stage === 'granule' && currentStep?.type === 'mp3:granule'">
        <div class="rounded-lg border border-emerald-900 bg-emerald-950/20 p-2 font-mono text-[10px] text-slate-300">
          granule {{ currentStep.granule }} · ch {{ currentStep.channel }} —
          {{ currentStep.bigValuePairs }} big-value pairs, {{ currentStep.count1Quads }} count1 quads,
          {{ currentStep.rzero }} zero lines
        </div>
        <p v-for="(perChannel, gi) in frame.spectra" :key="gi">
          <span
            v-for="(index, ci) in perChannel"
            :key="ci"
            class="block truncate font-mono text-[10px] text-sky-400"
          >
            g{{ gi }} ch{{ ci }} {{ sparkline(segment?.spectra[index]?.values ?? null) || '(all zero)' }}
          </span>
        </p>
      </template>

      <!-- Stereo -->
      <template v-else-if="stage === 'stereo' && currentStep?.type === 'mp3:stereo'">
        <div class="rounded-lg border border-fuchsia-900 bg-fuchsia-950/20 p-2 text-[10px] text-slate-300">
          <template v-if="currentStep.mode === 'mid/side'">
            <span class="font-semibold">mid/side:</span> L ← (M+S), R ← (M−S) — the two requantized
            channels were coded as an average and a difference; this unmatrixes them.
          </template>
          <template v-else>
            <span class="font-semibold">intensity stereo:</span> above band {{ currentStep.topBand }}
            the side channel carries no data — the right channel is rebuilt from the left by
            per-band panning coefficients.
          </template>
        </div>
      </template>

      <!-- Synthesis -->
      <template v-else-if="stage === 'synthesis' && currentStep?.type === 'mp3:synthesis'">
        <div class="rounded-lg border border-emerald-900 bg-emerald-950/20 p-2 font-mono text-[10px] text-slate-300">
          {{ currentStep.samplesPerChannel }} samples per channel · output bytes
          {{ currentStep.outputStart }}–{{ currentStep.outputStart + currentStep.pcm.byteLength }}
        </div>
        <p class="text-[10px] text-slate-500">
          The granule's 576 lines ran the inverse MDCT (36-point long windows, or three 12-point
          short windows per band), and the polyphase filterbank turned the 32 subbands into the
          PCM samples just written — hear them in the Audio tab.
        </p>
      </template>

      <!-- Idle / container steps: the frame's granules as a summary. -->
      <template v-else>
        <p class="text-[10px] text-slate-500">
          Scrub the timeline into this frame to watch its decode — or click a granule:
        </p>
        <button
          v-for="(perChannel, gi) in frame.spectra"
          :key="gi"
          type="button"
          class="block w-full rounded-lg border border-slate-800 bg-slate-900/60 p-2 text-left transition-colors hover:brightness-125"
          @click="jumpTo(frame.stepStart)"
        >
          <span class="flex items-center justify-between font-mono text-[10px] text-slate-400">
            <span>granule {{ gi }}</span>
            <span>{{ perChannel.length }} ch</span>
          </span>
          <span
            v-for="(index, ci) in perChannel"
            :key="ci"
            class="mt-0.5 block truncate font-mono text-[10px] text-sky-400"
          >
            ch{{ ci }} {{ sparkline(segment?.spectra[index]?.values ?? null) || '(all zero)' }}
          </span>
        </button>
      </template>
    </div>
  </div>
</template>
