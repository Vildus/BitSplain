import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import FileDropzone from '@/components/FileDropzone.vue'

function makeDropEvent(files: File[]): Event {
  const event = new Event('drop')
  Object.defineProperty(event, 'dataTransfer', { value: { files } })
  return event
}

describe('FileDropzone', () => {
  it('emits the chosen file from the input', async () => {
    const wrapper = mount(FileDropzone)
    const input = wrapper.find('input[type="file"]')
    const file = new File(['x'], 'x.gz')
    Object.defineProperty(input.element, 'files', { value: [file] })
    await input.trigger('change')
    expect(wrapper.emitted('file')).toHaveLength(1)
    expect(wrapper.emitted('file')![0]).toEqual([file])
  })

  it('emits a dropped file', async () => {
    const wrapper = mount(FileDropzone)
    const file = new File(['y'], 'y.gz')
    const zone = wrapper.find('[data-testid="dropzone"]')
    await zone.element.dispatchEvent(makeDropEvent([file]))
    expect(wrapper.emitted('file')![0]).toEqual([file])
  })

  it('renders a file input restricted to gzip', () => {
    const wrapper = mount(FileDropzone)
    expect(wrapper.find('input[type="file"]').attributes('accept')).toContain('gz')
  })
})
