<script setup lang="ts">
import { computed, ref } from 'vue'

import { ZIGZAG } from '@/lib/jpeg/markers'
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
  model.value?.container.components[index]?.index === 0 ? 'Y' : index === 1 ? 'Cb' : 'Cr'

/** The currently selected block for the inspector. */
const selectedBlock = ref<{ componentIndex: number; block: number } | null>(null)

/** Quantized coefficients of a block (natural order). */
function blockCoefficients(componentIndex: number, block: number): Int16Array | null {
  const s = scan.value
  if (!s) return null
  const plane = s.planes.get(componentIndex)
  if (!plane) return null
  return plane.subarray(block * 64, block * 64 + 64)
}

/** Which blocks are decoded so far at the cursor (for the block grid). */
const decodedBlocks = computed(() => {
  const s = scan.value
  if (!s) return new Map<number, number>()
  const perComponent = new Map<number, number>()
  for (let i = 0; i <= Math.min(timeline.current, s.stepEnd - 1) - s.stepStart; i++) {
    const step = s.steps[i]
    if (!step) break
    if (step.type === 'jpeg:dc') {
      perComponent.set(step.componentIndex, Math.max(perComponent.get(step.componentIndex) ?? 0, step.block + 1))
    }
  }
  return perComponent
})

/** The DC map: one cell per block of the first component, brightness = |DC|. */
const dcMap = computed(() => {
  const s = scan.value
  const m = model.value
  if (!s || !m) return null
  const comp = m.container.components[0]!
  const plane = s.planes.get(0)
  if (!plane) return null
  const decoded = decodedBlocks.value.get(0) ?? 0
  const cells: { block: number; dc: number; decoded: boolean }[] = []
  const count = Math.min(comp.blocksWide * comp.blocksHigh, 4096)
  let maxAbs = 1
  for (let b = 0; b < count; b++) {
    const dc = plane[b * 64]!
    if (b < decoded) maxAbs = Math.max(maxAbs, Math.abs(dc))
    cells.push({ block: b, dc, decoded: b < decoded })
  }
  return { cells, blocksWide: comp.blocksWide, maxAbs }
})

function dcCellStyle(cell: { dc: number; decoded: boolean }, maxAbs: number): { backgroundColor: string } {
  if (!cell.decoded) return { backgroundColor: 'rgb(15 23 42)' }
  const t = Math.min(1, Math.abs(cell.dc) / maxAbs)
  // Amber ramp by |DC| magnitude.
  const r = Math.round(30 + t * 225)
  const g = Math.round(41 + t * 150)
  const b = Math.round(59 - t * 27)
  return { backgroundColor: `rgb(${r}, ${g}, ${b})` }
}

/** Inspector data for the selected block. */
const inspected = computed(() => {
  const sel = selectedBlock.value
  if (!sel) return null
  const m = model.value
  const s = scan.value
  if (!m || !s) return null
  const comp = m.container.components[sel.componentIndex]!
  const coeffs = blockCoefficients(sel.componentIndex, sel.block)
  if (!coeffs) return null
  const quant = m.container.quantTables.get(comp.tq)?.values ?? null
  return {
    componentIndex: sel.componentIndex,
    block: sel.block,
    blockRow: Math.floor(sel.block / comp.blocksWide),
    blockCol: sel.block % comp.blocksWide,
    coeffs,
    quant,
    nonZero: Array.from(coeffs).filter((v) => v !== 0).length,
  }
})

/** The zigzag order grid: position k → natural index. */
const zigzagCells = ZIGZAG.map((natural, k) => ({ natural, k }))
</script>

<template>
  <div data-testid="dct-panel" class="space-y-4 p-4">
    <template v-if="model">
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          The DCT pipeline
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            {{ model.container.width }}×{{ model.container.height }} ·
            {{ model.container.components.length }} component{{
              model.container.components.length === 1 ? '' : 's'
            }}
            · quantization is where JPEG loses its data
          </span>
        </h3>
        <p class="text-xs leading-relaxed text-slate-400">
          Each 8×8 block of samples was transformed to frequency coefficients, divided by the
          quantization table (many become zero — that's the loss), and Huffman-coded as DC
          differences + AC run-lengths. Decoding reverses it: coefficients come back from the
          stream, get multiplied by the quant table (dequantized), and the inverse DCT sums the
          64 basis patterns back into pixels.
        </p>
      </section>

      <template v-if="scan">
        <!-- The DC energy map. -->
        <section>
          <h3 class="mb-2 text-sm font-bold text-slate-200">
            DC map — {{ componentName(0) }} blocks
            <span class="ml-2 text-[11px] font-normal text-slate-500">
              brightness = |DC coefficient|; dim cells are not yet decoded at the cursor; click a
              block to inspect it
            </span>
          </h3>
          <div
            v-if="dcMap"
            class="grid w-max gap-[1px]"
            :style="{ gridTemplateColumns: `repeat(${dcMap.blocksWide}, minmax(6px, 1fr))` }"
            data-testid="dct-dc-map"
          >
            <button
              v-for="cell in dcMap.cells"
              :key="cell.block"
              type="button"
              class="h-3 w-full rounded-[1px]"
              :style="dcCellStyle(cell, dcMap.maxAbs)"
              :class="inspected && inspected.componentIndex === 0 && inspected.block === cell.block ? 'outline outline-1 outline-amber-400' : ''"
              :title="`block ${cell.block}: DC ${cell.dc}`"
              @click="selectedBlock = { componentIndex: 0, block: cell.block }"
            />
          </div>
        </section>

        <!-- The block inspector. -->
        <section v-if="inspected">
          <h3 class="mb-2 text-sm font-bold text-slate-200">
            Block {{ inspected.blockCol }},{{ inspected.blockRow }} of {{ componentName(inspected.componentIndex) }}
            <span class="ml-2 text-[11px] font-normal text-slate-500">
              {{ inspected.nonZero }} of 64 coefficients non-zero
            </span>
          </h3>
          <div class="flex flex-wrap items-start gap-4">
            <!-- Quantized coefficients. -->
            <div>
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                quantized coefficients
              </p>
              <div class="grid grid-cols-8 gap-[1px] font-mono text-[9px]" data-testid="dct-coefficients">
                <div
                  v-for="(v, i) in inspected.coeffs"
                  :key="i"
                  class="flex h-6 w-7 items-center justify-center rounded-[1px]"
                  :class="v === 0 ? 'bg-slate-900 text-slate-700' : v > 0 ? 'bg-amber-950/70 text-amber-300' : 'bg-sky-950/70 text-sky-300'"
                  :title="`natural position (${i % 8}, ${Math.floor(i / 8)}): ${v}${inspected.quant ? ` × quant ${inspected.quant[i]} = ${v * inspected.quant[i]!}` : ''}`"
                >
                  {{ v === 0 ? '·' : v }}
                </div>
              </div>
            </div>
            <!-- The quantization table. -->
            <div v-if="inspected.quant">
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                quantization table (DQT)
              </p>
              <div class="grid grid-cols-8 gap-[1px] font-mono text-[9px]" data-testid="dct-quant">
                <div
                  v-for="(q, i) in inspected.quant"
                  :key="i"
                  class="flex h-6 w-7 items-center justify-center rounded-[1px]"
                  :class="q === 1 ? 'bg-slate-900 text-slate-500' : 'bg-rose-950/70 text-rose-300'"
                  :title="`natural position (${i % 8}, ${Math.floor(i / 8)}): ${q} (bigger = more loss)`"
                >
                  {{ q }}
                </div>
              </div>
            </div>
            <!-- The zigzag order. -->
            <div>
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                zigzag order (decode sequence)
              </p>
              <div class="grid grid-cols-8 gap-[1px] font-mono text-[9px]" data-testid="dct-zigzag">
                <div
                  v-for="cell in zigzagCells"
                  :key="cell.k"
                  class="flex h-6 w-7 items-center justify-center rounded-[1px]"
                  :class="inspected.coeffs[cell.natural] === 0 ? 'bg-slate-900 text-slate-600' : 'bg-violet-950/70 text-violet-300'"
                  :title="`zigzag position ${cell.k} → natural ${cell.natural}`"
                >
                  {{ cell.k }}
                </div>
              </div>
            </div>
          </div>
          <p class="mt-2 text-[11px] leading-relaxed text-slate-500">
            The quantized value × the DQT cell = the dequantized coefficient the inverse DCT
            consumes. Zeros in the coefficient grid are the compression loss — the encoder
            divided and rounded them away. The zigzag order visits low frequencies first
            (top-left); most non-zeros cluster there.
          </p>
        </section>

        <!-- Quant tables overview. -->
        <section>
          <h3 class="mb-2 text-sm font-bold text-slate-200">
            Quantization tables
            <span class="ml-2 text-[11px] font-normal text-slate-500">
              the "quality" knob — higher values discard more
            </span>
          </h3>
          <div class="flex flex-wrap gap-4">
            <div v-for="[id, table] of model.container.quantTables" :key="id">
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                DQT {{ id }} (avg {{ Math.round(table.values.reduce((n, v) => n + v, 0) / 64) }})
              </p>
              <div class="grid grid-cols-8 gap-[1px] font-mono text-[9px]">
                <div
                  v-for="(q, i) in table.values"
                  :key="i"
                  class="flex h-5 w-6 items-center justify-center rounded-[1px]"
                  :class="q === 1 ? 'bg-slate-900 text-slate-600' : 'bg-rose-950/70 text-rose-300'"
                >
                  {{ q }}
                </div>
              </div>
            </div>
          </div>
        </section>
      </template>
      <p v-else class="p-2 text-xs text-slate-500">
        Open a scan to see its coefficients.
      </p>
    </template>
    <p v-else class="text-xs text-slate-500">Load a JPEG to see its DCT pipeline.</p>
  </div>
</template>
