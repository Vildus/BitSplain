import { describe, expect, it } from 'vitest'
import { AV1_REF_COLORS, AV1_SEGMENT_COLORS, av1Legend } from '@/lib/av1/ui-constants'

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
