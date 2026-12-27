import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import HexView from '@/components/HexView.vue'

// 100 bytes with recognizable values
const bytes = Uint8Array.from([...Array(100)].map((_, i) => (i * 7 + 3) & 0xff))

/** Mount with a real-ish 288px viewport (jsdom layout is 0×0). */
async function withViewport(
  height: number,
  run: () => void | Promise<void>,
): Promise<void> {
  const proto = HTMLElement.prototype
  const original = Object.getOwnPropertyDescriptor(proto, 'clientHeight')
  Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => height })
  try {
    await run()
  } finally {
    if (original) Object.defineProperty(proto, 'clientHeight', original)
    else delete (proto as { clientHeight?: unknown }).clientHeight
  }
}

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

  it('scrolls large files proportionally and jumps to distant highlights (browser scroll-height cap)', async () => {
    await withViewport(288, async () => {
      // 32 MiB natural layout would be ~42M px — past the browser's
      // ~33.5M px scroll cap. Put recognizable bytes at the far end.
      const big = new Uint8Array(32 * 1024 * 1024)
      const target = 30 * 1024 * 1024
      big[target] = 0xab
      big[target + 1] = 0xcd
      const targetRow = Math.floor(target / 16)

      const wrapper = mount(HexView, {
        props: { bytes: big, highlightStart: 0, highlightEnd: 1, followKey: 0 },
      })
      await wrapper.vm.$nextTick()
      const el = wrapper.find('[data-testid="hex-view"]').element as HTMLElement
      // The spacer is capped below the cross-browser scroll-height ceiling.
      const spacer = el.firstElementChild as HTMLElement
      expect(spacer.style.height).toBe('15000000px')

      // Manual scrolling updates the virtual row window.
      el.scrollTop = 5_000_000
      await wrapper.find('[data-testid="hex-view"]').trigger('scroll')
      await wrapper.vm.$nextTick()
      expect(wrapper.find('[data-testid="hex-row-0"]').exists()).toBe(false)
      expect(wrapper.findAll('[data-testid^="hex-row-"]').length).toBeGreaterThan(4)

      // A timeline move with the SAME byte offset (followKey changes)
      // snaps back after the user scrolled away.
      await wrapper.setProps({ followKey: 1 })
      await wrapper.vm.$nextTick()
      expect(wrapper.find('[data-testid="hex-row-0"]').exists()).toBe(true)
      expect(el.scrollTop).toBe(0)

      // Jumping to a highlight far past the browser's scroll-height cap
      // renders the target row (the old code clamped scrollTop and
      // showed ~26.8 MiB instead, with no highlighted row at all).
      await wrapper.setProps({
        highlightStart: target,
        highlightEnd: target + 2,
        followKey: 2,
      })
      await wrapper.vm.$nextTick()
      const row = wrapper.find(`[data-testid="hex-row-${targetRow}"]`)
      expect(row.exists()).toBe(true)
      expect(row.text()).toContain(target.toString(16).padStart(6, '0'))
      expect(row.text().toLowerCase()).toContain('ab')
      expect(row.findAll('.bg-sky-700\\/70').length).toBe(4) // 2 hex + 2 ascii cells
      expect(el.scrollTop).toBeLessThan(15_000_000)

      // Re-follow after manually scrolling away again.
      el.scrollTop = 500_000
      await wrapper.find('[data-testid="hex-view"]').trigger('scroll')
      await wrapper.vm.$nextTick()
      await wrapper.setProps({ followKey: 3 })
      await wrapper.vm.$nextTick()
      expect(wrapper.find(`[data-testid="hex-row-${targetRow}"]`).exists()).toBe(true)
    })
  })

  it('keeps exact row-per-pixel scrolling when the file is below the cap', async () => {
    await withViewport(288, async () => {
      const medium = Uint8Array.from({ length: 1600 }, (_, i) => i & 0xff)
      const wrapper = mount(HexView, {
        props: { bytes: medium, highlightStart: 0, highlightEnd: 1 },
      })
      await wrapper.vm.$nextTick()
      const el = wrapper.find('[data-testid="hex-view"]').element as HTMLElement
      el.scrollTop = 400 // row 20 at 20px per row
      await wrapper.find('[data-testid="hex-view"]').trigger('scroll')
      await wrapper.vm.$nextTick()
      expect(wrapper.find('[data-testid="hex-row-20"]').exists()).toBe(true)
      expect(wrapper.find('[data-testid="hex-row-19"]').exists()).toBe(false)
    })
  })
})
