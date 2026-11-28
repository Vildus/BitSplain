/**
 * Store- and component-level scope tests for zip entries compressed with
 * the inner codecs (bzip2/zstd/LZMA/xz): opening such an entry switches
 * the workbench into that format's world — the scope model, the blocks,
 * the sidebars and the bit order follow the entry's codec.
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

import BzSidebar from '@/components/BzSidebar.vue'
import ZstdSidebar from '@/components/ZstdSidebar.vue'
import BwtPanel from '@/components/panels/BwtPanel.vue'
import LiteralsPanel from '@/components/panels/LiteralsPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const corpusDir = '/tmp/opencode/zip-methods'

function corpusAvailable(): boolean {
  try {
    return readdirSync(corpusDir).some((name) => name.endsWith('.zip'))
  } catch {
    return false
  }
}

function setup(zipName: string) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  const bytes = new Uint8Array(readFileSync(join(corpusDir, zipName)))
  fileStore.loadBytes(bytes, zipName)
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view, bytes }
}

function entryIndexOf(fileStore: ReturnType<typeof useFileStore>, name: string): number {
  const model = fileStore.model
  if (model?.kind !== 'zip') throw new Error('expected zip')
  const index = model.entries.findIndex((e) => e.name === name)
  expect(index).toBeGreaterThanOrEqual(0)
  return index
}

/** Jump the timeline to the first step of a given type. */
function goToType(timeline: ReturnType<typeof useTimelineStore>, type: string): number {
  for (let i = 0; i < timeline.steps.length; i++) {
    if (timeline.steps[i]!.type === type) {
      timeline.goTo(i)
      return i
    }
  }
  throw new Error(`no ${type} step`)
}

describe.skipIf(!corpusAvailable())('zip inner-codec entry scopes', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('a bzip2 entry switches the scope to the bzip2 world', async () => {
    const { pinia, fileStore, timeline, view } = setup('bzip2.zip')
    expect(fileStore.scopeKind).toBe('zip')

    fileStore.openEntry(entryIndexOf(fileStore, 'text.txt'))
    await nextTick()

    expect(fileStore.scopeKind).toBe('bzip2')
    const scopeModel = fileStore.scopeModel
    expect(scopeModel?.kind).toBe('bzip2')
    if (scopeModel?.kind === 'bzip2') {
      expect(scopeModel.blocks.length).toBe(1)
      expect(scopeModel.fileName).toBe('text.txt')
    }
    // The timeline now walks the entry: bzip2 stream steps, zip framing.
    expect(fileStore.timelineSteps.some((s) => s.type === 'bz:signature')).toBe(true)
    expect(fileStore.timelineSteps.some((s) => s.type === 'zip:local-header-field')).toBe(true)
    // Scope blocks are the bzip2 block; output is the entry's content.
    expect(fileStore.scopeBlocks.length).toBe(1)
    expect(fileStore.scopeOutput.length).toBeGreaterThan(0)

    // The sidebar and the BWT panel render against the inner model.
    goToType(timeline, 'bz:signature')
    const sidebar = mount(BzSidebar, { global: { plugins: [pinia] } })
    expect(sidebar.text()).toContain('stream')
    const bwt = mount(BwtPanel, { global: { plugins: [pinia] } })
    expect(bwt.find('[data-testid="bwt-panel"]').exists() || bwt.text().length > 0).toBe(true)

    // Returning to the container restores the zip scope.
    fileStore.closeEntry()
    await nextTick()
    expect(fileStore.scopeKind).toBe('zip')
    expect(fileStore.timelineSteps.some((s) => s.type === 'bz:signature')).toBe(false)
    void view
  })

  it('a zstd entry switches the scope to the zstd world', async () => {
    const { pinia, fileStore, timeline } = setup('zstd.zip')
    fileStore.openEntry(entryIndexOf(fileStore, 'text.txt'))
    await nextTick()

    expect(fileStore.scopeKind).toBe('zstd')
    const scopeModel = fileStore.scopeModel
    expect(scopeModel?.kind).toBe('zstd')
    if (scopeModel?.kind === 'zstd') {
      expect(scopeModel.frames.length).toBe(1)
      expect(scopeModel.frames[0]!.blocks.length).toBeGreaterThanOrEqual(1)
    }
    expect(fileStore.scopeBlocks.length).toBeGreaterThanOrEqual(1)

    const sidebar = mount(ZstdSidebar, { global: { plugins: [pinia] } })
    expect(sidebar.text()).toContain('Frame #0')

    // The literals panel finds the block's literals section (via the
    // selected block + the scope model's step log).
    goToType(timeline, 'zstd:block-header')
    const literals = mount(LiteralsPanel, { global: { plugins: [pinia] } })
    expect(literals.text().length).toBeGreaterThan(0)
  })

  it('an LZMA entry exposes the model header to the scope', async () => {
    const { fileStore } = setup('lzma.zip')
    fileStore.openEntry(entryIndexOf(fileStore, 'text.txt'))
    await nextTick()

    expect(fileStore.scopeKind).toBe('lzma')
    const scopeModel = fileStore.scopeModel
    expect(scopeModel?.kind).toBe('lzma')
    if (scopeModel?.kind === 'lzma') {
      expect(scopeModel.header.lc).toBe(3)
      expect(scopeModel.header.pb).toBe(2)
      expect(scopeModel.header.uncompressedSize).toBeGreaterThan(0)
    }
    // The LZMA data header steps are part of the entry's timeline.
    expect(
      fileStore.timelineSteps.filter((s) => s.type === 'zip:lzma-header-field').length,
    ).toBe(4)
  })

  it('an xz entry exposes streams and chunk blocks', async () => {
    const { fileStore } = setup('xz.zip')
    fileStore.openEntry(entryIndexOf(fileStore, 'text.txt'))
    await nextTick()

    expect(fileStore.scopeKind).toBe('xz')
    const scopeModel = fileStore.scopeModel
    expect(scopeModel?.kind === 'xz').toBe(true)
    expect(fileStore.scopeBlocks.length).toBeGreaterThanOrEqual(1)
    expect(fileStore.timelineSteps.some((s) => s.type === 'xz:stream-start')).toBe(true)
  })

  it('stored and DEFLATE entries keep the classic zip scope', async () => {
    const { fileStore } = setup('mixed.zip')
    fileStore.openEntry(entryIndexOf(fileStore, 'deflate.txt'))
    await nextTick()
    expect(fileStore.scopeKind).toBe('zip')
    expect(fileStore.scopeModel?.kind).toBe('zip')
    expect(fileStore.scopeBlocks.length).toBeGreaterThanOrEqual(1) // deflate blocks
  })
})
