<script setup lang="ts">
/**
 * The global breadcrumb bar (the container revolution's navigation):
 * one trail for the whole workbench — `file › container › track ›
 * sample` — rendered above the tab area. Clicking an earlier crumb
 * pops the scope back to it (sample → track → container). The bar is
 * a FIXED-HEIGHT row whose crumbs change content only (§4.2 — a
 * scope switch must never move the layout), and the LAST crumb (where
 * you are) is a non-clickable label.
 */
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const crumbs = computed(() => fileStore.scopeTrail)

/** Navigate to a crumb: everything after it pops. The file crumb
 *  closes any sample scope (the container scope is the file's root
 *  walk); the track crumb likewise. The last crumb is inert. */
function navigateTo(index: number): void {
  if (index >= crumbs.value.length - 1) return
  timeline.pause()
  // Pop whichever scope is open: the audio track scope, the
  // AV1/VP8/VP9 sample scope, or the AVC sample scope.
  if (fileStore.avifItemOk) fileStore.closeAvifItem()
  else if (fileStore.activeMediaTrackScope) fileStore.closeMkvAudioTrack()
  else if (fileStore.av1SampleOk) fileStore.closeAv1Sample()
  else if (fileStore.vp8SampleOk) fileStore.closeVp8Sample()
  else if (fileStore.vp9SampleOk) fileStore.closeVp9Sample()
  else fileStore.closeAvcSample()
  timeline.goTo(0)
}

const LEVEL_LABELS: Record<string, string> = {
  file: 'file',
  container: 'container',
  track: 'track',
  sample: 'sample',
}
</script>

<template>
  <nav
    v-if="crumbs.length > 1"
    class="flex h-7 shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-800 bg-slate-950/60 px-3 text-[11px]"
    data-testid="scope-trail"
    aria-label="Scope breadcrumb"
  >
    <template v-for="(crumb, i) in crumbs" :key="crumb.level + i">
      <span v-if="i > 0" class="text-slate-600">›</span>
      <button
        v-if="i < crumbs.length - 1"
        type="button"
        class="whitespace-nowrap rounded px-1.5 py-0.5 text-sky-300 transition-colors hover:bg-slate-800"
        :data-testid="`scope-trail-${crumb.level}-${i}`"
        :title="`Back to the ${LEVEL_LABELS[crumb.level] ?? crumb.level} scope${i === 0 ? '' : ' (everything after this pops)'}`"
        @click="navigateTo(i)"
      >{{ crumb.label }}</button>
      <span
        v-else
        class="whitespace-nowrap rounded bg-slate-800/60 px-1.5 py-0.5 font-medium text-slate-200"
        :data-testid="`scope-trail-${crumb.level}-${i}`"
      >{{ crumb.label }}</span>
    </template>
  </nav>
</template>
