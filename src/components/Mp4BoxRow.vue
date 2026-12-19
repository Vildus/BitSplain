<script setup lang="ts">
/**
 * One row of the MP4 box tree — recursive. Containers toggle open;
 * clicking a box jumps the timeline to its step.
 */
import type { Mp4BoxNode } from '@/lib/mp4/decode-mp4'

const props = defineProps<{
  box: Mp4BoxNode
  /** The parent's key path (for stable expansion keys). */
  parentKey: string
  expanded: Set<string>
  depth: number
}>()

const emit = defineEmits<{
  toggle: [key: string]
  goTo: [box: Mp4BoxNode]
}>()

const key = `${props.parentKey}/${props.box.type}@${props.box.byteStart}`
const open = () => props.expanded.has(key)
</script>

<template>
  <li>
    <span class="flex items-center">
      <button
        v-if="box.children && box.children.length"
        type="button"
        class="w-4 shrink-0 text-slate-600 transition-colors hover:text-slate-300"
        :data-testid="`mp4-box-toggle-${box.type}-${box.byteStart}`"
        title="Expand / collapse"
        @click.stop="emit('toggle', key)"
      >
        {{ open() ? '▾' : '▸' }}
      </button>
      <span v-else class="w-4 shrink-0 text-slate-800">·</span>
      <button
        type="button"
        class="min-w-0 flex-1 truncate rounded px-1 text-left transition-colors hover:bg-slate-800"
        :data-testid="`mp4-box-${box.type}-${box.byteStart}`"
        :title="`${box.type}: ${box.size} B${box.children ? ` (${box.children.length} sub-boxes)` : ''} — click to jump to its step`"
        @click="emit('goTo', box)"
      >
        <span class="text-slate-300">{{ box.type }}</span>
        <span class="text-slate-600"> {{ box.size.toLocaleString() }} B</span>
      </button>
    </span>
    <ul v-if="box.children && box.children.length && open()" class="ml-1 space-y-0.5 border-l border-slate-800 pl-2">
      <Mp4BoxRow
        v-for="child in box.children"
        :key="child.type + child.byteStart"
        :box="child"
        :parent-key="key"
        :expanded="expanded"
        :depth="depth + 1"
        @toggle="(k: string) => emit('toggle', k)"
        @go-to="(b: Mp4BoxNode) => emit('goTo', b)"
      />
    </ul>
  </li>
</template>

<script lang="ts">
export default { name: 'Mp4BoxRow' }
</script>
