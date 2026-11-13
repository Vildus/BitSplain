import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

import { makeGz, repetitiveText } from './gz'

export interface TestStores {
  pinia: ReturnType<typeof createPinia>
  fileStore: ReturnType<typeof useFileStore>
  timeline: ReturnType<typeof useTimelineStore>
  view: ReturnType<typeof useViewStore>
}

/** Fresh pinia + stores with a small decoded dynamic-Huffman fixture loaded. */
export function setupStores(
  gz: Uint8Array = makeGz(repetitiveText(5000), { level: 9 }),
  fileName = 'fixture.gz',
): TestStores {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(gz, fileName)
  fileStore.setFineSteps(false)
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

export { makeGz }
