import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import type { FileModel } from '@/lib/model'

import { makeGz, repetitiveText } from './gz'

export interface TestStores {
  pinia: ReturnType<typeof createPinia>
  fileStore: ReturnType<typeof useFileStore>
  timeline: ReturnType<typeof useTimelineStore>
  view: ReturnType<typeof useViewStore>
}

/** Narrow the loaded model to gzip (throws if a zip fixture was loaded). */
export function gzipModel(store: ReturnType<typeof useFileStore>): FileModel {
  const model = store.model
  if (model?.kind !== 'gzip') throw new Error('expected a gzip model')
  return model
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
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

export { makeGz }
