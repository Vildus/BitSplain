import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import HuffmanTableView from '@/components/HuffmanTableView.vue'
import type { HuffmanTableInfo } from '@/lib/huffman'

const table: HuffmanTableInfo = {
  entries: [
    { symbol: 1, codeBinary: '0', codeLength: 1 },
    { symbol: 0, codeBinary: '10', codeLength: 2 },
    { symbol: 2, codeBinary: '11', codeLength: 2 },
  ],
  symbolCount: 3,
  complete: true,
  empty: false,
  alphabet: 'test',
}

describe('HuffmanTableView', () => {
  it('renders a row per code with symbol, code and length', () => {
    const wrapper = mount(HuffmanTableView, {
      props: { table, alphabet: 'litlen' },
    })
    expect(wrapper.find('[data-testid="huffman-row-1"]').text()).toContain('0')
    expect(wrapper.find('[data-testid="huffman-row-0"]').text()).toContain('10')
    expect(wrapper.find('[data-testid="huffman-row-2"]').text()).toContain('11')
  })

  it('defaults to code order and switches to symbol order', async () => {
    // Entries arrive in symbol order; the default must still be code
    // order (length, then code value), and the toggle must re-sort.
    const unsorted: HuffmanTableInfo = {
      entries: [
        { symbol: 0, codeBinary: '10', codeLength: 2 },
        { symbol: 1, codeBinary: '111', codeLength: 3 },
        { symbol: 2, codeBinary: '0', codeLength: 1 },
        { symbol: 3, codeBinary: '110', codeLength: 3 },
      ],
      symbolCount: 4,
      complete: true,
      empty: false,
      alphabet: 'test',
    }
    const wrapper = mount(HuffmanTableView, {
      props: { table: unsorted, alphabet: 'litlen' },
    })
    const order = () => wrapper.findAll('tbody tr').map((tr) => tr.attributes('data-testid'))
    expect(order()).toEqual([
      'huffman-row-2', // 0
      'huffman-row-0', // 10
      'huffman-row-3', // 110
      'huffman-row-1', // 111
    ])
    await wrapper.find('[data-testid="huffman-sort-symbol"]').trigger('click')
    expect(order()).toEqual([
      'huffman-row-0',
      'huffman-row-1',
      'huffman-row-2',
      'huffman-row-3',
    ])
    await wrapper.find('[data-testid="huffman-sort-canonical"]').trigger('click')
    expect(order()).toEqual([
      'huffman-row-2',
      'huffman-row-0',
      'huffman-row-3',
      'huffman-row-1',
    ])
  })

  it('renders AAC spectral vector/tuple meanings', () => {
    const aacTable: HuffmanTableInfo = {
      entries: [
        { symbol: 0, codeBinary: '0', codeLength: 1 },
        { symbol: 1, codeBinary: '111110001', codeLength: 9 },
      ],
      symbolCount: 2,
      complete: true,
      empty: false,
      alphabet: 'AAC spectral codebook 1',
    }
    const wrapper = mount(HuffmanTableView, {
      props: { table: aacTable, alphabet: 'aac-spectral', codebook: 1 },
    })
    expect(wrapper.find('[data-testid="huffman-row-0"]').text()).toContain('vector 0')
    expect(wrapper.find('[data-testid="huffman-row-0"]').text()).toContain('[-1, -1, -1, -1]')
    expect(wrapper.find('[data-testid="huffman-row-1"]').text()).toContain('vector 33088')
    expect(wrapper.find('[data-testid="huffman-row-1"]').text()).toContain('[-1, -1, -1, 0]')
  })

  it('renders AAC scalefactor deltas', () => {
    const aacTable: HuffmanTableInfo = {
      entries: [
        { symbol: 59, codeBinary: '0', codeLength: 1 },
        { symbol: 60, codeBinary: '10', codeLength: 2 },
        { symbol: 61, codeBinary: '11', codeLength: 2 },
      ],
      symbolCount: 3,
      complete: true,
      empty: false,
      alphabet: 'AAC scalefactor',
    }
    const wrapper = mount(HuffmanTableView, {
      props: { table: aacTable, alphabet: 'aac-scalefactor' },
    })
    expect(wrapper.find('[data-testid="huffman-row-59"]').text()).toContain('scalefactor Δ -1')
    expect(wrapper.find('[data-testid="huffman-row-60"]').text()).toContain('scalefactor Δ +0')
    expect(wrapper.find('[data-testid="huffman-row-61"]').text()).toContain('scalefactor Δ +1')
  })

  it('renders literal/length meanings', () => {
    const litlenTable: HuffmanTableInfo = {
      entries: [
        { symbol: 65, codeBinary: '00', codeLength: 2 },
        { symbol: 256, codeBinary: '01', codeLength: 2 },
        { symbol: 257, codeBinary: '10', codeLength: 2 },
      ],
      symbolCount: 3,
      complete: true,
      empty: false,
      alphabet: 'litlen',
    }
    const wrapper = mount(HuffmanTableView, {
      props: { table: litlenTable, alphabet: 'litlen' },
    })
    const row65 = wrapper.find('[data-testid="huffman-row-65"]').text()
    const row256 = wrapper.find('[data-testid="huffman-row-256"]').text()
    const row257 = wrapper.find('[data-testid="huffman-row-257"]').text()
    expect(row65).toContain('literal A')
    expect(row256).toContain('end of block')
    expect(row257).toContain('match length 3')
  })

  it('renders readable tokens for spaces and unprintable literals', () => {
    const litlenTable: HuffmanTableInfo = {
      entries: [
        { symbol: 0x20, codeBinary: '000', codeLength: 3 },
        { symbol: 0xff, codeBinary: '001', codeLength: 3 },
        { symbol: 0x00, codeBinary: '010', codeLength: 3 },
        { symbol: 0x0a, codeBinary: '011', codeLength: 3 },
      ],
      symbolCount: 4,
      complete: true,
      empty: false,
      alphabet: 'litlen',
    }
    const wrapper = mount(HuffmanTableView, {
      props: { table: litlenTable, alphabet: 'litlen' },
    })
    expect(wrapper.find('[data-testid="huffman-row-32"]').text()).toContain('literal <space>')
    expect(wrapper.find('[data-testid="huffman-row-255"]').text()).toContain('literal 0xff')
    expect(wrapper.find('[data-testid="huffman-row-0"]').text()).toContain('literal 0x00')
    expect(wrapper.find('[data-testid="huffman-row-10"]').text()).toContain('literal newline')
  })

  it('renders distance meanings with extra bits', () => {
    const distTable: HuffmanTableInfo = {
      entries: [
        { symbol: 0, codeBinary: '0', codeLength: 1 },
        { symbol: 4, codeBinary: '1', codeLength: 1 },
      ],
      symbolCount: 2,
      complete: true,
      empty: false,
      alphabet: 'dist',
    }
    const wrapper = mount(HuffmanTableView, {
      props: { table: distTable, alphabet: 'dist' },
    })
    expect(wrapper.find('[data-testid="huffman-row-0"]').text()).toContain('distance 1')
    expect(wrapper.find('[data-testid="huffman-row-4"]').text()).toContain('distance 5 +1 extra bits')
  })

  it('renders JPEG AC meanings incl. the EOBn end-of-band runs', () => {
    const acTable: HuffmanTableInfo = {
      entries: [
        { symbol: 0x00, codeBinary: '1010', codeLength: 4 },
        { symbol: 0xf0, codeBinary: '1011', codeLength: 4 },
        { symbol: 0x31, codeBinary: '00', codeLength: 2 },
        { symbol: 0x20, codeBinary: '010', codeLength: 3 },
        { symbol: 0x50, codeBinary: '0110', codeLength: 4 },
      ],
      symbolCount: 5,
      complete: true,
      empty: false,
      alphabet: 'ac-test',
    }
    const wrapper = mount(HuffmanTableView, {
      props: { table: acTable, alphabet: 'jpeg-ac' },
    })
    expect(wrapper.find('[data-testid="huffman-row-0"]').text()).toContain('EOB — end of block')
    expect(wrapper.find('[data-testid="huffman-row-240"]').text()).toContain('ZRL')
    expect(wrapper.find('[data-testid="huffman-row-49"]').text()).toContain('run of 3 zeros')
    // size 0 with run 1..14: EOBn, not "invalid".
    expect(wrapper.find('[data-testid="huffman-row-32"]').text()).toContain('EOB2 — end-of-band run')
    expect(wrapper.find('[data-testid="huffman-row-80"]').text()).toContain('EOB5 — end-of-band run')
  })

  it('renders code-length alphabet meanings', () => {
    const clTable: HuffmanTableInfo = {
      entries: [
        { symbol: 16, codeBinary: '0', codeLength: 1 },
        { symbol: 18, codeBinary: '1', codeLength: 1 },
      ],
      symbolCount: 2,
      complete: true,
      empty: false,
      alphabet: 'cl',
    }
    const wrapper = mount(HuffmanTableView, {
      props: { table: clTable, alphabet: 'cl' },
    })
    expect(wrapper.find('[data-testid="huffman-row-16"]').text()).toContain('copy previous length')
    expect(wrapper.find('[data-testid="huffman-row-18"]').text()).toContain('repeat zero ×11–138')
  })

  it('filters rows by symbol', async () => {
    const wrapper = mount(HuffmanTableView, {
      props: { table, alphabet: 'litlen' },
    })
    await wrapper.find('input[type="search"]').setValue('2')
    expect(wrapper.find('[data-testid="huffman-row-2"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="huffman-row-1"]').exists()).toBe(false)
  })

  it('highlights the current symbol row', () => {
    const wrapper = mount(HuffmanTableView, {
      props: { table, alphabet: 'litlen', highlightSymbol: 2 },
    })
    expect(wrapper.find('[data-testid="huffman-row-2"]').classes()).toContain('bg-sky-900/60')
  })

  it('flags incomplete tables', () => {
    const incomplete: HuffmanTableInfo = { ...table, complete: false }
    const wrapper = mount(HuffmanTableView, {
      props: { table: incomplete, alphabet: 'dist' },
    })
    expect(wrapper.text()).toContain('incomplete')
  })
})
