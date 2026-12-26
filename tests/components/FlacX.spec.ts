import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import AudioPanel from '@/components/panels/AudioPanel.vue'
import FlacFrameDetail from '@/components/FlacFrameDetail.vue'
import FlacSidebar from '@/components/FlacSidebar.vue'
import { decodeFlac } from '@/lib/flac/flac-model'
import { parseFrameHeader } from '@/lib/flac/frame-header'
import { getSampleBytes } from '../helpers/sample-bytes'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

function setup(sampleId = 'flac-chords') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.flac')
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

/** A valid FLAC whose first subframe header carries a reserved type. */
function brokenSubframeFlac(): Uint8Array {
  const original = getSampleBytes('flac-chords')!
  const probe = decodeFlac(original, 'probe.flac')
  const frame = probe.container.frames[0]!
  const header = parseFrameHeader(original, frame.byteOffset, original.length, {
    sampleRate: probe.container.streamInfo.sampleRate,
    bitDepth: probe.container.streamInfo.bitDepth,
    channels: probe.container.streamInfo.channels,
    maxBlockSize: probe.container.streamInfo.maxBlockSize,
  })
  const bytes = original.slice()
  bytes[header.headerEnd + 1] = 0b00000100 // padding 0, reserved type 000010, wasted flag 0
  return bytes
}

describe('file store wiring for FLAC', () => {
  it('parses the container eagerly and decodes segment 0 automatically', () => {
    const { fileStore } = setup()
    expect(fileStore.status).toBe('ready')
    expect(fileStore.isFlac).toBe(true)
    expect(fileStore.model?.kind).toBe('flac')
    const model = fileStore.model
    if (model?.kind !== 'flac') throw new Error('expected flac')
    expect(model.container.frames.length).toBeGreaterThan(3)
    expect(model.container.streamInfo.sampleRate).toBe(44100)
    // Segment 0 decoded on load.
    expect(fileStore.activeFlacSegment).not.toBeNull()
    expect(fileStore.activeFlacSegment!.frames.length).toBe(4)
    expect(fileStore.timelineSteps.length).toBeGreaterThan(1000)
    expect(fileStore.scopeOutput.length).toBe(4 * 4096 * 2 * 2) // 4 frames stereo 16-bit
    expect(fileStore.scopeBlocks.length).toBe(4)
    expect(fileStore.outputMeta).not.toBeNull()
  })

  it('openFlacSegmentAt decodes other segments and caches them', () => {
    const { fileStore } = setup()
    const model = fileStore.model
    if (model?.kind !== 'flac') throw new Error('expected flac')
    const frameCount = model.container.frames.length
    fileStore.openFlacSegmentAt(frameCount - 1) // last frame → last segment
    const last = fileStore.activeFlacSegment!
    expect(last.index).toBe(Math.floor((frameCount - 1) / 4))
    fileStore.openFlacSegmentAt(0)
    expect(fileStore.activeFlacSegment!.index).toBe(0)
    // The last segment is still cached.
    fileStore.openFlacSegmentAt(frameCount - 1)
    expect(fileStore.activeFlacSegment!).toBe(last)
  })

  it('setFlacSegmentSize re-decodes the current position', () => {
    const { fileStore } = setup()
    fileStore.setFlacSegmentSize(1)
    expect(fileStore.flacSegmentSize).toBe(1)
    expect(fileStore.activeFlacSegment!.frames.length).toBe(1)
    fileStore.setFlacSegmentSize(128)
    const model = fileStore.model
    if (model?.kind !== 'flac') throw new Error('expected flac')
    expect(fileStore.activeFlacSegment!.frames.length).toBe(model.container.frames.length)
  })

  it('every sample step writes PCM consistent with its value (replay integrity)', () => {
    const { fileStore } = setup()
    const seg = fileStore.activeFlacSegment!
    const bytesPerSample = 2
    const channels = 2
    let checked = 0
    for (const step of seg.steps) {
      if (step.type !== 'flac:sample' || step.kind === 'constant') continue
      checked++
      const at = step.outputStart
      const value =
        seg.pcm[at]! | (seg.pcm[at + 1]! << 8)
      const signed = (value ^ 0x8000) - 0x8000
      expect(signed, `frame ${step.frameIndex} ch ${step.channel} idx ${step.index}`).toBe(
        step.outputValue,
      )
    }
    expect(checked).toBeGreaterThan(1000)
    void bytesPerSample
    void channels
  })
})

describe('FlacSidebar', () => {
  it('shows a lazy segment decode error instead of a dead panel', () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(brokenSubframeFlac(), 'broken.flac')
    const wrapper = mount(FlacSidebar, { global: { plugins: [pinia] } })
    expect(fileStore.status).toBe('ready')
    expect(fileStore.activeFlacSegment).toBeNull()
    expect(wrapper.find('[data-testid="flac-open-error"]').text()).toContain(
      'invalid subframe type 0b10',
    )
  })

  it('lists metadata blocks, the scrubber and the segment frames', () => {
    const { pinia } = setup()
    const wrapper = mount(FlacSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="segment-scrubber"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('STREAMINFO')
    expect(wrapper.text()).toContain('frames in this segment')
    expect(wrapper.text()).toContain('frames/segment:')
    // Frame buttons exist for the active segment.
    expect(wrapper.findAll('[data-testid^="block-0-"]').length).toBe(4)
  })

  it('frame buttons jump the timeline on EVERY segment (the local-index bug)', async () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(FlacSidebar, { global: { plugins: [pinia] } })
    // Open a later segment (frames 4-7; global indices differ from local).
    fileStore.openFlacSegmentAt(5)
    await nextTick()
    const seg = fileStore.activeFlacSegment!
    expect(seg.frames.length).toBeGreaterThan(0)
    const target = seg.frames[seg.frames.length - 1]!
    await wrapper.find(`[data-testid="block-0-${target.index}"]`).trigger('click')
    // The timeline jumps to that frame's first step (the old code silently
    // failed: it looked up the segment-LOCAL index in a global-keyed list).
    expect(timeline.current).toBe(target.stepStart)
  })
})

describe('FlacFrameDetail', () => {
  it('shows subframes, LPC coefficients and Rice partitions', () => {
    const { fileStore } = setup()
    const frame = fileStore.activeFlacSegment!.frames[0]!
    const wrapper = mount(FlacFrameDetail, { props: { frame } })
    expect(wrapper.find('[data-testid="flac-frame-detail"]').exists()).toBe(true)
    expect(wrapper.text()).toContain(`Frame #${frame.index}`)
    // The Rice partition grid renders one cell per partition.
    const cells = wrapper.findAll('[data-testid="rice-partition-grid"] > div')
    expect(cells.length).toBe(frame.subframes.reduce((n, s) => n + s.partitions.length, 0))
  })
})

describe('AudioPanel', () => {
  it('renders the readout, play button and hover hint', () => {
    const { pinia } = setup()
    const wrapper = mount(AudioPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="audio-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="waveform-canvas"]').exists()).toBe(true)
    expect(wrapper.get('[data-testid="play-button"]').text()).toContain('play segment')
    expect(wrapper.text()).toContain('44,100 Hz')
    // The decoded-progress computed tracks the timeline.
    const timeline = useTimelineStore()
    timeline.goTo(timeline.steps.length - 1)
    expect(wrapper.text()).toContain('samples')
  })

  it('the silence sample shows a flat constant decode with few steps', () => {
    const { pinia } = setup('flac-silence')
    const wrapper = mount(AudioPanel, { global: { plugins: [pinia] } })
    const fileStore = useFileStore()
    expect(fileStore.timelineSteps.length).toBeLessThan(100)
    expect(wrapper.text()).toContain('samples')
  })
})
