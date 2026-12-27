/**
 * The Bit stream tab displays the CURRENT SCOPE's source bytes. A
 * container-hosted FLAC/MP3 track decodes from a reconstructed native
 * stream, so its bit rows and hex highlight must show that buffer — not
 * the outer MKV/MP4 container at the same offset.
 */
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import BitStreamPanel from '@/components/panels/BitStreamPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { getSampleBytes } from '../helpers/sample-bytes'

describe('BitStreamPanel on a container-hosted FLAC scope', () => {
  it('shows the reconstructed FLAC stream bytes in both the bit rows and hex highlight', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(getSampleBytes('mkv-vp8-flac')!, 'sample-mkv-flac.mkv')
    const m = fileStore.model
    if (m?.kind !== 'mkv') throw new Error('expected mkv')
    fileStore.openMkvAudioTrack(m.tracks.findIndex((t) => t.codecId === 'A_FLAC'))
    const timeline = useTimelineStore()
    await nextTick()

    const stepIndex = fileStore.timelineSteps.findIndex((s) => s.type === 'flac:sample')
    expect(stepIndex).toBeGreaterThanOrEqual(0)
    timeline.goTo(stepIndex)
    await nextTick()

    const wrapper = mount(BitStreamPanel, { global: { plugins: [pinia] } })
    await flushPromises()
    await nextTick()

    const step = fileStore.timelineSteps[stepIndex]!
    const source = fileStore.timelineBytes!
    expect(source).toBe(fileStore.activeMediaTrackBytes)
    expect(source).not.toBe(fileStore.bytes)
    expect(wrapper.find('[data-testid="bitstream-panel"]').text()).toContain(
      'FLAC bitstream, MSB first',
    )

    // Bit rows read the reconstructed stream, byte for byte.
    const windowStart = Math.max(0, Math.floor(step.bitStart / 8) - 2)
    const rows = wrapper.findAll('[data-testid^="bit-row-"]')
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      const id = row.attributes('data-testid')!
      const offset = Number(id.replace('bit-row-', ''))
      expect(row.text()).toContain(`0x${source[offset]!.toString(16).toUpperCase().padStart(2, '0')}`)
    }
    const firstRow = wrapper.find(`[data-testid="bit-row-${windowStart}"]`)
    expect(firstRow.exists()).toBe(true)

    // The hex highlight resolves to the same source byte, not the MKV
    // container byte at that offset.
    const byteOffset = Math.floor(step.bitStart / 8)
    const rowIndex = Math.floor(byteOffset / 16)
    const hexRow = wrapper.find(`[data-testid="hex-row-${rowIndex}"]`)
    expect(hexRow.exists()).toBe(true)
    expect(hexRow.findAll('.bg-sky-700\\/70').length).toBeGreaterThan(0)
    expect(hexRow.text().toLowerCase()).toContain(
      source[byteOffset]!.toString(16).padStart(2, '0'),
    )
    // Guard against the old bug: the shared bytes really are different.
    expect(fileStore.bytes![byteOffset]).not.toBe(source[byteOffset])
  })
})
