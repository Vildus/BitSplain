/**
 * The AVC Playback tab (S5, its own tab per the user's decision): the
 * tab exists as soon as the file has an AVC video track (NO sample
 * open), the manual silent decode of a display-frame range, the
 * scrubber in ctts order, the big canvas, the thumbnails (click =
 * open that frame's decode — the jump to the Image tab), and the
 * real-duration play loop.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import AvcPlaybackPanel from '@/components/panels/AvcPlaybackPanel.vue'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

/** Load `name` WITHOUT opening any sample — the tab's whole point. */
function loadFile(name: string): void {
  const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
  const fileStore = useFileStore()
  fileStore.loadBytes(bytes, `${name}.mp4`)
}

/** Wait until the store's playback decode finishes (or fails). */
async function waitForDecode(): Promise<void> {
  await vi.waitFor(() => {
    expect(useFileStore().avcPlayProgress).toBeNull()
  }, { timeout: 5000, interval: 5 })
}

describe('AvcPlaybackPanel — the Playback tab', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders with NO sample open, in its honest pre-decode state', () => {
    loadFile('baseline-cavlc')
    const fileStore = useFileStore()
    expect(fileStore.activeAvcSampleIndex).toBe(-1)
    const wrapper = mount(AvcPlaybackPanel)
    expect(wrapper.find('[data-testid="avc-playback-panel"]').exists()).toBe(true)
    // The range selector with the memory-budgeted default length and
    // the manual decode button.
    const length = wrapper.find('[data-testid="avc-play-range-length"]').element as HTMLInputElement
    expect(Number(length.value)).toBeGreaterThan(0)
    expect(wrapper.find('[data-testid="avc-play-decode"]').text()).toMatch(/decode \d+ frames/)
    // The status line says NOTHING decoded yet — decoding is manual.
    expect(wrapper.find('[data-testid="avc-play-status"]').text()).toContain('no frames decoded yet')
    // The controls row is present but dimmed (§4.2 — it never
    // appears later and moves the layout); the canvas region shows
    // the empty note.
    const toggle = wrapper.find('[data-testid="avc-play-toggle"]')
    expect(toggle.exists()).toBe(true)
    expect((toggle.element as HTMLElement).closest('div')?.className).toContain('opacity-30')
    expect(wrapper.find('[data-testid="avc-playback-empty"]').text()).toContain('no frame shown yet')
    // The thumbnail region exists empty (never appears later).
    expect(wrapper.find('[data-testid="avc-playback-thumbs"]').text()).toContain('no decoded frames yet')
  })

  it('decodes a range on request, scrubs the display order, and shows the picture + thumbnails', async () => {
    // high-cabac decodes I, P, B, B but DISPLAYS I, B, B, P — the
    // scrubber and thumbnails walk the ctts order.
    loadFile('high-cabac')
    const fileStore = useFileStore()
    const track = fileStore.model!.kind === 'mp4' ? fileStore.model.videoTrack! : null
    expect(track).not.toBeNull()
    expect(track!.presentationOrder).toEqual([0, 2, 3, 1])
    const wrapper = mount(AvcPlaybackPanel)
    await nextTick()

    await wrapper.find('[data-testid="avc-play-decode"]').trigger('click')
    await waitForDecode()
    await nextTick()
    expect(wrapper.find('[data-testid="avc-play-status"]').text()).toContain('4 pictures decoded')
    // The scrubber landed on display frame 1 (0-based 0).
    expect(fileStore.avcPlayFrame).toBe(0)
    expect((wrapper.find('[data-testid="avc-play-frame-0"]').element as HTMLElement).className).toContain('bg-sky-950/60')
    // The big canvas shows the picture (not the empty note) and the
    // caption names the display frame. The canvas wrapper is a FLEX
    // COLUMN (a real regression: a plain block let PixelCanvas's
    // flex-1 root collapse and the canvas rendered 1px tall —
    // "always empty").
    const canvasWrapper = wrapper.find('[data-testid="avc-playback-canvas"]')
    expect(canvasWrapper.exists()).toBe(true)
    expect(canvasWrapper.classes()).toContain('flex-col')
    expect(wrapper.find('[data-testid="avc-playback-empty"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="avc-playback-caption"]').text()).toContain('display frame 1 of 4')
    // The toolbar's hint is overridden honestly — no pixel-click
    // jump promise on a picture that has nothing to jump to.
    expect(canvasWrapper.find('[data-testid="canvas-toolbar"]').text()).not.toContain('click a pixel to jump')

    // The thumbnails: one per decoded display frame (4), in display
    // order — thumb 1 is display frame 2 = VIDEO SAMPLE 3 (a B).
    const thumbs = wrapper.findAll('[data-testid^="avc-thumb-"]')
    expect(thumbs.length).toBe(4)
    expect(thumbs[1]!.attributes('data-testid')).toBe('avc-thumb-1')
    expect(thumbs[1]!.attributes('title')).toContain('video sample 3')
    expect(thumbs[1]!.attributes('title')).toContain('B frame')
    // Every thumbnail carries an image element (jsdom's canvas is a
    // stub, so the data URL itself is pinned by the e2e in a real
    // browser — the DPB strip's precedent).
    for (const t of thumbs) expect(t.find('img').exists()).toBe(true)

    // Scrub to display frame 2 — the canvas shows it, the caption
    // names it, and the thumbnail ring follows.
    await wrapper.find('[data-testid="avc-play-frame-1"]').trigger('click')
    await nextTick()
    expect(fileStore.avcPlayFrame).toBe(1)
    expect(fileStore.avcPlaySampleIndex).toBe(2)
    expect(wrapper.find('[data-testid="avc-playback-caption"]').text()).toContain('display frame 2 of 4')
    expect((wrapper.find('[data-testid="avc-thumb-1"]').element as HTMLElement).className).toContain('border-sky-400')
  })

  it('a thumbnail click OPENS that frame\'s decode and jumps to the Image tab', async () => {
    loadFile('high-cabac')
    const fileStore = useFileStore()
    const viewStore = useViewStore()
    viewStore.setTab('playback')
    const wrapper = mount(AvcPlaybackPanel)
    await nextTick()
    await wrapper.find('[data-testid="avc-play-decode"]').trigger('click')
    await waitForDecode()
    await nextTick()

    // Thumbnail 1 = display frame 2 = video sample 2 (0-based). The
    // click opens it — the sidebar's behavior — and switches tabs.
    expect(viewStore.activeTab).toBe('playback')
    await wrapper.find('[data-testid="avc-thumb-1"]').trigger('click')
    await nextTick()
    expect(fileStore.activeAvcSampleIndex).toBe(2)
    expect(viewStore.activeTab).toBe('image')
    expect(fileStore.avcPlayFrame).toBe(-1)
    expect(fileStore.avcPlayPlaying).toBe(false)
    // The decoded window survives the open.
    expect(fileStore.avcPlayPictures.size).toBe(4)
    // The timeline walks the opened sample's steps.
    const timeline = useTimelineStore()
    expect(timeline.steps.some((s) => s.type === 'avc:mb')).toBe(true)
  })

  it('plays through the window at each frame\'s real duration and stops on unmount', async () => {
    loadFile('baseline-cavlc')
    const fileStore = useFileStore()
    const wrapper = mount(AvcPlaybackPanel)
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

  it('plays through an MKV track the same way (the mp4-guard regression: the timer ticked, the frame never moved)', async () => {
    const mkvDir = ensureCorpus('mkv-corpus', () => {
      runScript('make-mkv-corpus.py')
    })
    const bytes = new Uint8Array(readFileSync(join(mkvDir, 'mkv-avc-opus.mkv')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'mkv-avc-opus.mkv')
    expect(fileStore.activeAvcVideoTrack).not.toBeNull()
    const wrapper = mount(AvcPlaybackPanel)
    await nextTick()
    await wrapper.find('[data-testid="avc-play-decode"]').trigger('click')
    await waitForDecode()
    await nextTick()
    expect(fileStore.avcPlayFrame).toBe(0)

    vi.useFakeTimers()
    try {
      await wrapper.find('[data-testid="avc-play-toggle"]').trigger('click')
      expect(fileStore.avcPlayPlaying).toBe(true)
      // The MKV fixture is 5 fps — each frame shows for its 200 ms.
      await vi.advanceTimersByTimeAsync(200)
      expect(fileStore.avcPlayFrame, 'the timer advanced one display frame on an MKV too').toBe(1)
      await vi.advanceTimersByTimeAsync(200)
      expect(fileStore.avcPlayFrame).toBe(2)
      // Unmounting the tab stops the timer.
      wrapper.unmount()
      expect(fileStore.avcPlayPlaying).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a playback decode failure is named, not silent', async () => {
    loadFile('baseline-cavlc')
    const fileStore = useFileStore()
    const wrapper = mount(AvcPlaybackPanel)
    await nextTick()
    // Break the model's sample table so the decode fails loudly.
    const m = fileStore.model
    if (m?.kind !== 'mp4') throw new Error('expected mp4')
    m.videoTrack!.samples[1]!.byteStart = m.videoTrack!.samples[1]!.byteStart + 1
    void fileStore.decodeAvcPlayRange(1, 1)
    await waitForDecode()
    await nextTick()
    expect(wrapper.find('[data-testid="avc-play-status"]').text()).not.toContain('pictures decoded')
  })
})
