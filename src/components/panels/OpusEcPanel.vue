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
 *  directions. The range coder consumes from the FRONT (irregularly —
 *  only on renormalization); raw bits are packed from the END,
 *  backwards. The anchor hops between the two — by design (RFC 6716). */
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
  return {
    anchorPct: Math.max(0, Math.min(100, positionPct)),
    fromEnd,
    anchor,
    frameBytes: f.end - f.start,
    byteInFrame: fromEnd ? f.end - anchor : anchor - f.start,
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

/** The frame's bytes around the current anchor: consumed (renormalized)
 *  vs pending — the buffer view. */
const BYTE_CONTEXT = 10
const bufferView = computed(() => {
  const s = step.value
  const m = fileStore.model
  if (!s || m?.kind !== 'opus') return null
  const bytes = fileStore.bytes
  if (!bytes) return null
  const anchorByte = Math.floor(s.bitStart / 8)
  const from = Math.max(0, anchorByte - BYTE_CONTEXT)
  const to = Math.min(bytes.length, anchorByte + BYTE_CONTEXT + 1)
  const out: Array<{ offset: number; value: number; consumed: boolean; anchored: boolean }> = []
  for (let i = from; i < to; i++) {
    out.push({
      offset: i,
      value: bytes[i]!,
      consumed: i < anchorByte,
      anchored: i === anchorByte,
    })
  }
  return out
})

function hex(v: number): string {
  return v.toString(16).padStart(2, '0').toUpperCase()
}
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

      <!-- What this decision MEANS — the caller's semantics. -->
      <section
        v-if="step.meaning"
        class="shrink-0 rounded-xl border border-emerald-900/50 bg-emerald-950/20 p-3"
        data-testid="ec-meaning"
      >
        <h4 class="mb-2 text-[10px] font-semibold uppercase tracking-wider text-emerald-400">
          what it means
        </h4>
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
      </section>

      <!-- The frame layout: two read directions, by design. -->
      <section v-if="layout" class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3" data-testid="ec-layout">
        <h4 class="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          <span>the frame's two read directions</span>
          <span class="font-mono text-[10px] font-normal normal-case text-slate-500">
            {{ layout.fromEnd ? `raw bits — packed from the END, byte ${layout.byteInFrame} from the right` : `range coder — consuming from the FRONT, byte ${layout.byteInFrame}` }}
            of {{ layout.frameBytes }}
          </span>
        </h4>
        <div class="relative h-9">
          <!-- The range-coded region grows from the left… -->
          <div class="absolute inset-y-2 left-0 w-[45%] rounded-l-lg bg-sky-950/60" />
          <div class="absolute inset-y-2 right-0 w-[45%] rounded-r-lg bg-purple-950/60" />
          <div class="absolute inset-y-2 left-[45%] right-[45%] border-x border-dashed border-slate-600" />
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
          One range decoder, two directions: it consumes bytes from the front only when its
          internal range narrows enough to <em>renormalize</em> — bursts of 0, 0, 1, 2 bytes are normal.
          Raw bits (fine energy, the low bits of large PVQ codewords) are packed from the frame's
          <em>end</em>, backwards — so during PVQ decoding the anchor hops front ↔ back by design.
        </p>
      </section>

      <!-- The probability of what was decoded. -->
      <section v-if="probability" class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3" data-testid="ec-probability">
        <h4 class="mb-1 flex items-baseline justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          <span>the probability of this decision</span>
          <span class="font-mono text-[11px] font-bold normal-case text-emerald-300">
            P = {{ probability.fraction }} =
            {{ probability.pct < 0.1 ? '<0.1' : probability.pct.toFixed(1) }}%
          </span>
        </h4>
      </section>

      <!-- The decision's probability interval. -->
      <section v-if="interval" class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3">
        <h4 class="mb-2 flex items-baseline justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          <span>the decision's interval — where the window landed</span>
          <span class="font-mono normal-case">
            [{{ step.fl }}, {{ step.fh }}) of {{ step.ft }} —
            {{ interval.share < 0.1 ? '<0.1' : interval.share.toFixed(1) }}% of the range
          </span>
        </h4>
        <div class="relative h-8" data-testid="ec-interval">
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

      <!-- The buffer around the anchor. -->
      <section v-if="bufferView" class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3">
        <h4 class="mb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          the frame's bytes around this decision
        </h4>
        <div class="flex flex-wrap gap-1 font-mono text-[10px]" data-testid="ec-buffer">
          <span
            v-for="byte in bufferView"
            :key="byte.offset"
            class="rounded px-1.5 py-0.5"
            :class="[
              byte.anchored
                ? 'bg-amber-500 font-bold text-slate-950'
                : byte.consumed
                  ? 'bg-slate-800 text-slate-500'
                  : 'bg-slate-900 text-slate-300',
            ]"
            :title="`file byte ${byte.offset} (0x${byte.offset.toString(16)}) — ${byte.consumed ? 'already consumed' : 'pending'}${byte.anchored ? ' — the current anchor' : ''}`"
          >
            {{ hex(byte.value) }}
          </span>
        </div>
        <p class="mt-2 text-[10px] text-slate-600">
          consumed bytes are dim; the amber byte is the anchor this decision consumed from —
          the bit stream tab highlights exactly these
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
