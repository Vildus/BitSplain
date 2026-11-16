import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import HuffmanTree from '@/components/HuffmanTree.vue'
import { HuffmanTable } from '@/lib/huffman'

// lengths [3,1,2,4,4] → codes: 1='0', 2='10', 0='110', 3='1110', 4='1111'
const table = HuffmanTable.fromLengths([3, 1, 2, 4, 4]).toInfo('test')

describe('HuffmanTree', () => {
  it('renders an SVG with a leaf per code', () => {
    const wrapper = mount(HuffmanTree, { props: { table } })
    const svg = wrapper.find('svg')
    expect(svg.exists()).toBe(true)
    // 5 leaves → 5 rects
    expect(svg.findAll('rect').length).toBe(5)
    // leaf labels are the symbols
    const labels = svg.findAll('text').map((t) => t.text())
    expect(labels).toEqual(expect.arrayContaining(['1', '2', '0', '3', '4']))
  })

  it('renders edges between depths', () => {
    const wrapper = mount(HuffmanTree, { props: { table } })
    // 4 internal edges + root edge... count lines: each non-root node has one incoming edge → 8 nodes below root → 8 lines
    const lines = wrapper.find('svg').findAll('line')
    expect(lines.length).toBeGreaterThan(3)
  })

  it('highlights the path of a code', () => {
    const wrapper = mount(HuffmanTree, {
      props: { table, highlightCode: '110' },
    })
    const highlightedLines = wrapper
      .find('svg')
      .findAll('line')
      .filter((line) => line.attributes('stroke') === '#38bdf8')
    // path 110 = 3 edges (root→1→11→110)
    expect(highlightedLines.length).toBe(3)
  })

  it('handles a single-code table', () => {
    const single = HuffmanTable.fromLengths([1]).toInfo('single')
    const wrapper = mount(HuffmanTree, { props: { table: single } })
    expect(wrapper.find('svg').findAll('rect').length).toBe(1)
  })

  it('renders identically regardless of entry order (canonical 0-left layout)', () => {
    // zstd lists the shortest codes first (those start with '1'); DEFLATE
    // lists the longest codes first. The tree must not mirror between them:
    // children are laid out bit 0 = left, bit 1 = right, in order.
    const forward = mount(HuffmanTree, { props: { table } })
    const reversed = mount(HuffmanTree, {
      props: { table: { ...table, entries: [...table.entries].reverse() } },
    })
    expect(reversed.html()).toBe(forward.html())

    // And the in-order leaf sequence is ascending code order: the leaf with
    // the all-zeros code ('110' has bits...) — for this table, symbol 1 has
    // code '0' and must be the LEFTMOST leaf, symbol 4 ('1111') the rightmost.
    const leaves = forward
      .find('svg')
      .findAll('text')
      .map((t) => ({ text: t.text(), x: Number(t.attributes('x')) }))
      .sort((a, b) => a.x - b.x)
    expect(leaves[0]!.text).toBe('1') // code '0'
    expect(leaves[leaves.length - 1]!.text).toBe('4') // code '1111'
  })

  it('shows code count and depth in the caption', () => {
    const wrapper = mount(HuffmanTree, { props: { table } })
    expect(wrapper.text()).toContain('5 codes')
    expect(wrapper.text()).toContain('depth ≤ 4')
  })
})
