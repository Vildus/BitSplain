<script setup lang="ts">
/**
 * One row of the MKV element tree — recursive. Master elements toggle
 * open; clicking an element with a step jumps the timeline to it (a
 * cluster's inner blocks carry no steps — the sample table lists them).
 */
import { computed } from 'vue'

import { elementNameOf, type MkvElement } from '@/lib/mkv/mkv-model'

const props = defineProps<{
  element: MkvElement
  /** The parent's key path (for stable expansion keys). */
  parentKey: string
  expanded: Set<string>
  depth: number
}>()

const emit = defineEmits<{
  toggle: [key: string]
  goTo: [element: MkvElement]
}>()

const key = `${props.parentKey}/${props.element.id}@${props.element.headerStart}`
const open = () => props.expanded.has(key)
const label = computed(() => elementNameOf(props.element.id))
</script>

<template>
  <li>
    <span class="flex items-center">
      <button
        v-if="element.children.length"
        type="button"
        class="w-4 shrink-0 text-slate-600 transition-colors hover:text-slate-300"
        :data-testid="`mkv-el-toggle-${element.id}-${element.headerStart}`"
        title="Expand / collapse"
        @click.stop="emit('toggle', key)"
      >
        {{ open() ? '▾' : '▸' }}
      </button>
      <span v-else class="w-4 shrink-0 text-slate-800">·</span>
      <button
        type="button"
        class="min-w-0 flex-1 truncate rounded px-1 text-left transition-colors hover:bg-slate-800"
        :data-testid="`mkv-el-${element.id}-${element.headerStart}`"
        :title="`${element.stepIndex >= 0 ? 'click to jump to its step — ' : ''}payload ${element.size.toLocaleString()} B${element.unknownSize ? ' (unknown size — it ends where its parent ends)' : ''}`"
        @click="element.stepIndex >= 0 && emit('goTo', element)"
      >
        <span class="text-slate-300">{{ label }}</span>
        <span class="text-slate-600"> {{ element.size.toLocaleString() }} B</span>
      </button>
    </span>
    <ul v-if="element.children.length && open()" class="ml-1 space-y-0.5 border-l border-slate-800 pl-2">
      <MkvElementRow
        v-for="child in element.children"
        :key="child.id + ':' + child.headerStart"
        :element="child"
        :parent-key="key"
        :expanded="expanded"
        :depth="depth + 1"
        @toggle="(k: string) => emit('toggle', k)"
        @go-to="(e: MkvElement) => emit('goTo', e)"
      />
    </ul>
  </li>
</template>
