/** AV1 directional intra prediction edge cases. The expected D203
 *  block is libaom's own reconstruction for the same above/left edges
 *  (the bottom-left column is not decoded yet, so the left edge is
 *  extended by replication). */
import { describe, expect, it } from 'vitest'
import { predictAv1Intra, type Av1Plane } from '@/lib/av1/intra-predict'

function planeWithEdges(): Av1Plane {
  const width = 160
  const height = 120
  const plane: Av1Plane = {
    data: new Uint8Array(width * height),
    width,
    height,
    stride: width,
    decoded: new Uint8Array(width * height),
  }
  const above = [241, 241, 243, 237, 235, 248, 241, 237]
  const left = [224, 117, 106, 42, 23, 60, 57, 50]
  for (let i = 0; i < 8; i++) {
    plane.data[55 * width + 64 + i] = above[i]!
    plane.data[(56 + i) * width + 63] = left[i]!
  }
  plane.decoded.fill(1)
  // The block below-left has not been reconstructed yet.
  for (let y = 64; y < 72; y++) plane.decoded[y * width + 63] = 0
  return plane
}

describe('AV1 intra prediction', () => {
  it('D203 uses the 270-angle derivative and unavailable bottom-left edge', () => {
    const out = new Uint8Array(8 * 8)
    predictAv1Intra(planeWithEdges(), out, 64, 56, 1, 7, 0)
    const expected = [
      [181, 134, 114, 109, 100, 72, 46, 35],
      [113, 108, 90, 62, 40, 32, 24, 37],
      [80, 52, 37, 29, 26, 43, 58, 59],
      [34, 26, 32, 48, 60, 58, 57, 54],
      [38, 54, 59, 58, 56, 53, 50, 50],
      [59, 57, 55, 52, 50, 50, 50, 50],
      [54, 51, 50, 50, 50, 50, 50, 50],
      [50, 50, 50, 50, 50, 50, 50, 50],
    ]
    for (let y = 0; y < 8; y++) {
      expect(Array.from(out.slice(y * 8, y * 8 + 8))).toEqual(expected[y])
    }
  })
})