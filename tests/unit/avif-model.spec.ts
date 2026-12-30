/** AVIF composed-image helpers: the row reveal must follow AV1's
 *  superblock-row steps (64 or 128 pixels), not a hardcoded 4-pixel
 *  MI row. */
import { describe, expect, it } from 'vitest'

import {
  avifRowRevealRecords,
  type AvifComposedImage,
} from '@/lib/avif/avif-model'
import type { Av1VideoSampleModel } from '@/lib/av1/model'
import type { Av1ColorConfig } from '@/lib/av1/sequence-header'
import type { DecodeStep } from '@/lib/steps'

function modelWithRowSteps(sbSize: 64 | 128, height: number): Av1VideoSampleModel {
  const steps: DecodeStep[] = []
  const miStep = sbSize / 4
  for (let miRow = 0; miRow < height / 4; miRow += miStep) {
    steps.push({
      type: 'av1:row',
      category: 'av1',
      bitStart: 0,
      bitEnd: 0,
      miRow,
      sbSize,
    })
  }
  return {
    header: {} as Av1VideoSampleModel['header'],
    width: 128,
    height,
    y: new Uint8Array(128 * height),
    u: new Uint8Array(64 * (height / 2)),
    v: new Uint8Array(64 * (height / 2)),
    color: {} as Av1ColorConfig,
    blocks: [],
    steps,
    stepStart: 0,
    stepEnd: steps.length,
    sampleIndex: 1,
    sbSize,
  }
}

function composedWith(model: Av1VideoSampleModel): AvifComposedImage {
  return {
    itemId: 1,
    width: model.width,
    height: model.height,
    color: model.color,
    y: model.y,
    u: model.u,
    v: model.v,
    tiles: [{
      itemId: 1,
      x: 0,
      y: 0,
      width: model.width,
      height: model.height,
      model,
    }],
    grid: {
      version: 0,
      flags: 0,
      rows: 1,
      columns: 1,
      width: model.width,
      height: model.height,
    },
  }
}

describe('avifRowRevealRecords', () => {
  it('covers every row of a 128×128-superblock picture', () => {
    const model = modelWithRowSteps(128, 256)
    const records = avifRowRevealRecords(model, composedWith(model))
    expect(records).toHaveLength(256)
    expect(records[0]).toMatchObject({ y: 0, step: 0, tile: 0 })
    expect(records[127]).toMatchObject({ y: 127, step: 0, tile: 0 })
    expect(records[128]).toMatchObject({ y: 128, step: 1, tile: 0 })
    expect(records[255]).toMatchObject({ y: 255, step: 1, tile: 0 })
    for (let i = 1; i < records.length; i++) {
      expect(records[i]!.step).toBeGreaterThanOrEqual(records[i - 1]!.step)
    }
  })

  it('handles 64×64 superblocks and never falls back to a later row step', () => {
    const model = modelWithRowSteps(64, 192)
    const records = avifRowRevealRecords(model, composedWith(model))
    expect(records).toHaveLength(192)
    expect(records[63]).toMatchObject({ y: 63, step: 0 })
    expect(records[64]).toMatchObject({ y: 64, step: 1 })
    expect(records[127]).toMatchObject({ y: 127, step: 1 })
    expect(records[128]).toMatchObject({ y: 128, step: 2 })
    expect(records[191]).toMatchObject({ y: 191, step: 2 })
  })
})