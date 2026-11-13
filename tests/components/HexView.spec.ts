import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import HexView from '@/components/HexView.vue'

// 100 bytes with recognizable values
const bytes = Uint8Array.from([...Array(100)].map((_, i) => (i * 7 + 3) & 0xff))

describe('HexView', () => {
  it('renders some rows of hex bytes', () => {
    const wrapper = mount(HexView, {
      props: { bytes, highlightStart: 0, highlightEnd: 1 },
    })
    const rows = wrapper.findAll('[data-testid^="hex-row-"]')
    expect(rows.length).toBeGreaterThan(4)
    expect(rows[0]!.text()).toContain('000000')
  })

  it('renders the first bytes as hex', () => {
    const wrapper = mount(HexView, {
      props: { bytes, highlightStart: 0, highlightEnd: 1 },
    })
    expect(wrapper.find('[data-testid="hex-row-0"]').text()).toContain('03')
    expect(wrapper.find('[data-testid="hex-row-0"]').text()).toContain('0a')
  })

  it('highlights the bytes of the current range (hex + ascii cells)', async () => {
    const wrapper = mount(HexView, {
      props: { bytes, highlightStart: 2, highlightEnd: 5 },
    })
    await wrapper.vm.$nextTick()
    const highlighted = wrapper.findAll('.bg-sky-700\\/70')
    expect(highlighted.length).toBe(6) // 3 hex cells + 3 ascii cells
  })

  it('renders 16 bytes per row', () => {
    const wrapper = mount(HexView, {
      props: { bytes, highlightStart: 0, highlightEnd: 0 },
    })
    const row = wrapper.find('[data-testid="hex-row-0"]')
    // 16 hex cells + 16 ascii cells
    expect(row.findAll('span span span').length).toBe(0) // structure sanity
    const hexCells = row.findAll('span')[1]!
    expect(hexCells.element.textContent!.replace(/\s/g, '').length).toBe(32)
  })

  it('handles an empty buffer', () => {
    const wrapper = mount(HexView, {
      props: { bytes: new Uint8Array(0), highlightStart: 0, highlightEnd: 0 },
    })
    expect(wrapper.exists()).toBe(true)
  })
})
