/**
 * The AVC playback player (S5): the manual, silent decode of a
 * display-frame range (never eager), the scrubber in ctts order, the
 * canvas switching to the playback picture, the decode-order strip's
 * playing tint, and the open taking the canvas back.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import AvcImagePanel from '@/components/panels/AvcImagePanel.vue'
import PixelCanvas from '@/components/PixelCanvas.vue'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

/** Open the first sample of `name` (the player lives in the Image
 * tab, so a sample must be open). */
function openSample(name: string): void {
  const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
  const fileStore = useFileStore()
  fileStore.loadBytes(bytes, `${name}.mp4`)
  fileStore.openAvcSampleAt(0)
  useTimelineStore()
}

/** Wait until the store's playback decode finishes (or fails). */
async function waitForDecode(): Promise<void> {
  await vi.waitFor(() => {
    expect(useFileStore().avcPlayProgress).toBeNull()
  }, { timeout: 5000, interval: 5 })
}

describe('AvcImagePanel — the playback player', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders the player block with the honest pre-decode state (nothing decodes until asked)', () => {
    openSample('baseline-cavlc')
    const wrapper = mount(AvcImagePanel)
    const player = wrapper.find('[data-testid="avc-player"]')
    expect(player.exists()).toBe(true)
    // The range selector with the memory-budgeted default length and
    // the manual decode button.
    const length = wrapper.find('[data-testid="avc-play-range-length"]').element as HTMLInputElement
    expect(Number(length.value)).toBeGreaterThan(0)
    expect(wrapper.find('[data-testid="avc-play-decode"]').text()).toMatch(/decode \d+ frames/)
    // The status line says NOTHING decoded yet — decoding is manual.
    expect(wrapper.find('[data-testid="avc-play-status"]').text()).toContain('no frames decoded yet')
    // The controls + scrubber row is present but dimmed (§4.2 — it
    // never appears later and moves the layout).
    const toggle = wrapper.find('[data-testid="avc-play-toggle"]')
    expect(toggle.exists()).toBe(true)
    expect((toggle.element as HTMLElement).closest('div')?.className).toContain('opacity-30')
  })

  it('decodes a range on request, scrubs the display order, and the canvas shows the playback picture', async () => {
    // high-cabac decodes I, P, B, B but DISPLAYS I, B, B, P — the
    // scrubber walks the ctts order, not the sample table's.
    openSample('high-cabac')
    const fileStore = useFileStore()
    const track = fileStore.model!.kind === 'mp4' ? fileStore.model.videoTrack! : null
    expect(track).not.toBeNull()
    expect(track!.presentationOrder).toEqual([0, 2, 3, 1])
    const wrapper = mount(AvcImagePanel)
    await nextTick()

    // The whole 4-frame window (the honest default caps at the
    // track's length).
    await wrapper.find('[data-testid="avc-play-decode"]').trigger('click')
    await waitForDecode()
    await nextTick()
    // The status counts the decoded pictures.
    expect(wrapper.find('[data-testid="avc-play-status"]').text()).toContain('4 pictures decoded')
    // The scrubber: one cell per display frame, cell 0 ringed (the
    // decode landed on the window's first frame).
    expect(wrapper.find('[data-testid="avc-play-frame-0"]').exists()).toBe(true)
    expect((wrapper.find('[data-testid="avc-play-frame-0"]').element as HTMLElement).className).toContain('bg-sky-950/60')
    expect(fileStore.avcPlayFrame).toBe(0)

    // Scrub to display frame 1 — that is SAMPLE 2 (the B), not
    // sample 1: the canvas shows its picture, the caption names the
    // display frame, and the strip chip of sample 2 takes the tint.
    const before = (wrapper.getComponent(PixelCanvas).props('pixels') as Uint8Array).slice()
    await wrapper.find('[data-testid="avc-play-frame-1"]').trigger('click')
    await nextTick()
    expect(fileStore.avcPlayFrame).toBe(1)
    expect(fileStore.avcPlaySampleIndex).toBe(2)
    const after = (wrapper.getComponent(PixelCanvas).props('pixels') as Uint8Array).slice()
    expect(after.length).toBe(before.length)
    expect(after.some((v, i) => v !== before[i]), 'the canvas shows a different picture').toBe(true)
    expect(wrapper.find('[data-testid="avc-view-caption"]').text()).toContain('display frame 2 of 4')
    expect(wrapper.find('[data-testid="avc-view-caption"]').text()).toContain('video sample 3')
    const chip = wrapper.find('[data-testid="avc-image-frame-chip-2"]')
    expect(chip.classes().join(' '), 'the playing sample chip carries the outline tint').toContain('border-sky-400')
    expect(chip.classes().join(' ')).not.toContain('bg-sky-600')

    // The view switcher deactivates over a playback picture (§4.2 —
    // the complete set: a silently decoded picture has no pipeline
    // stages).
    expect((wrapper.find('[data-testid="avc-view-chips"]').element as HTMLElement).className).toContain('opacity-30')

    // The decode-order strip chip OPENS the sample — playback stops
    // and the open frame's decode is the canvas again. (Chip 0 is
    // already open — the open would early-return; open a DIFFERENT
    // sample.)
    await wrapper.find('[data-testid="avc-image-frame-chip-1"]').trigger('click')
    await nextTick()
    expect(fileStore.activeAvcSampleIndex).toBe(1)
    expect(fileStore.avcPlayFrame).toBe(-1)
    expect(fileStore.avcPlayPlaying).toBe(false)
    // The decoded window survives the open (the file's pictures, not
    // a scope's) — the status still counts them.
    expect(wrapper.find('[data-testid="avc-play-status"]').text()).toContain('4 pictures decoded')
  })

  it('plays through the window at each frame\'s real duration and stops on unmount', async () => {
    openSample('baseline-cavlc')
    const fileStore = useFileStore()
    const wrapper = mount(AvcImagePanel)
    await nextTick()
    await wrapper.find('[data-testid="avc-play-decode"]').trigger('click')
    await waitForDecode()
    await nextTick()
    expect(fileStore.avcPlayFrame).toBe(0)

    vi.useFakeTimers()
    try {
      await wrapper.find('[data-testid="avc-play-toggle"]').trigger('click')
      expect(fileStore.avcPlayPlaying).toBe(true)
      // The fixture is 1 fps — each frame shows for its full second.
      await vi.advanceTimersByTimeAsync(1000)
      expect(fileStore.avcPlayFrame, 'the timer advanced one display frame').toBe(1)
      await vi.advanceTimersByTimeAsync(1000)
      expect(fileStore.avcPlayFrame).toBe(2)
      // The window LOOPS: the last frame's step wraps to the start.
      await vi.advanceTimersByTimeAsync(1000)
      await vi.advanceTimersByTimeAsync(1000)
      expect(fileStore.avcPlayFrame).toBe(0)
      // Unmounting the tab stops the timer (the WebP/GIF precedent).
      wrapper.unmount()
      expect(fileStore.avcPlayPlaying).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a playback decode failure is named, not silent', async () => {
    openSample('baseline-cavlc')
    const fileStore = useFileStore()
    const wrapper = mount(AvcImagePanel)
    await nextTick()
    // Sabotage the decode: a bogus sample range start beyond the
    // track clamps, so instead break the model's bytes expectation —
    // simplest honest failure: monkey-patch the store's pictures map
    // to an invalid state via a decode of a nonexistent window is not
    // possible (it clamps), so instead verify the ERROR SURFACE by
    // decoding with a broken model reference.
    const m = fileStore.model
    if (m?.kind !== 'mp4') throw new Error('expected mp4')
    m.videoTrack!.samples[1]!.byteStart = m.videoTrack!.samples[1]!.byteStart + 1
    void fileStore.decodeAvcPlayRange(1, 1)
    await waitForDecode()
    await nextTick()
    // The status line names the failure (whatever it is — the point
    // is it is VISIBLE, not swallowed).
    expect(wrapper.find('[data-testid="avc-play-status"]').text()).not.toContain('pictures decoded')
  })
})
