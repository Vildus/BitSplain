/**
 * The Overview follows the SCOPE (the container revolution): with an
 * MKV audio track's opus scope open, the Opus cards render — not the
 * Matroska ones — and the Ogg-page fields stay absent (a scope built
 * from Matroska blocks has no Ogg pages; "0 pages · CRCs ✓" would be
 * a lie). Closing the scope brings the MKV cards back.
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import OverviewPanel from '@/components/panels/OverviewPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('webm-vp9-opus')!, 'sample-webm.webm')
  return { pinia, fileStore }
}

describe('OverviewPanel scope-awareness', () => {
  it('shows the Matroska cards for the container scope', async () => {
    const { pinia } = setup()
    const wrapper = mount(OverviewPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.text()).toContain('WebM (EBML)')
    expect(wrapper.text()).not.toContain('audio packets')
  })

  it('switches to the Opus cards while the audio-track scope is open', async () => {
    const { pinia, fileStore } = setup()
    await fileStore.openMkvAudioTrack(1)
    const wrapper = mount(OverviewPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.text()).toContain('Matroska track —')
    expect(wrapper.text()).not.toContain('EBML)')
    // The packet grid is the opus scope's (the track's blocks).
    expect(wrapper.find('[data-testid="opus-packet-grid"]').exists()).toBe(true)
    // No Ogg pages: the page/CRC fields stay absent, never "0 pages".
    expect(wrapper.text()).not.toContain('page CRCs OK')
    expect(wrapper.text()).toContain('the packets are Matroska blocks')
  })

  it('closing the scope brings the Matroska cards back', async () => {
    const { pinia, fileStore } = setup()
    await fileStore.openMkvAudioTrack(1)
    fileStore.closeMkvAudioTrack()
    const wrapper = mount(OverviewPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.text()).toContain('WebM (EBML)')
  })
})
