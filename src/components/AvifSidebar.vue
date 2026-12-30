<script setup lang="ts">
/** AVIF sidebar: the item graph (primary, coded tiles, auxiliary and
 *  metadata items) plus the underlying ISO-BMFF box tree. Clicking a
 *  coded item opens its AV1 decode; the box tree jumps to container
 *  steps. */
import { computed, ref } from 'vue'

import Mp4BoxRow from '@/components/Mp4BoxRow.vue'
import type { Mp4BoxNode } from '@/lib/mp4/decode-mp4'
import {
  avifItemDimensions,
  avifItemIsAlpha,
  avifItemTypeName,
} from '@/lib/avif/avif-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'avif' ? m : null
})

const expanded = ref(new Set<string>())
function toggle(key: string): void {
  const next = new Set(expanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expanded.value = next
}
function goToBox(box: Mp4BoxNode): void {
  if (box.stepIndex >= 0) {
    timeline.pause()
    timeline.goTo(box.stepIndex)
  }
}

const openError = computed(
  () => fileStore.avifOpenError ?? model.value?.error ?? null,
)

function itemLabel(item: { id: number; itemType: string; name: string }): string {
  const type = avifItemTypeName(item.itemType)
  return `#${item.id} · ${item.name || type}`
}
function itemClickable(itemType: string): boolean {
  return itemType === 'av01' || itemType === 'grid'
}
async function openItem(index: number): Promise<void> {
  timeline.pause()
  const ok = await fileStore.openAvifItemAt(index)
  if (ok) timeline.goTo(Math.max(0, fileStore.timelineSteps.length - 1))
}
</script>

<template>
  <nav v-if="model" data-testid="avif-sidebar" class="space-y-4 p-3 text-xs" aria-label="AVIF structure">
    <section v-if="openError">
      <p
        class="rounded border border-rose-900 bg-rose-950/30 p-2 text-[11px] leading-relaxed text-rose-300"
        data-testid="avif-open-error"
      >
        {{ openError }}
      </p>
    </section>

    <section>
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">file</h3>
      <p class="text-slate-300">
        AVIF · brand {{ model.brand || '?' }}
        <span class="text-slate-500">
          · {{ model.items.length }} item{{ model.items.length === 1 ? '' : 's' }}
          <template v-if="model.sequenceBrand"> · image-sequence brand (avis)</template>
        </span>
      </p>
      <p v-if="fileStore.avifColorNote" class="mt-1 text-[11px] text-amber-300" data-testid="avif-color-note">
        {{ fileStore.avifColorNote }}
      </p>
    </section>

    <section>
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">items</h3>
      <ul class="space-y-1">
        <li v-for="(item, index) in model.items" :key="item.id">
          <button
            type="button"
            class="w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors"
            :class="
              fileStore.activeAvifItemId === item.id
                ? 'border-amber-500 bg-amber-950/30 text-amber-200'
                : itemClickable(item.itemType)
                  ? 'border-slate-700 text-slate-300 hover:border-sky-600 hover:bg-slate-800/40'
                  : 'border-slate-800 text-slate-500'
            "
            :disabled="!itemClickable(item.itemType)"
            :data-testid="`avif-item-${index}`"
            :title="
              itemClickable(item.itemType)
                ? `Open ${avifItemTypeName(item.itemType)} item ${item.id}`
                : `${avifItemTypeName(item.itemType)} — metadata, not a coded image`
            "
            @click="openItem(index)"
          >
            <span>{{ itemLabel(item) }}</span>
            <span v-if="item.primary" class="ml-1 text-sky-300">· primary</span>
            <span v-if="item.hidden" class="ml-1 text-slate-500">· hidden</span>
            <span v-if="avifItemIsAlpha(item)" class="ml-1 text-violet-300">· alpha</span>
            <span class="text-slate-500">
              · {{ avifItemTypeName(item.itemType) }}
              <template v-if="avifItemDimensions(item)">
                · {{ avifItemDimensions(item)!.width }}×{{ avifItemDimensions(item)!.height }}
              </template>
            </span>
            <span
              v-for="property in item.properties"
              :key="property.index"
              class="ml-1 rounded border border-slate-700 px-1 text-[9px] text-slate-500"
              :title="property.essential ? 'essential property' : 'property'"
            >{{ property.type }}{{ property.essential ? '!' : '' }}</span>
          </button>
        </li>
      </ul>
    </section>

    <section>
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">box tree</h3>
      <ul class="space-y-0.5 font-mono text-[11px]">
        <template v-for="box in model.boxes" :key="box.type + box.byteStart">
          <Mp4BoxRow
            :box="box"
            :parent-key="''"
            :expanded="expanded"
            :depth="0"
            @toggle="toggle"
            @go-to="goToBox"
          />
        </template>
      </ul>
    </section>
  </nav>
</template>
