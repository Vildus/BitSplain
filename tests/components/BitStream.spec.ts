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
})
