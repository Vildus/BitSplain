<script setup lang="ts">
import { stepDescription } from '@/lib/step-description'
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type { CeltEcStep, SilkEcStep } from '@/lib/steps'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const scope = computed(() => {
  const s = fileStore.activeOpusScope
  return fileStore.scopeKind === 'opus' ? s : null
})

/** The EC step at (or before) the cursor — the state to show. */
const step = computed<CeltEcStep | SilkEcStep | null>(() => {
  const s = scope.value
  if (!s) return null
  const idx = Math.min(timeline.current, s.steps.length - 1)
  for (let i = idx; i >= 0; i--) {
    const st = s.steps[i]!
    if (st.type === 'celt:ec' || st.type === 'silk:ec') return st
  }
  return null
})

const METHOD_NAMES: Record<string, string> = {
  bit: 'context-coded bit',
  icdf: 'icdf symbol',
  uint: 'uniform integer',
  'raw-bits': 'raw bits',
  range: 'range symbol',
  laplace: 'Laplace delta',
}

const methodLabel = computed(() => (step.value ? METHOD_NAMES[step.value.method] ?? step.value.method : ''))

/** The packet this step belongs to — for the frame layout's bounds. */
const frame = computed(() => {
  const s = step.value
  const m = fileStore.model
  if (!s || m?.kind !== 'opus') return null
  // The steps carry the audio-packet POSITION (Ogg index − 2).
  const packet = m.container.audioPackets[s.packetIndex]
  if (!packet) return null
  return { start: packet.start, end: packet.end }
})

/** The frame-layout strip: where the anchor sits in the two read
 *  directions — with the regions at their ACTUAL sizes. The range
 *  coder consumes from the FRONT (irregularly — only on
 *  renormalization); raw bits are packed from the END, backwards.
 *  Both regions grow toward each other; the gap between them is the
 *  untouched byte budget (the encoder guarantees they never collide). */
const layout = computed(() => {
  const s = step.value
  const f = frame.value
  if (!s || !f) return null
  const anchor = Math.floor(s.bitStart / 8)
  // Raw-bit steps anchor near the frame's end; range steps near the front.
  const fromEnd = s.method === 'raw-bits'
  const positionPct = fromEnd
    ? 100 - Math.max(0, ((f.end - anchor) / (f.end - f.start)) * 100)
    : Math.min(100, ((anchor - f.start) / (f.end - f.start)) * 100)

  // The two real boundaries: walk the packet's EC steps up to the
  // cursor. The FRONT pointer is the latest range-coded anchor end;
  // the raw region's left edge is the minimum raw-bits anchor start
  // (each raw-bits step anchors exactly the bytes its bits live in).
  const steps = scope.value?.steps ?? []
  const idx = steps.indexOf(s)
  let front = f.start
  let back = f.end
  for (let i = 0; i <= idx; i++) {
    const st = steps[i]
    if (!st) continue
    if (st.type !== 'celt:ec' && st.type !== 'silk:ec') continue
    if (st.packetIndex !== s.packetIndex) continue
    if (st.method === 'raw-bits') {
      back = Math.min(back, Math.floor(st.bitStart / 8))
    } else {
      front = Math.max(front, Math.ceil(st.bitEnd / 8))
    }
  }
  const frameBytes = f.end - f.start
  const clamp = (v: number): number => Math.max(0, Math.min(100, v))
  return {
    anchorPct: clamp(positionPct),
    fromEnd,
    anchor,
    frameBytes,
    byteInFrame: fromEnd ? f.end - anchor : anchor - f.start,
    // The actual regions.
    frontPct: clamp(((front - f.start) / frameBytes) * 100),
    backPct: clamp(((f.end - back) / frameBytes) * 100),
    frontBytes: front - f.start,
    backBytes: f.end - back,
    gapBytes: Math.max(0, back - front),
  }
})

/** The probability of what was decoded, as a fraction and a percentage. */
const probability = computed(() => {
  const s = step.value
  if (!s) return null
  if (s.ft !== undefined && s.fl !== undefined && s.fh !== undefined) {
    const w = s.fh - s.fl
    return {
      fraction: s.method === 'bit' ? `1/2^${s.logp} (${s.logp !== undefined ? 1 << s.logp : s.ft})` : `${w}/${s.ft}`,
      pct: (w / s.ft) * 100,
    }
  }
  return null
})

/** The interval bar geometry: [0, ft) with fl..fh highlighted and the
 *  slot marked — "slot 5 of 31" made visible. */
const interval = computed(() => {
  const s = step.value
  if (!s || s.ft === undefined || s.ft <= 1) return null
  const fl = s.fl ?? 0
  const fh = s.fh ?? s.ft
  return {
    flPct: (fl / s.ft) * 100,
    widthPct: Math.max(0.4, ((fh - fl) / s.ft) * 100),
    slotPct: s.slot !== undefined ? (s.slot / s.ft) * 100 : null,
    share: ((fh - fl) / s.ft) * 100,
  }
})

</script>

<template>
  <div data-testid="ec-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <template v-if="scope && step">
      <header class="flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <h3 class="text-sm font-bold text-slate-200">
          Entropy decoder
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            the range coder's state at the current step
          </span>
        </h3>
        <span class="font-mono text-[11px] text-slate-400">
          {{ methodLabel }} · {{ step.context }}
        </span>
      </header>

      <!-- The frame layout: two read directions, by design. -->
      <section v-if="layout" class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3" data-testid="ec-layout">
        <h4 class="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          <span>the frame's two read directions</span>
          <span class="font-mono text-[10px] font-normal normal-case text-slate-500" data-testid="ec-layout-readout">
            {{ layout.fromEnd ? `raw bits — packed from the END, byte ${layout.byteInFrame} from the right` : `range coder — consuming from the FRONT, byte ${layout.byteInFrame}` }}
            of {{ layout.frameBytes }} ·
            range {{ layout.frontBytes }} B · raw {{ layout.backBytes }} B · {{ layout.gapBytes }} B untouched
          </span>
        </h4>
        <div class="relative h-9">
          <!-- The ACTUAL regions: range data grows from the left as far
               as the coder has renormalized; raw bits from the right
               as far as they have accumulated. The gap between them is
               the untouched byte budget — it shrinks as the decode
               proceeds (the two never collide, by encoder guarantee). -->
          <div
            class="absolute inset-y-2 left-0 rounded-l-lg bg-sky-950/60"
            :style="{ width: `${layout.frontPct}%` }"
          />
          <div
            class="absolute inset-y-2 right-0 rounded-r-lg bg-purple-950/60"
            :style="{ width: `${layout.backPct}%` }"
          />
          <!-- The gap (the remaining budget) — dashed until touched. -->
          <div
            class="absolute inset-y-2 border-x border-dashed border-slate-600"
            :style="{ left: `${layout.frontPct}%`, right: `${layout.backPct}%` }"
          />
          <span class="absolute left-2 top-1/2 -translate-y-1/2 text-[9px] font-semibold text-sky-400">range data →</span>
          <span class="absolute right-2 top-1/2 -translate-y-1/2 text-[9px] font-semibold text-purple-300">← raw bits</span>
          <!-- The anchor: where this decision read from. -->
          <div
            class="absolute top-0 h-full w-0.5 bg-amber-400"
            :style="{ left: `${layout.anchorPct}%` }"
            :title="`the anchor: file byte ${layout.anchor}`"
          />
          <span
            class="absolute -top-0.5 -translate-x-1/2 font-mono text-[9px] text-amber-400"
            :style="{ left: `${layout.anchorPct}%` }"
          >▼</span>
        </div>
        <p class="mt-1.5 text-[10px] leading-relaxed text-slate-500">
          One range decoder, two directions: the <em>sky</em> region grows from the front as the
          coder <em>renormalizes</em> (bursts of 0, 0, 1, 2 bytes are normal); the <em>purple</em>
          region grows from the end as raw bits accumulate (fine energy, the low bits of large
          PVQ codewords). The dashed gap is the untouched budget — it shrinks as the decode
          proceeds, and the anchor hops front ↔ back between the two regions by design.
        </p>
      </section>

      <!-- The probability of what was decoded — always rendered
           (deactivated without interval data, so nothing shifts). -->
      <section
        class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3"
        :class="probability ? '' : 'opacity-40'"
        data-testid="ec-probability"
      >
        <h4 class="mb-1 flex items-baseline justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          <span>the probability of this decision</span>
          <span v-if="probability" class="font-mono text-[11px] font-bold normal-case text-emerald-300">
            P = {{ probability.fraction }} =
            {{ probability.pct < 0.1 ? '<0.1' : probability.pct.toFixed(1) }}%
          </span>
          <span v-else class="font-mono text-[11px] normal-case text-slate-500">
            raw bits — no probability (each bit is fixed ½)
          </span>
        </h4>
      </section>

      <!-- The decision's probability interval — always rendered
           (deactivated without interval data, so nothing shifts). -->
      <section
        class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3"
        :class="interval ? '' : 'opacity-40'"
      >
        <h4 class="mb-2 flex items-baseline justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          <span>the decision's interval — where the window landed</span>
          <span v-if="interval" class="font-mono normal-case">
            [{{ step.fl }}, {{ step.fh }}) of {{ step.ft }} —
            {{ interval.share < 0.1 ? '<0.1' : interval.share.toFixed(1) }}% of the range
          </span>
          <span v-else class="font-mono text-[10px] normal-case text-slate-500">
            raw bits — no interval (not a range-coded decision)
          </span>
        </h4>
        <!-- The bar itself stays rendered on raw-bit steps (empty,
             dimmed) — its disappearance would shift everything below. -->
        <div class="relative h-8" data-testid="ec-interval">
          <template v-if="interval">
            <!-- The full range [0, ft). -->
            <div class="absolute inset-x-0 top-3 h-2 rounded bg-slate-800" />
            <!-- The symbol's interval. -->
            <div
              class="absolute top-3 h-2 rounded bg-sky-500"
              :style="{ left: `${interval.flPct}%`, width: `${interval.widthPct}%` }"
            />
            <!-- The window's slot. -->
            <div
              v-if="interval.slotPct !== null"
              class="absolute top-1 h-6 w-0.5 bg-amber-400"
              :style="{ left: `${interval.slotPct}%` }"
              :title="`the window landed at slot ${step.slot}`"
            />
            <!-- The cutoffs: symbols before this one were ruled out. -->
            <span class="absolute left-0 top-0 font-mono text-[9px] text-slate-500">0</span>
            <span class="absolute right-0 top-0 font-mono text-[9px] text-slate-500">{{ step.ft }}</span>
            <span
              v-if="interval.slotPct !== null"
              class="absolute top-6 -translate-x-1/2 font-mono text-[9px] text-amber-400"
              :style="{ left: `${interval.slotPct}%` }"
            >
              slot {{ step.slot }}
            </span>
            <span
              class="absolute top-6 -translate-x-1/2 font-mono text-[9px] text-sky-400"
              :style="{ left: `${interval.flPct + interval.widthPct / 2}%` }"
            >
              → {{ step.value }}
            </span>
          </template>
        </div>
        <p class="mt-2 text-[11px] leading-relaxed text-slate-400">
          {{ stepDescription(step) }}
        </p>
      </section>

      <!-- The decoder's arithmetic state. -->
      <section class="grid shrink-0 gap-2 sm:grid-cols-3">
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">range (rng)</p>
          <p class="mt-1 font-mono text-sm text-sky-300" data-testid="ec-rng">
            {{ step.rng.toLocaleString() }}
          </p>
          <p class="text-[10px] text-slate-600">2<sup>{{ Math.log2(step.rng).toFixed(1) }}</sup> — narrows with every symbol</p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">result</p>
          <p class="mt-1 font-mono text-sm text-emerald-300" data-testid="ec-value">
            {{ step.value }}
          </p>
          <p class="text-[10px] text-slate-600">{{ step.context }}</p>
        </div>
        <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">bytes consumed</p>
          <p class="mt-1 font-mono text-sm text-slate-300">
            {{ step.renormBytes ?? 0 }}
          </p>
          <p class="text-[10px] text-slate-600">
            {{ (step.renormBytes ?? 0) === 0 ? 'no renormalization — nothing pulled' : 'renormalized into the window' }}
          </p>
        </div>
      </section>

      <!-- What this decision MEANS — the caller's semantics. At the
           BOTTOM on purpose: its height varies (the alphabet table
           appears only for symbol decisions), so nothing above it
           ever shifts. -->
      <section
        class="shrink-0 rounded-xl border p-3"
        :class="step.meaning ? 'border-emerald-900/50 bg-emerald-950/20' : 'border-slate-800 bg-slate-900/40 opacity-40'"
        data-testid="ec-meaning"
      >
        <h4 class="mb-2 text-[10px] font-semibold uppercase tracking-wider" :class="step.meaning ? 'text-emerald-400' : 'text-slate-500'">
          what it means
        </h4>
        <template v-if="step.meaning">
          <p class="text-xs leading-relaxed text-emerald-100">
            {{ step.meaning.label }}
            <span v-if="step.meaning.destination" class="text-emerald-400/70">
              — feeds {{ step.meaning.destination }}
            </span>
          </p>
          <!-- The alphabet table: what each symbol COULD have been. -->
          <div
            v-if="step.meaning.alphabet"
            class="mt-2 max-h-44 overflow-y-auto rounded-lg border border-emerald-900/40"
            data-testid="ec-alphabet"
          >
            <table class="w-full font-mono text-[11px]">
              <tbody>
                <tr
                  v-for="(label, sym) of step.meaning.alphabet"
                  :key="sym"
                  class="border-t border-emerald-900/30"
                  :class="sym === step.value ? 'bg-emerald-800/60 font-bold text-emerald-50' : 'text-slate-300'"
                >
                  <td class="w-10 px-2 py-0.5 text-slate-500">{{ sym }}</td>
                  <td class="px-2 py-0.5">{{ label }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
        <p v-else class="text-xs text-slate-500">
          this decision has no recorded meaning (an unannotated call site)
        </p>
      </section>
    </template>

    <div v-else class="m-auto max-w-md text-center text-xs text-slate-500">
      <p class="font-semibold text-slate-400">
        {{ scope ? 'Walk the timeline to a decode step' : 'No packet open' }}
      </p>
      <p class="mt-1">
        {{
          scope
            ? 'The range coder\'s state, the probability interval of each decision and the bytes it consumed appear here as the timeline walks the decode.'
            : 'Open a packet from the Overview tab\'s grid or the Audio tab\'s energy map first.'
        }}
      </p>
    </div>
  </div>
</template>
