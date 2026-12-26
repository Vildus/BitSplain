import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'

import ScopeBreadcrumb from '@/components/ScopeBreadcrumb.vue'
import ZipSidebar from '@/components/ZipSidebar.vue'
import ZipFilesPanel from '@/components/panels/ZipFilesPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { createPinia, setActivePinia } from 'pinia'

import { buildZip } from '../helpers/zip'

const enc = new TextEncoder()

function setupZip() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(
    buildZip([
      { name: 'alpha.txt', data: enc.encode('alpha content alpha content') },
      { name: 'beta.bin', data: new Uint8Array(64).map((_, i) => i), method: 0 },
    ]),
    'fixture.zip',
  )
  return { pinia, fileStore }
}

describe('ZipSidebar', () => {
  it('lists the container and all entries with method badges', () => {
    const { pinia } = setupZip()
    const wrapper = mount(ZipSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="zip-container-button"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="zip-entry-0"]').text()).toContain('alpha.txt')
    expect(wrapper.find('[data-testid="zip-entry-0"]').text()).toContain('DEFLATE')
    expect(wrapper.find('[data-testid="zip-entry-1"]').text()).toContain('stored')
    expect(wrapper.text()).toContain('not decoded')
  })

  it('labels every known method by name, not by number', () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    const methods = [0, 8, 12, 14, 20, 93, 95, 98, 77]
    fileStore.loadBytes(
      buildZip(methods.map((method, i) => ({ name: `f${i}.txt`, data: enc.encode('x'), method }))),
      'methods.zip',
    )
    const wrapper = mount(ZipSidebar, { global: { plugins: [pinia] } })
    const labels = ['stored', 'DEFLATE', 'bzip2', 'LZMA', 'Zstandard', 'Zstandard', 'XZ', 'PPMd', 'unknown (77)']
    methods.forEach((method, i) => {
      const badge = wrapper.find(`[data-testid="zip-method-${i}"]`)
      expect(badge.text(), `method ${method}`).toBe(labels[i])
      expect(badge.attributes('data-supported')).toBe(i < 7 ? 'true' : 'false')
    })
  })

  it('clicking an entry decodes it and shows its blocks', async () => {
    const { pinia, fileStore } = setupZip()
    const wrapper = mount(ZipSidebar, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="zip-entry-0"]').trigger('click')
    expect(fileStore.activeEntry).toBe(0)
    expect(fileStore.activeZipEntry?.decoded).toBeDefined()
    // Blocks of the open entry render under it.
    expect(wrapper.find('[data-testid="block-0-0"]').exists()).toBe(true)
    // The open entry shows its step count instead of "not decoded"
    // (the other entry legitimately still says it).
    expect(wrapper.find('[data-testid="zip-entry-0"]').text()).not.toContain('not decoded')
  })

  it('the container button returns to the listing scope', async () => {
    const { pinia, fileStore } = setupZip()
    const wrapper = mount(ZipSidebar, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="zip-entry-0"]').trigger('click')
    await wrapper.find('[data-testid="zip-container-button"]').trigger('click')
    expect(fileStore.activeEntry).toBeNull()
  })

  it('shows errors on entries that failed to decode', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(
      buildZip([{ name: 'bad.bin', data: enc.encode('will fail'), method: 12 }]),
      'bad.zip',
    )
    const wrapper = mount(ZipSidebar, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="zip-entry-0"]').trigger('click')
    expect(wrapper.text()).toContain('✗ error')
  })
})

describe('ZipFilesPanel', () => {
  it('renders the central directory table with metadata', () => {
    const { pinia } = setupZip()
    const wrapper = mount(ZipFilesPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="files-row-0"]').text()).toContain('alpha.txt')
    expect(wrapper.text()).toContain('unzip -l')
    expect(wrapper.text()).toContain('crc-32')
  })

  it('the decode button opens the entry lazily', async () => {
    const { pinia, fileStore } = setupZip()
    const wrapper = mount(ZipFilesPanel, { global: { plugins: [pinia] } })
    const button = wrapper.find('[data-testid="files-row-0"] button')
    expect(button.text()).toContain('decode')
    await button.trigger('click')
    expect(fileStore.activeEntry).toBe(0)
    await nextTick()
    expect(wrapper.find('[data-testid="files-row-0"] button').text()).toContain('re-open')
  })
})

describe('ScopeBreadcrumb', () => {
  it('shows the container hint before an entry is opened', () => {
    const { pinia } = setupZip()
    const wrapper = mount(ScopeBreadcrumb, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('container — listing steps')
  })

  it('shows the entry name and links back to the container', async () => {
    const { pinia, fileStore } = setupZip()
    fileStore.openEntry(0)
    const wrapper = mount(ScopeBreadcrumb, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('alpha.txt')
    await wrapper.find('[data-testid="breadcrumb-container"]').trigger('click')
    expect(fileStore.activeEntry).toBeNull()
  })
})
