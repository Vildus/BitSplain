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

  it('groups hex digits into byte pairs with gaps only between bytes', () => {
    const wrapper = mount(HexView, {
      props: { bytes, highlightStart: 0, highlightEnd: 0 },
    })
    const row = wrapper.find('[data-testid="hex-row-0"]')
    const hexContainer = row.findAll('span')[1]!

    // No letter-spacing: it adds gaps after every digit, which visually
    // regroups pairs ("1 e6 a3 4" instead of "1e 6a 34").
    expect(hexContainer.classes()).not.toContain('tracking-widest')
    expect(hexContainer.classes()).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^tracking-/)]),
    )

    // Each byte cell is a fixed 2ch block holding exactly two hex digits.
    const byteCells = [...hexContainer.element.children].filter(
      (el) => (el as HTMLElement).classList.contains('w-[2ch]'),
    )
    expect(byteCells.length).toBe(16)
    for (const cell of byteCells) {
      expect(cell.textContent).toMatch(/^[0-9a-f]{2}$/)
    }

    // Byte separators sit between cells (15 gaps + a wider mid-row word gap).
    const separators = [...hexContainer.element.children].filter(
      (el) => (el as HTMLElement).classList.contains('w-[0.6ch]'),
    )
    expect(separators.length).toBe(14) // 15 between-byte gaps minus the wide one
    const wordGaps = [...hexContainer.element.children].filter(
      (el) => (el as HTMLElement).classList.contains('w-[1.25ch]'),
    )
    expect(wordGaps.length).toBe(1)
  })

  it('handles an empty buffer', () => {
    const wrapper = mount(HexView, {
      props: { bytes: new Uint8Array(0), highlightStart: 0, highlightEnd: 0 },
    })
    expect(wrapper.exists()).toBe(true)
  })
})
