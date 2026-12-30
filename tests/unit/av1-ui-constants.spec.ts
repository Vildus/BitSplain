import { describe, expect, it } from 'vitest'
import { AV1_REF_COLORS } from '@/lib/av1/ui-constants'

describe('AV1 reference palette', () => {
  it('keeps the seven reference tints distinguishable', () => {
    const colors = [1, 2, 3, 4, 5, 6, 7].map((id) => AV1_REF_COLORS[id]!.join(','))
    expect(new Set(colors).size).toBe(colors.length)
    // The two pairs that used to look identical are now far apart.
    expect(AV1_REF_COLORS[1]).not.toEqual(AV1_REF_COLORS[2])
    expect(AV1_REF_COLORS[5]).not.toEqual(AV1_REF_COLORS[6])
  })
})
