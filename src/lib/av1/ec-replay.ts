/** AV1 EC replay (decoder chunk). The hot symbol steps keep only the
 *  selected symbol's facts. The EC tab asks for one block's full CDF
 *  rows and arithmetic states by re-running the frame with a trace
 *  sink; the result is cached per block by the panel, never stored in
 *  the timeline. */
import { Av1TraceComplete, type Av1SymbolTrace } from './decoder-cdf'
import { decodeAv1FrameWithState } from './frame-decoder'
import type { Av1VideoSampleModel } from './model'

export function traceAv1BlockSymbols(
  model: Av1VideoSampleModel,
  blockIndex: number,
  fromStep: number,
  toStep: number,
): Av1SymbolTrace[] {
  if (
    !model.bytes ||
    model.payloadStart === undefined ||
    model.payloadEnd === undefined ||
    !model.sequence ||
    !model.decodeState
  ) {
    return []
  }
  const out: Av1SymbolTrace[] = []
  // The model's steps may be a slice of a combined temporal-unit
  // timeline; the replayed frame's steps are local to that frame.
  const base = model.sourceStepStart ?? model.stepStart
  try {
    decodeAv1FrameWithState(
      model.bytes,
      model.payloadStart,
      model.payloadEnd,
      model.sequence,
      model.decodeState,
      {
        // The original UI model includes coefficient token steps, so the
        // replay must emit them too — otherwise step indices (and the
        // scope's [fromStep,toStep)) would not line up. Syntax-only mode
        // skips prediction/reconstruction/post-filters and stops as soon
        // as the requested symbol range is traced.
        captureUi: true,
        syntaxOnly: true,
        tileGroups: model.tileGroups,
        allowMonochrome: model.color.monoChrome,
        traceSymbols: {
          blockIndex,
          fromStep: fromStep - base,
          toStep: toStep - base,
          sink: (record) => out.push(record),
        },
      },
    )
  } catch (error) {
    if (!(error instanceof Av1TraceComplete)) throw error
  }
  return out
}
