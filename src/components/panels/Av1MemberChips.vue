<script setup lang="ts">
/** Temporal-unit coded-frame switcher, shared by the AV1 Image,
 *  Macroblocks, DCT, EC and Motion tabs. Auto follows the coded frame
 *  under the timeline cursor; a concrete chip pins it. The displayed
 *  frame is labelled `frame`, hidden coded frames `hidden`; a
 *  show-existing display event has no coded member of its own. */
import { computed } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import { av1ModelForStep, type Av1VideoSampleModel } from '@/lib/av1/model'
import { useTimelineStore } from '@/stores/timeline-store'

const props = defineProps<{
  sample: Av1VideoSampleModel | null
  pin: number | null
  /** What a member is called: a coded frame in video, a tile in AVIF. */
  noun?: 'coded frame' | 'tile'
}>()
const emit = defineEmits<{ 'update:pin': [value: number | null] }>()

const timeline = useTimelineStore()
const noun = computed(() => props.noun ?? 'coded frame')
const members = computed(() => props.sample?.members ?? [])
const autoFrame = computed(() =>
  props.sample ? av1ModelForStep(props.sample, timeline.current) : null,
)
const displayedMember = computed(() => {
  const list = members.value
  const sample = props.sample
  if (sample?.displayStep !== undefined) {
    if (sample.displaySourceSample !== sample.sampleIndex) return -1
    return list.findIndex((m) => m.memberOrdinal === sample.displaySourceFrame)
  }
  for (let i = list.length - 1; i >= 0; i--) if (list[i]!.header.showFrame) return i
  return list.length - 1
})
</script>

<template>
  <div v-if="members.length > 1" class="flex flex-wrap items-center gap-1" data-testid="av1-member-chips">
    <span class="mr-1 shrink-0 text-[10px] uppercase tracking-wider text-slate-600">{{ noun }}</span>
    <AutoFollowChip
      :active="pin === null"
      active-class="rounded-full border border-transparent bg-sky-600 px-2 py-0.5 text-[11px] text-white"
      idle-class="rounded-full border border-transparent bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400 hover:bg-slate-700"
      title="Follow the coded frame under the timeline cursor"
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
      :data-testid="`av1-member-${i}`"
      :title="`${noun === 'tile' ? 'Tile' : 'Coded frame'} ${i + 1}${i === displayedMember ? ' (the displayed picture)' : ' (hidden)'}; click to pin its decode`"
      @click="emit('update:pin', i)"
    >
      <template v-if="noun === 'tile'">{{ i + 1 }} · tile</template>
      <template v-else>{{ i + 1 }}{{ i === displayedMember ? ' · frame' : ' · hidden' }}</template>
    </button>
  </div>
</template>