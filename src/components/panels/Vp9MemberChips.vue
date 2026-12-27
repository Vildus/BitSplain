<script setup lang="ts">
/** Superframe coded-member switcher, shared by the VP9 Image,
 *  Macroblocks and Motion tabs. Auto follows the coded member under the
 *  timeline cursor; a concrete chip pins it (the shared follow/pin
 *  rule). The displayed member is labelled `frame`, hidden alt-refs
 *  `hidden`. */
import { computed } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import type { Vp9VideoSampleModel } from '@/lib/vp9/model'
import { vp9ModelForStep } from '@/lib/vp9/model'
import { useTimelineStore } from '@/stores/timeline-store'

const props = defineProps<{
  sample: Vp9VideoSampleModel | null
  pin: number | null
}>()
const emit = defineEmits<{ 'update:pin': [value: number | null] }>()

const timeline = useTimelineStore()
const members = computed(() => props.sample?.members ?? [])
const autoFrame = computed(() =>
  props.sample ? vp9ModelForStep(props.sample, timeline.current) : null,
)
const displayedMember = computed(() => {
  const list = members.value
  const shown = list.findIndex((m) => m.header.showFrame)
  return shown >= 0 ? shown : list.length - 1
})
</script>

<template>
  <div v-if="members.length > 1" class="flex flex-wrap items-center gap-1" data-testid="vp9-member-chips">
    <span class="mr-1 shrink-0 text-[10px] uppercase tracking-wider text-slate-600">coded frame</span>
    <AutoFollowChip
      :active="pin === null"
      active-class="rounded-full border border-transparent bg-sky-600 px-2 py-0.5 text-[11px] text-white"
      idle-class="rounded-full border border-transparent bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400 hover:bg-slate-700"
      title="Follow the coded member under the timeline cursor"
      @select="emit('update:pin', null)"
    />
    <button
      v-for="(member, i) in members"
      :key="i"
      type="button"
      class="rounded-full border px-2 py-0.5 text-[11px] transition-colors"
      :class="
        pin === i
          ? 'border-sky-500 bg-sky-600 text-white'
          : pin === null && autoFrame === member
            ? 'border-sky-400 text-sky-200'
            : 'border-slate-700 text-slate-400 hover:bg-slate-800'
      "
      :data-testid="`vp9-member-${i}`"
      :title="`Coded member ${i + 1}${i === displayedMember ? ' (the displayed frame)' : ' (hidden)'}; click to pin its decode`"
      @click="emit('update:pin', i)"
    >
      {{ i + 1 }}{{ i === displayedMember ? ' · frame' : ' · hidden' }}
    </button>
  </div>
</template>
