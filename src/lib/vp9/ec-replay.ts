/** On-demand token bool replay for the VP9 EC tab. The frame's hot
 *  token path stays quiet; selecting a token re-walks the frame with
 *  bool recording enabled for just its block, so the EC view can
 *  show the exact decisions without storing millions of records. */
import type { Vp9BoolRecord } from '../steps'
import type { Vp9VideoSampleModel } from './model'
import { readVp9CompressedHeader } from './compressed-header'
import { walkVp9Frame } from './block-walk'

export function deriveVp9TokenBools(
  model: Vp9VideoSampleModel,
  blockIndex: number,
): Vp9BoolRecord[][] {
  const header = model.header
  const preContext = model.decodeState.frameContexts[header.frameContextIdx]
  if (!preContext) return []
  const compressed = readVp9CompressedHeader(
    model.bytes,
    header,
    preContext,
  )
  const out: Vp9BoolRecord[][] = []
  walkVp9Frame({
    bytes: model.bytes,
    header,
    compressed,
    frameContext: compressed.frameContext,
    state: model.decodeState,
    frameType: header.frameType,
    sampleIndex: null,
    tokenBoolTarget: { blockIndex, onToken: (bools) => out.push(bools) },
  })
  return out
}
