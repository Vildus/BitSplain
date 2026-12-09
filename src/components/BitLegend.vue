<script setup lang="ts">
import { computed } from 'vue'

import type { StepBitField } from '@/lib/steps'
import {
  bitFieldSwatchStyle,
  buildLocalColorMap,
  groupColor,
  groupLabel,
  ROLE_LABELS,
  type LegendEntry,
} from '@/utils/bit-palette'

const props = defineProps<{
  /** The current step's bit fields. */
  fields: StepBitField[]
  /** Locally colored fields: colors separate meanings within this step. */
  localColors?: boolean
}>()

/** group → color for locally colored steps (empty map otherwise). */
const localColorMap = computed(() =>
  props.localColors ? buildLocalColorMap(props.fields) : new Map<string, string>(),
)

/** One legend row per distinct (group, role) pair, with the bit count. */
const entries = computed<LegendEntry[]>(() => {
  const byKey = new Map<string, LegendEntry>()
  for (const field of props.fields) {
    const key = `${field.group}:${field.role}`
    const existing = byKey.get(key)
    if (existing) {
      existing.bitCount += field.bitEnd - field.bitStart
    } else {
      byKey.set(key, {
        key,
        group: field.group,
        role: field.role,
        bitCount: field.bitEnd - field.bitStart,
        example: field,
      })
    }
  }
  return [...byKey.values()]
})
</script>

<template>
  <aside
    v-if="entries.length"
    data-testid="bit-legend"
    class="w-52 shrink-0 rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs"
    aria-label="Bit highlighting legend"
  >
    <h4 class="mb-2 text-[10px] font-bold uppercase tracking-wider text-slate-500">
      this step’s bits
    </h4>
    <ul class="space-y-1.5">
      <li
        v-for="entry in entries"
        :key="entry.key"
        :data-testid="`legend-${entry.group}-${entry.role}`"
        class="flex items-start gap-2"
        :title="entry.example.label"
      >
        <span
          class="mt-0.5 inline-block h-4 w-4 shrink-0 rounded"
          :style="bitFieldSwatchStyle(entry.example, localColorMap)"
        ></span>
        <span class="leading-tight">
          <span
            class="font-semibold"
            :style="{ color: localColorMap.get(entry.group) ?? groupColor(entry.group) }"
          >
            {{ groupLabel(entry.group) }}
          </span>
          <span class="block text-[10px] text-slate-400">
            {{ ROLE_LABELS[entry.role] }} · {{ entry.bitCount }} bit{{ entry.bitCount === 1 ? '' : 's' }}
          </span>
        </span>
      </li>
    </ul>
    <p class="mt-3 border-t border-slate-800 pt-2 text-[10px] leading-relaxed text-slate-500">
      solid = table-coded bits · checker = raw “+ n” bits · cross-hatch = structural
    </p>
  </aside>
</template>
