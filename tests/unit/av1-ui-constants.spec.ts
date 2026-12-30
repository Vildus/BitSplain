import { describe, expect, it } from 'vitest'
import type { Av1BlockInfo } from '@/lib/av1/frame-decoder'
import {
  AV1_BLOCK_SIZE_NAMES,
  AV1_REF_COLORS,
  AV1_SEGMENT_COLORS,
  AV1_TX_SIZE_NAMES,
  av1BlockColor,
  av1Legend,
} from '@/lib/av1/ui-constants'

describe('AV1 reference palette', () => {
  it('keeps the seven reference tints distinguishable', () => {
    const colors = [1, 2, 3, 4, 5, 6, 7].map((id) => AV1_REF_COLORS[id]!.join(','))
    expect(new Set(colors).size).toBe(colors.length)
    // The two pairs that used to look identical are now far apart.
    expect(AV1_REF_COLORS[1]).not.toEqual(AV1_REF_COLORS[2])
    expect(AV1_REF_COLORS[5]).not.toEqual(AV1_REF_COLORS[6])
  })
})

describe('AV1 segment palette', () => {
  it('has eight distinct segment colors and a complete legend', () => {
    expect(new Set(AV1_SEGMENT_COLORS.map((c) => c.join(','))).size).toBe(8)
    const legend = av1Legend('segment')
    expect(legend).toHaveLength(8)
    expect(legend[0]!.label).toBe('segment 0')
    expect(legend[7]!.label).toBe('segment 7')
  })
})

function area(label: string): number {
  const [w, h] = label.split('×').map(Number)
  return w! * h!
}

describe('AV1 size legends', () => {
  it('orders block sizes geometrically, not by the AV1 enum', () => {
    const legend = av1Legend('partition')
    expect(legend.map((entry) => entry.label)).toEqual(
      [...AV1_BLOCK_SIZE_NAMES].sort((a, b) => {
        const [aw, ah] = a.split('×').map(Number)
        const [bw, bh] = b.split('×').map(Number)
        return aw! * ah! - bw! * bh! || aw! - bw! || ah! - bh!
      }),
    )
    expect(legend.findIndex((entry) => entry.label === '64×16')).toBeLessThan(
      legend.findIndex((entry) => entry.label === '128×128'),
    )
    expect(new Set(legend.map((entry) => entry.color.join(','))).size).toBe(legend.length)
    // The map and the legend must agree for every enum value.
    for (let bsize = 0; bsize < AV1_BLOCK_SIZE_NAMES.length; bsize++) {
      const entry = legend.find((e) => e.label === AV1_BLOCK_SIZE_NAMES[bsize])!
      expect(av1BlockColor({ bsize } as Av1BlockInfo, 'partition')).toEqual(entry.color)
    }
  })

  it('orders transform sizes geometrically and colors them consistently', () => {
    const legend = av1Legend('tx')
    const areas = legend.map((entry) => area(entry.label))
    expect(areas).toEqual([...areas].sort((a, b) => a - b))
    expect(new Set(legend.map((entry) => entry.color.join(','))).size).toBe(legend.length)
    for (let txSize = 0; txSize < AV1_TX_SIZE_NAMES.length; txSize++) {
      const entry = legend.find((e) => e.label === AV1_TX_SIZE_NAMES[txSize])!
      expect(av1BlockColor({ txSize } as Av1BlockInfo, 'tx')).toEqual(entry.color)
    }
  })
})
