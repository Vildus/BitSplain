import { mount } from '@vue/test-utils'
import { crc32 } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import GzipHeaderCard from '@/components/GzipHeaderCard.vue'
import { decodeAll } from '@/lib/model'
import { gzipModel, setupStores } from '../helpers/store-helpers'

describe('GzipHeaderCard', () => {
  it('renders the standard header fields', () => {
    const { fileStore } = setupStores()
    const member = gzipModel(fileStore).members[0]!
    const wrapper = mount(GzipHeaderCard, { props: { member } })
    expect(wrapper.find('[data-testid="header-field-magic"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="header-field-CM"]').text()).toContain('8')
    expect(wrapper.find('[data-testid="header-field-MTIME"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('1F 8B')
  })

  it('shows verified trailer status for a valid member', () => {
    const { fileStore } = setupStores()
    const member = gzipModel(fileStore).members[0]!
    const wrapper = mount(GzipHeaderCard, { props: { member } })
    const trailer = wrapper.find('[data-testid="trailer-status"]').text()
    expect(trailer).toContain('CRC-32')
    expect(trailer).toContain('✓ verified')
    expect(trailer).toContain('ISIZE')
  })

  it('flags a CRC mismatch', () => {
    const gz = Uint8Array.from(setupStores().fileStore.bytes!)
    gz[gz.length - 8] ^= 0xff
    const model = decodeAll(gz, 'corrupt.gz')
    const member = model.members[0]!
    const wrapper = mount(GzipHeaderCard, { props: { member } })
    expect(wrapper.find('[data-testid="trailer-status"]').text()).toContain('✗ MISMATCH')
  })

  it('renders optional header fields when present', () => {
    // Build a gz with FNAME + FEXTRA + FCOMMENT + FHCRC by splicing a custom header.
    const { fileStore } = setupStores()
    const body = fileStore.bytes!.subarray(10)
    const header: number[] = [0x1f, 0x8b, 0x08, 0x1f, 0, 0, 0, 0, 0x00, 0x03]
    header.push(0x04, 0x00, 0x42, 0x43, 0x02, 0x00) // FEXTRA
    for (const ch of 'custom-name.txt') header.push(ch.charCodeAt(0))
    header.push(0)
    for (const ch of 'a comment') header.push(ch.charCodeAt(0))
    header.push(0)
    const fhcrc = crc32(Buffer.from(header)) & 0xffff
    header.push(fhcrc & 0xff, (fhcrc >> 8) & 0xff)
    const model = decodeAll(Uint8Array.from([...header, ...body]), 'full.gz')
    const member = model.members[0]!
    const wrapper = mount(GzipHeaderCard, { props: { member } })
    expect(wrapper.find('[data-testid="header-field-FNAME"]').text()).toContain('custom-name.txt')
    expect(wrapper.find('[data-testid="header-field-FEXTRA"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="header-field-FCOMMENT"]').text()).toContain('a comment')
    expect(wrapper.find('[data-testid="header-field-FHCRC"]').exists()).toBe(true)
  })

  it('shows decode errors on the member', () => {
    const { fileStore } = setupStores()
    const member = { ...gzipModel(fileStore).members[0]!, error: 'kaboom' }
    const wrapper = mount(GzipHeaderCard, { props: { member } })
    expect(wrapper.text()).toContain('kaboom')
  })
})
