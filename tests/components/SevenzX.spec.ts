import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import SevenzSidebar from '@/components/SevenzSidebar.vue'
import SevenzFolderDetail from '@/components/SevenzFolderDetail.vue'
import SevenzFilesPanel from '@/components/panels/SevenzFilesPanel.vue'
import LzmaModelPanel from '@/components/panels/LzmaModelPanel.vue'
import { getSampleBytes } from '../helpers/sample-bytes'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

function setup(sampleId = '7z-solid') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.7z')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
}

describe('file store wiring for 7z', () => {
  it('parses the container eagerly and decodes folder 0 automatically', () => {
    const { fileStore } = setup()
    expect(fileStore.status).toBe('ready')
    expect(fileStore.is7z).toBe(true)
    const model = fileStore.model
    if (model?.kind !== '7z') throw new Error('expected 7z')
    expect(model.error).toBeUndefined()
    // The solid sample: one folder, three files + the src/ directory.
    expect(model.info.streams!.folders).toHaveLength(1)
    expect(model.info.files.map((f) => f.name)).toEqual(['src', 'src/blob.bin', 'src/notes.txt', 'src/runs.txt'])
    // Folder 0 decoded on load, with the file table resolved.
    expect(fileStore.activeSevenzFolder).not.toBeNull()
    expect(fileStore.activeSevenzFolder!.files).toHaveLength(3)
    expect(fileStore.activeSevenzFolder!.crcOk).toBe(true)
    // The timeline scope = container steps (incl. the encoded-header
    // decode) + the folder's steps.
    expect(fileStore.timelineSteps.length).toBeGreaterThan(model.steps.length)
    expect(fileStore.scopeOutput.length).toBe(fileStore.activeSevenzFolder!.unpackSize)
  })

  it('the non-solid sample has one folder per file and opens them on demand', () => {
    const { fileStore } = setup('7z-nonsolid')
    const model = fileStore.model
    if (model?.kind !== '7z') throw new Error('expected 7z')
    expect(model.info.streams!.folders).toHaveLength(3)
    fileStore.openSevenzFolderAt(2)
    expect(fileStore.activeSevenzFolder!.index).toBe(2)
    // Folder 0 is still cached; folder 1 was never opened.
    expect(model.folders.has(0)).toBe(true)
    expect(model.folders.has(1)).toBe(false)
    expect(fileStore.activeSevenzFolder!.crcOk).toBe(true)
  })

  it('the Model tab probability grids replay from the 7z LZMA steps', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })
    // Jump deep into the LZMA decode: the grids adapt.
    timeline.goTo(Math.floor(timeline.steps.length * 0.9))
    await nextTick()
    const cells = wrapper.findAll('[data-testid="model-panel"] div[style*="rgb"]')
    expect(cells.length).toBeGreaterThan(1000)
    // The header readout shows the 7z coder's lc/lp/pb (3/0/2 defaults).
    expect(wrapper.text()).toContain('lc 3')
  })
})

describe('SevenzSidebar', () => {
  it('lists folders with methods and the file table', () => {
    const { pinia } = setup('7z-nonsolid')
    const wrapper = mount(SevenzSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="7z-sidebar"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('7 folders'.replace('7 ', '3 '))
    expect(wrapper.text()).toContain('folder #2')
    expect(wrapper.text()).toContain('LZMA2')
    expect(wrapper.text()).toContain('📄 src/runs.txt')
    expect(wrapper.text()).toContain('📁 src')
  })

  it('folder buttons open the folder and jump the timeline', async () => {
    const { pinia, fileStore, timeline } = setup('7z-nonsolid')
    const wrapper = mount(SevenzSidebar, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="block-0-2"]').trigger('click')
    await nextTick()
    expect(fileStore.activeSevenzFolder!.index).toBe(2)
    expect(timeline.current).toBeGreaterThanOrEqual(fileStore.activeSevenzFolder!.stepStart)
  })
})

describe('SevenzFolderDetail (Blocks & Codes)', () => {
  it('renders the coder chain, substream strip and file table', () => {
    const { fileStore } = setup()
    const folder = fileStore.activeSevenzFolder!
    const wrapper = mount(SevenzFolderDetail, { props: { folder } })
    expect(wrapper.find('[data-testid="7z-folder-detail"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('LZMA')
    expect(wrapper.text()).toContain('substreams')
    expect(wrapper.findAll('[data-testid="7z-substream-strip"] > span').length).toBe(3)
    expect(wrapper.text()).toContain('src/notes.txt')
    expect(wrapper.text()).toContain('CRC ✓')
  })
})

describe('SevenzFilesPanel (Files tab)', () => {
  it('lists every entry with folder, method and CRC; decode jumps', async () => {
    const { pinia, fileStore, timeline } = setup('7z-nonsolid')
    const wrapper = mount(SevenzFilesPanel, { global: { plugins: [pinia] } })
    const rows = wrapper.findAll('[data-testid="7z-file-table"] tbody tr')
    expect(rows.length).toBe(4)
    expect(wrapper.text()).toContain('LZMA2')
    // The last file's decode button opens its folder and jumps to the
    // file's verification step.
    const buttons = wrapper.findAll('button')
    await buttons[buttons.length - 1]!.trigger('click')
    await nextTick()
    expect(fileStore.activeSevenzFolder!.index).toBe(2)
    const step = timeline.steps[timeline.current]
    expect(step?.type).toBe('7z:file')
  })
})
