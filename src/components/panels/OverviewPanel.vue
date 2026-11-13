<script setup lang="ts">
import GzipHeaderCard from '@/components/GzipHeaderCard.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

function jumpToBlock(memberIndex: number, blockIndex: number): void {
  const member = fileStore.model?.members[memberIndex]
  const block = member?.blocks.find((b) => b.index === blockIndex)
  if (block) timeline.goTo(block.stepStart)
  viewStore.setTab('blocks')
}
</script>

<template>
  <div data-testid="overview-panel" class="space-y-5 p-4">
    <section class="grid gap-3 sm:grid-cols-3">
      <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <p class="text-[10px] uppercase tracking-wider text-slate-500">file</p>
        <p class="mt-1 font-mono text-lg text-sky-300">{{ fileStore.model?.fileName }}</p>
        <p class="text-xs text-slate-500">
          {{ fileStore.model?.fileSize.toLocaleString() }} compressed bytes
        </p>
      </div>
      <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <p class="text-[10px] uppercase tracking-wider text-slate-500">decoded output</p>
        <p class="mt-1 font-mono text-lg text-emerald-300">
          {{ fileStore.model?.output.length.toLocaleString() }}
        </p>
        <p class="text-xs text-slate-500">bytes across all members</p>
      </div>
      <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <p class="text-[10px] uppercase tracking-wider text-slate-500">decoder steps recorded</p>
        <p class="mt-1 font-mono text-lg text-amber-300">
          {{ fileStore.model?.steps.length.toLocaleString() }}
        </p>
        <p class="text-xs text-slate-500">use the timeline to walk them</p>
      </div>
    </section>

    <GzipHeaderCard
      v-for="member in fileStore.model?.members ?? []"
      :key="member.index"
      :member="member"
    />

    <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <h3 class="mb-3 text-sm font-bold text-slate-200">All blocks</h3>
      <div class="overflow-x-auto">
        <table class="w-full min-w-lg font-mono text-xs">
          <thead class="text-slate-500">
            <tr>
              <th class="px-3 py-1.5 text-left font-semibold">member</th>
              <th class="px-3 py-1.5 text-left font-semibold">block</th>
              <th class="px-3 py-1.5 text-left font-semibold">type</th>
              <th class="px-3 py-1.5 text-left font-semibold">final</th>
              <th class="px-3 py-1.5 text-right font-semibold">bits</th>
              <th class="px-3 py-1.5 text-right font-semibold">literals</th>
              <th class="px-3 py-1.5 text-right font-semibold">matches</th>
              <th class="px-3 py-1.5 text-right font-semibold">output</th>
              <th class="px-3 py-1.5" />
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="block in (fileStore.model?.members ?? []).flatMap((m) => m.blocks)"
              :key="`${block.memberIndex}-${block.index}`"
              class="border-t border-slate-800/60 hover:bg-slate-900"
            >
              <td class="px-3 py-1 text-slate-500">{{ block.memberIndex }}</td>
              <td class="px-3 py-1 text-slate-300">{{ block.index }}</td>
              <td class="px-3 py-1 text-slate-300">{{ block.type }}</td>
              <td class="px-3 py-1 text-slate-500">{{ block.final ? 'yes' : 'no' }}</td>
              <td class="px-3 py-1 text-right text-slate-500">
                {{ block.bitStart }}–{{ block.bitEnd }}
              </td>
              <td class="px-3 py-1 text-right text-emerald-400">{{ block.stats.literals }}</td>
              <td class="px-3 py-1 text-right text-amber-400">{{ block.stats.matches }}</td>
              <td class="px-3 py-1 text-right text-sky-300">{{ block.stats.outputBytes }}</td>
              <td class="px-3 py-1 text-right">
                <button
                  type="button"
                  class="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700"
                  @click="jumpToBlock(block.memberIndex, block.index)"
                >
                  walk →
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
