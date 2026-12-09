import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import BitLegend from '@/components/BitLegend.vue'
import type { StepBitField } from '@/lib/steps'

const fields: StepBitField[] = [
  { group: 'length', role: 'code', bitStart: 8, bitEnd: 11, label: 'length code' },
  { group: 'length', role: 'argument', bitStart: 11, bitEnd: 13, label: '+ 2 bits' },
  { group: 'length', role: 'argument', bitStart: 13, bitEnd: 17, label: '+ 4 bits' },
  { group: 'distance', role: 'code', bitStart: 17, bitEnd: 21, label: 'distance code' },
]

describe('BitLegend', () => {
  it('dedupes (group, role) pairs and sums their bit counts', () => {
    const wrapper = mount(BitLegend, { props: { fields } })
    const entries = wrapper.findAll('[data-testid^="legend-"]')
    expect(entries.length).toBe(3)
    // length:argument merged from two fields → 2 + 4 bits.
    expect(wrapper.find('[data-testid="legend-length-argument"]').text()).toContain('6 bits')
    expect(wrapper.find('[data-testid="legend-length-code"]').text()).toContain('3 bits')
    // Human group names, not raw ids.
    expect(wrapper.text()).toContain('literal/length')
    expect(wrapper.text()).toContain('distance')
  })

  it('explains the fill semantics', () => {
    const wrapper = mount(BitLegend, { props: { fields } })
    expect(wrapper.text()).toContain('solid = table-coded bits')
    expect(wrapper.text()).toContain('checker = raw')
  })

  it('renders nothing for steps without fields', () => {
    const wrapper = mount(BitLegend, { props: { fields: [] } })
    expect(wrapper.find('[data-testid="bit-legend"]').exists()).toBe(false)
  })

  it('locally colored entries get distinct swatches within the step', () => {
    const wrapper = mount(BitLegend, {
      props: {
        localColors: true,
        fields: [
          { group: 'last-block', role: 'structure', bitStart: 8, bitEnd: 9, label: 'Last_Block' },
          { group: 'block-type', role: 'structure', bitStart: 9, bitEnd: 11, label: 'Block_Type' },
          { group: 'block-size', role: 'argument', bitStart: 11, bitEnd: 16, label: 'Block_Size' },
        ],
      },
    })
    const entries = wrapper.findAll('[data-testid^="legend-"]')
    expect(entries.length).toBe(3)
    // Each legend row names its meaning — the labels are semantic even
    // though the colors are only locally distinct.
    expect(wrapper.find('[data-testid="legend-last-block-structure"]').text()).toContain('last block flag')
    expect(wrapper.find('[data-testid="legend-block-type-structure"]').text()).toContain('block type')
    expect(wrapper.find('[data-testid="legend-block-size-argument"]').text()).toContain('block size')
    // And the swatches carry three different colors.
    const styles = entries.map((e) => e.find('span').attributes('style') ?? '')
    expect(styles[0]).toContain('(56, 189, 248')
    expect(styles[1]).toContain('(251, 191, 36')
    expect(styles[2]).toContain('(167, 139, 250')
  })
})
