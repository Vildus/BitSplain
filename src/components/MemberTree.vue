<script setup lang="ts">
import type { BlockModel, MemberModel } from '@/lib/model'
import { useTimelineStore } from '@/stores/timeline-store'

const props = defineProps<{
  members: MemberModel[]
  selectedBlockKey: string | null
  currentBlockKey: string | null
}>()

const emit = defineEmits<{ select: [memberIndex: number, blockIndex: number] }>()

const timeline = useTimelineStore()

function blockKey(block: BlockModel): string {
  return `${block.memberIndex}:${block.index}`
}

function blockTitle(block: BlockModel): string {
  switch (block.type) {
    case 'stored':
      return 'stored'
    case 'fixed':
      return 'fixed Huffman'
    case 'dynamic':
      return 'dynamic Huffman'
  }
}

const typeClasses: Record<BlockModel['type'], string> = {
  stored: 'bg-teal-950 text-teal-400 border-teal-800',
  fixed: 'bg-violet-950 text-violet-300 border-violet-800',
  dynamic: 'bg-sky-950 text-sky-300 border-sky-800',
}

function isCurrentStepInBlock(block: BlockModel): boolean {
  const index = timeline.current
  return index >= block.stepStart && index < block.stepEnd
}
</script>

<template>
  <nav data-testid="member-tree" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section v-for="member in props.members" :key="member.index">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">Member #{{ member.index }}</h3>
        <span class="text-[10px] text-slate-500">
          bytes {{ member.byteStart }}–{{ member.byteEnd }}
        </span>
        <span
          v-if="member.error"
          class="rounded bg-red-950 px-1.5 py-0.5 text-[10px] font-semibold text-red-400"
          :title="member.error"
        >
          error
        </span>
      </header>
      <p class="mb-1 text-[11px] text-slate-500">
        output {{ member.outputStart }}–{{ member.outputEnd }} ({{ member.outputEnd - member.outputStart }} bytes)
        <template v-if="member.trailer">
          · CRC {{ member.trailer.crcOk ? '✓' : '✗' }} · ISIZE {{ member.trailer.isizeOk ? '✓' : '✗' }}
        </template>
      </p>
      <ul class="space-y-1">
        <li v-for="block in member.blocks" :key="blockKey(block)">
          <button
            type="button"
            :data-testid="`block-${block.memberIndex}-${block.index}`"
            class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors"
            :class="[
              typeClasses[block.type],
              props.selectedBlockKey === blockKey(block)
                ? 'ring-1 ring-amber-400'
                : 'hover:brightness-125',
              props.currentBlockKey === blockKey(block) && props.selectedBlockKey !== blockKey(block)
                ? 'border-amber-500/50'
                : '',
            ]"
            :title="`bits ${block.bitStart}–${block.bitEnd}`"
            @click="emit('select', block.memberIndex, block.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold"> block #{{ block.index }} </span>
              <span class="text-[10px]">{{ blockTitle(block) }}</span>
            </span>
            <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-80">
              <span>
                {{ block.stats.literals }} lit · {{ block.stats.matches }} match ·
                {{ block.stats.outputBytes }} B
              </span>
              <span v-if="isCurrentStepInBlock(block)" class="text-amber-400"> ◀ here </span>
            </span>
            <span class="block text-[10px] opacity-60">
              bits {{ block.bitStart.toLocaleString() }}–{{ block.bitEnd.toLocaleString() }}
            </span>
          </button>
        </li>
      </ul>
    </section>
  </nav>
</template>
