import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import BitStream from '@/components/BitStream.vue'

// byte 0 = 0xB5 = 10110101b (bits LSB-first: 1,0,1,0,1,1,0,1)
const bytes = Uint8Array.from([0xb5, 0x31, 0xff, 0x00, 0x5a, 0xc3, 0x11, 0x7e, 0x90, 0x0f])

describe('BitStream', () => {
  it('renders a window of byte rows with 8 bits each', () => {
    const wrapper = mount(BitStream, {
      props: { bytes, bitStart: 16, bitEnd: 20 },
    })
    const rows = wrapper.findAll('[data-testid^="bit-row-"]')
    expect(rows.length).toBeGreaterThan(4)
    expect(rows[0]!.findAll('td').length).toBeGreaterThanOrEqual(9) // offset + 8 bits + hex
  })

  it('shows bits in LSB-first order within each byte', () => {
    const wrapper = mount(BitStream, {
      props: { bytes, bitStart: 8, bitEnd: 9 }, // window starts at byte 0
    })
    const firstRow = wrapper.find('[data-testid="bit-row-0"]')
    const bitCells = firstRow.findAll('td').slice(1, 9)
    expect(bitCells.map((c) => c.text())).toEqual(['1', '0', '1', '0', '1', '1', '0', '1'])
  })

  it('highlights exactly the bits of the current step', () => {
    const wrapper = mount(BitStream, {
      props: { bytes, bitStart: 9, bitEnd: 12 }, // bits 9,10,11 → byte 1 bits 1,2,3
    })
    const highlighted = wrapper.findAll('.bg-sky-600')
    expect(highlighted.length).toBe(3)
  })

  it('shows the hex value of each byte', () => {
    const wrapper = mount(BitStream, {
      props: { bytes, bitStart: 0, bitEnd: 1 },
    })
    expect(wrapper.text()).toContain('0xB5')
  })

  it('clamps the window at the start of the file', () => {
    const wrapper = mount(BitStream, {
      props: { bytes, bitStart: 0, bitEnd: 1 },
    })
    expect(wrapper.find('[data-testid="bit-row-0"]').exists()).toBe(true)
  })

  it('highlights the MIRRORED cells for MSB-first rendering (zstd reverse streams)', () => {
    // The highlight bug this guards against: with msbFirst, display cell i
    // shows absolute bit (7 - i) of the byte, but the old code highlighted
    // cell i as absolute bit i — mirroring the highlight within every byte,
    // so the shown bits matched neither the code nor its reverse.
    const wrapper = mount(BitStream, {
      props: { bytes, bitStart: 9, bitEnd: 12, msbFirst: true }, // absolute bits 9,10,11 → cells 6,5,4 of byte 1
    })
    const highlighted = wrapper.findAll('.bg-sky-600')
    expect(highlighted.length).toBe(3)
    // The highlighted cells are display indices 4-6 of byte 1 — and the
    // values they DISPLAY are the actual absolute bits 9,10,11.
    const row = wrapper.find('[data-testid="bit-row-1"]')
    const cells = row.findAll('td').slice(1, 9)
    const highlightedText = cells
      .map((cell, i) => (cell.classes().includes('bg-sky-600') ? i : -1))
      .filter((i) => i >= 0)
    expect(highlightedText).toEqual([4, 5, 6])
    // LSB-first rendering (deflate) highlights cells 1,2,3 of the same byte.
    const lsb = mount(BitStream, {
      props: { bytes, bitStart: 9, bitEnd: 12, msbFirst: false },
    })
    const lsbRow = lsb.find('[data-testid="bit-row-1"]')
    const lsbCells = lsbRow.findAll('td').slice(1, 9)
    const lsbHighlighted = lsbCells
      .map((cell, i) => (cell.classes().includes('bg-sky-600') ? i : -1))
      .filter((i) => i >= 0)
    expect(lsbHighlighted).toEqual([1, 2, 3])
  })

  it('colors field bits with their group color and role pattern', () => {
    // A DEFLATE-style match: code bits (solid), argument bits (checker),
    // over bits 8..16 of byte 1+.
    const wrapper = mount(BitStream, {
      props: {
        bytes,
        bitStart: 8,
        bitEnd: 16,
        fields: [
          { group: 'length', role: 'code', bitStart: 8, bitEnd: 11, label: 'length code' },
          { group: 'length', role: 'argument', bitStart: 11, bitEnd: 13, label: '+ 2 bits' },
          { group: 'distance', role: 'code', bitStart: 13, bitEnd: 16, label: 'distance code' },
        ],
      },
    })
    const cell = (bit: number) => wrapper.find(`[data-testid="bit-cell-${bit}"]`)
    // Code bits: solid fill, no background-image.
    const codeStyle = cell(9).attributes('style') ?? ''
    expect(codeStyle).toContain('background-color: rgb(56, 189, 248)')
    expect(codeStyle).not.toContain('repeating-linear-gradient')
    // Argument bits: the checkerboard pattern — fine 2px bars, with
    // near-white text (the group color would vanish into the stripes).
    const argStyle = cell(11).attributes('style') ?? ''
    expect(argStyle).toContain('repeating-linear-gradient(45deg')
    expect(argStyle).toContain('rgba(56, 189, 248')
    expect(argStyle).toContain('0 2px, rgba(56, 189, 248')
    expect(argStyle).toContain('color: rgb(248, 250, 252)')
    // The distance code gets the amber color.
    const distStyle = cell(14).attributes('style') ?? ''
    expect(distStyle).toContain('(251, 191, 36')
    // Field bits never get the plain sky-600 highlight class.
    expect(cell(9).classes().includes('bg-sky-600')).toBe(false)
    // Unannotated bits inside the step keep the standard highlight.
    expect(cell(4).classes().includes('bg-sky-600')).toBe(false) // outside the step
    // Tooltips carry the field label.
    expect(cell(9).attributes('title')).toContain('length code')
    expect(cell(11).attributes('title')).toContain('+ 2 bits')
  })

  it('structural bits render with the cross-hatch pattern', () => {
    const wrapper = mount(BitStream, {
      props: {
        bytes,
        bitStart: 0,
        bitEnd: 3,
        fields: [{ group: 'block-header', role: 'structure', bitStart: 0, bitEnd: 3, label: 'BFINAL' }],
      },
    })
    const style = wrapper.find('[data-testid="bit-cell-0"]').attributes('style') ?? ''
    expect(style).toContain('repeating-linear-gradient(45deg')
    expect(style).toContain('repeating-linear-gradient(-45deg')
  })

  it('locally colored fields get distinct colors per group within the step', () => {
    const wrapper = mount(BitStream, {
      props: {
        bytes,
        bitStart: 8,
        bitEnd: 16,
        localColors: true,
        fields: [
          { group: 'last-block', role: 'structure', bitStart: 8, bitEnd: 9, label: 'Last_Block' },
          { group: 'block-type', role: 'structure', bitStart: 9, bitEnd: 11, label: 'Block_Type' },
          { group: 'block-size', role: 'argument', bitStart: 11, bitEnd: 16, label: 'Block_Size' },
        ],
      },
    })
    // First distinct group → sky, second → amber, third → violet —
    // regardless of any global palette entries for those names.
    expect(wrapper.find('[data-testid="bit-cell-8"]').attributes('style')).toContain('(56, 189, 248')
    expect(wrapper.find('[data-testid="bit-cell-9"]').attributes('style')).toContain('(251, 191, 36')
    expect(wrapper.find('[data-testid="bit-cell-11"]').attributes('style')).toContain('(167, 139, 250')
  })
})
