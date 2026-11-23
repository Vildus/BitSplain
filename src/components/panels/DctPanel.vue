<script setup lang="ts">
import { computed } from 'vue'

import { ZIGZAG } from '@/lib/jpeg/markers'
import { replayJpegCursor } from '@/lib/jpeg/replay'
import { idctIslow } from '@/lib/jpeg/idct'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'jpeg' ? m : null
})
const scan = computed(() => fileStore.activeJpegScan)

const componentName = (index: number): string =>
  index === 0 ? 'Y' : index === 1 ? 'Cb' : 'Cr'

/** The active scan's header info (band / approximation for progressive). */
const scanInfo = computed(() => {
  const m = model.value
  const s = scan.value
  if (!m || !s) return null
  return m.container.scans[s.index] ?? null
})

/** The cursor state — both tabs agree because both use the replay.
 * (The FULL step log: the DQT/DHT steps live in the container part.) */
const cursor = computed(() =>
  model.value ? replayJpegCursor(timeline.steps, timeline.current, scan.value?.initialPlanes ?? undefined) : null,
)

/** The current block's identity + geometry. */
const block = computed(() => {
  const m = model.value
  const s = scan.value
  const cur = cursor.value
  if (!m || !s || !cur?.currentBlock) return null
  const cb = cur.currentBlock
  const comp = m.container.components[cb.componentIndex]!
  return {
    componentIndex: cb.componentIndex,
    componentName: componentName(cb.componentIndex),
    block: cb.block,
    blockRow: Math.floor(cb.block / comp.blocksWide),
    blockCol: cb.block % comp.blocksWide,
    comp,
    coeffs: cb.coeffs,
    eobSeen: cb.eobSeen,
    written: cb.written,
    nonZero: Array.from(cb.coeffs).filter((v) => v !== 0).length,
  }
})

/** The quant table for the current block's component. */
const quant = computed(() => {
  const m = model.value
  const b = block.value
  if (!m || !b) return null
  return m.container.quantTables.get(b.comp.tq)?.values ?? null
})

/** Live IDCT of the partial coefficients — the block sharpens as ACs arrive. */
const idctOut = computed<Uint8Array | null>(() => {
  const b = block.value
  const q = quant.value
  if (!b || !q) return null
  const out = new Uint8Array(64)
  idctIslow(b.coeffs, q, out)
  return out
})

/** Which coefficient cells are decoded so far in the current block —
 * tracked by the shared replay (no second pass over the log). */
const decodedNaturals = computed<Set<number> | null>(() => cursor.value?.currentBlock?.decodedNaturals ?? null)

/** The MCU composite: the final-RGB crop around the current MCU. */
const mcu = computed(() => {
  const m = model.value
  const b = block.value
  if (!m || !b || !m.pixels) return null
  const W = m.container.width
  const H = m.container.height
  const comps = m.container.components
  const maxH = Math.max(...comps.map((c) => c.h))
  const maxV = Math.max(...comps.map((c) => c.v))
  // The MCU that owns this block.
  const mcuRow = Math.floor(b.blockRow / b.comp.v)
  const mcuCol = Math.floor(b.blockCol / b.comp.h)
  const mcuX = mcuCol * maxH * 8
  const mcuY = mcuRow * maxV * 8
  const mcuW = Math.min(maxH * 8, W - mcuX)
  const mcuH = Math.min(maxV * 8, H - mcuY)
  if (mcuW <= 0 || mcuH <= 0) return null
  // Crop the final pixels.
  const pixels: string[] = []
  for (let y = 0; y < mcuH; y++) {
    for (let x = 0; x < mcuW; x++) {
      const at = ((mcuY + y) * W + mcuX + x) * 4
      pixels.push(`rgb(${m.pixels[at]!}, ${m.pixels[at + 1]!}, ${m.pixels[at + 2]!})`)
    }
  }
  // The block's full-resolution rect (samples → pixels scale).
  const scaleX = W / b.comp.downsampledWidth
  const scaleY = H / b.comp.downsampledHeight
  const bx = b.blockCol * 8 * scaleX - mcuX
  const by = b.blockRow * 8 * scaleY - mcuY
  // Scale the MCU to the same 128px box the IDCT view uses.
  const px = 128 / Math.max(mcuW, mcuH)
  return {
    w: mcuW,
    h: mcuH,
    px,
    pixels,
    blockRect: { x: bx, y: by, w: 8 * scaleX, h: 8 * scaleY },
  }
})

/** The Huffman symbol under the cursor (for the table highlight). */
const currentSymbol = computed<{ tc: number; th: number; symbol: number } | null>(() => {
  const step = timeline.currentStep
  const m = model.value
  if (!m || !step) return null
  if (step.type === 'jpeg:dc') {
    const comp = m.container.scans[step.scanIndex]?.components.find(
      (c) => c.index === step.componentIndex,
    )
    return { tc: 0, th: comp?.dcTable ?? 0, symbol: step.magnitudeCategory }
  }
  if (step.type === 'jpeg:ac') {
    const comp = m.container.scans[step.scanIndex]?.components.find(
      (c) => c.index === step.componentIndex,
    )
    return { tc: 1, th: comp?.acTable ?? 0, symbol: (step.run << 4) | step.size }
  }
  return null
})

/** Progressive table state: revealed DQT cells (naturals) per table. */
const quantRevealed = computed(() => {
  const cur = cursor.value
  const m = model.value
  if (!cur || !m) return new Map<number, Set<number>>()
  const revealed = new Map<number, Set<number>>()
  for (const [id, count] of cur.quantRevealed) {
    const naturals = new Set<number>()
    for (let i = 0; i < count && i < 64; i++) naturals.add(ZIGZAG[i]!)
    revealed.set(id, naturals)
  }
  return revealed
})

/** Per-table symbol info for the Huffman display. */
const huffmanTables = computed(() => {
  const m = model.value
  const cur = cursor.value
  if (!m) return []
  const out: {
    tc: number
    th: number
    label: string
    symbols: { index: number; symbol: number; length: number; code: string; revealed: boolean }[]
    revealedCount: number
  }[] = []
  for (const [key, table] of m.container.huffmanTables) {
    const [tc, th] = key.split('/').map(Number) as [number, number]
    const revealed = cur?.huffmanRevealed.get(key) ?? 0
    // Reconstruct codes + lengths from the counts (canonical).
    const symbols: {
      index: number
      symbol: number
      length: number
      code: string
      revealed: boolean
    }[] = []
    let code = 0
    let index = 0
    for (let length = 1; length <= 16; length++) {
      for (let i = 0; i < table.counts[length - 1]!; i++) {
        symbols.push({
          index,
          symbol: table.symbols[index]!,
          length,
          code: code.toString(2).padStart(length, '0'),
          revealed: index < revealed,
        })
        code++
        index++
      }
      code <<= 1
    }
    out.push({
      tc,
      th,
      label: `${tc === 0 ? 'DC' : 'AC'} table ${th}`,
      symbols,
      revealedCount: revealed,
    })
  }
  return out
})

/** Cell color for a coefficient value. */
function coeffClass(v: number, decoded: boolean): string {
  if (!decoded) return 'bg-slate-950 text-slate-700 border border-dashed border-slate-800'
  if (v === 0) return 'bg-slate-900 text-slate-600'
  return v > 0 ? 'bg-amber-950/70 text-amber-300' : 'bg-sky-950/70 text-sky-300'
}

function dequantClass(v: number, q: number): string {
  if (v === 0 || q === 0) return 'bg-slate-900 text-slate-600'
  const big = Math.abs(v * q) > 128
  return big ? 'bg-rose-950/80 text-rose-200' : 'bg-violet-950/70 text-violet-300'
}
</script>

<template>
  <div data-testid="dct-panel" class="space-y-4 p-4">
    <template v-if="model">
      <template v-if="scan">
        <!-- Progressive scan banner: which band, which approximation. -->
        <section
          v-if="scanInfo && scanInfo.kind !== 'baseline'"
          class="rounded-xl border border-violet-900/60 bg-violet-950/30 p-3 text-xs text-violet-200"
          data-testid="dct-scan-banner"
        >
          <span class="font-bold">{{ scanInfo.kind }}</span>
          — spectral selection:
          <span class="font-mono text-white">{{ scanInfo.ss === 0 ? 'DC' : `zigzag ${scanInfo.ss}–${scanInfo.se}` }}</span>
          <template v-if="scanInfo.ah > 0">
            · successive approximation: refinement pass at
            <span class="font-mono text-white">Al={{ scanInfo.al }}</span>
            (bits 0–{{ scanInfo.al }} of the magnitudes are still unset)
          </template>
          <template v-else-if="scanInfo.al > 0">
            · successive approximation: first pass at
            <span class="font-mono text-white">Al={{ scanInfo.al }}</span>
            (magnitudes coded {{ scanInfo.al ? `>> ${scanInfo.al}` : '' }})
          </template>
        </section>

        <!-- The current block's pipeline. -->
        <section v-if="block" class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
          <h3 class="mb-3 text-sm font-bold text-slate-200">
            {{ block.componentName }} block {{ block.blockCol }},{{ block.blockRow }}
            <span class="ml-2 text-[11px] font-normal text-slate-500">
              {{ block.written }} coefficients read{{ block.eobSeen ? ' · EOB seen' : ' · decoding…' }}
              · {{ block.nonZero }} non-zero
            </span>
          </h3>

          <div class="flex flex-wrap items-start gap-6">
            <!-- 1. Coefficients, filling in decode (zigzag) order. -->
            <div>
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                quantized coefficients (decode order)
              </p>
              <div
                class="gap-[1px] font-mono text-[9px]"
                style="display: grid; grid-template-columns: repeat(8, 32px); grid-template-rows: repeat(8, 28px)"
                data-testid="dct-coefficients"
              >
                <div
                  v-for="(v, i) in block.coeffs"
                  :key="i"
                  class="flex items-center justify-center rounded-[1px]"
                  :class="coeffClass(v, decodedNaturals?.has(i) ?? false)"
                  :title="`natural (${i % 8}, ${Math.floor(i / 8)}): ${v}${quant ? ` × ${quant[i]} = ${v * quant[i]!}` : ''}`"
                >
                  {{ decodedNaturals?.has(i) ? (v === 0 ? '·' : v) : '' }}
                </div>
              </div>
            </div>

            <!-- 2. Dequantized: coefficient × DQT (the loss, numeric). -->
            <div v-if="quant">
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                × quantization table → dequantized
              </p>
              <div
                class="gap-[1px] font-mono text-[9px]"
                style="display: grid; grid-template-columns: repeat(8, 32px); grid-template-rows: repeat(8, 28px)"
                data-testid="dct-dequant"
              >
                <div
                  v-for="(v, i) in block.coeffs"
                  :key="i"
                  class="flex items-center justify-center rounded-[1px]"
                  :class="dequantClass(v, quant[i]!)"
                  :title="`${v} × ${quant[i]!} = ${v * quant[i]!}`"
                >
                  {{ v === 0 ? '·' : v * quant[i]! }}
                </div>
              </div>
            </div>

            <!-- 3. Live IDCT of the partial coefficients: a fixed square. -->
            <div v-if="idctOut">
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                inverse DCT (live — sharpens as ACs arrive)
              </p>
              <div
                style="display: grid; grid-template-columns: repeat(8, 16px); grid-template-rows: repeat(8, 16px)"
                data-testid="dct-idct"
              >
                <div
                  v-for="(v, i) in idctOut"
                  :key="i"
                  :style="{ backgroundColor: `rgb(${v}, ${v}, ${v})` }"
                  :title="`sample (${i % 8}, ${Math.floor(i / 8)}): ${v}`"
                />
              </div>
            </div>

            <!-- 4. The MCU in final color: chroma upsampled and mixed.
                 Scaled to the same 128px box as the IDCT view. -->
            <div v-if="mcu">
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                the MCU back in color (final RGB)
              </p>
              <div class="relative" :style="{ width: '128px', height: '128px' }" data-testid="dct-mcu">
                <div
                  :style="{
                    display: 'grid',
                    gridTemplateColumns: `repeat(${mcu.w}, ${mcu.px}px)`,
                    gridTemplateRows: `repeat(${mcu.h}, ${mcu.px}px)`,
                  }"
                >
                  <div
                    v-for="(color, i) in mcu.pixels"
                    :key="i"
                    :style="{ backgroundColor: color, width: `${mcu.px}px`, height: `${mcu.px}px` }"
                    :title="`pixel (${i % mcu.w}, ${Math.floor(i / mcu.w)})`"
                  />
                </div>
                <!-- The current block outlined within its MCU. -->
                <div
                  class="pointer-events-none absolute rounded-sm border border-amber-400"
                  :style="{
                    left: `${mcu.blockRect.x * mcu.px}px`,
                    top: `${mcu.blockRect.y * mcu.px}px`,
                    width: `${mcu.blockRect.w * mcu.px}px`,
                    height: `${mcu.blockRect.h * mcu.px}px`,
                  }"
                />
              </div>
            </div>
          </div>
        </section>

        <!-- Progressive tables. -->
        <section class="space-y-4">
          <h3 class="text-sm font-bold text-slate-200">
            The tables, decoding
            <span class="ml-2 text-[11px] font-normal text-slate-500">
              scrub the timeline before the DQT/DHT steps to watch them fill in
            </span>
          </h3>

          <!-- Quantization tables. -->
          <div class="flex flex-wrap gap-6">
            <div v-for="[id, table] of model.container.quantTables" :key="id">
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                DQT {{ id }} (avg {{ Math.round(table.values.reduce((n, v) => n + v, 0) / 64) }})
              </p>
              <div
                class="gap-[1px] font-mono text-[9px]"
                style="display: grid; grid-template-columns: repeat(8, 24px); grid-template-rows: repeat(8, 20px)"
                data-testid="dct-quant"
              >
                <div
                  v-for="(q, i) in table.values"
                  :key="i"
                  class="flex h-5 w-6 items-center justify-center rounded-[1px]"
                  :class="
                    quantRevealed.get(id)?.has(i)
                      ? q === 1
                        ? 'bg-slate-900 text-slate-500'
                        : 'bg-rose-950/70 text-rose-300'
                      : 'border border-dashed border-slate-800 bg-slate-950 text-transparent'
                  "
                  :title="`natural (${i % 8}, ${Math.floor(i / 8)}): ${q} (bigger = more loss)`"
                >
                  {{ q }}
                </div>
              </div>
            </div>
          </div>

          <!-- Huffman tables: symbols with codes, revealed progressively. -->
          <div class="flex flex-wrap gap-6">
            <div
              v-for="table of huffmanTables"
              :key="table.label"
              class="max-h-48 overflow-y-auto rounded-lg border border-slate-800"
            >
              <p class="sticky top-0 bg-slate-900/95 px-2 py-1 text-[10px] uppercase tracking-wider text-slate-500">
                {{ table.label }} — {{ table.revealedCount }}/{{ table.symbols.length }} symbols
              </p>
              <table class="font-mono text-[10px]" :data-testid="`dct-huffman-${table.tc}-${table.th}`">
                <tbody>
                  <tr
                    v-for="sym of table.symbols"
                    :key="sym.index"
                    class="border-t border-slate-800/40"
                    :class="
                      currentSymbol && currentSymbol.tc === table.tc && currentSymbol.th === table.th && currentSymbol.symbol === sym.symbol
                        ? 'bg-amber-950/60 text-amber-200'
                        : sym.revealed
                          ? 'text-slate-300'
                          : 'text-slate-700'
                    "
                  >
                    <td class="px-2 py-0.5 text-slate-500">0x{{ sym.symbol.toString(16).padStart(2, '0') }}</td>
                    <td class="px-2 py-0.5">{{ sym.revealed ? sym.code : '·'.repeat(sym.length) }}</td>
                    <td class="px-2 py-0.5 text-slate-600">{{ sym.length }}b</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </template>
      <p v-else class="p-2 text-xs text-slate-500">
        Scrub to a coefficient step to watch its block decode.
      </p>
    </template>
    <p v-else class="text-xs text-slate-500">Load a JPEG to see its DCT pipeline.</p>
  </div>
</template>
