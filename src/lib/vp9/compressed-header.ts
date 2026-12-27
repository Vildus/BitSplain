/** The VP9 compressed frame header: the bool-coded probability and
 *  coding-mode updates that precede a frame's tile data.
 *
 * The updates use `vp9_diff_update_prob` (a 252-gated subexponential
 * delta remapped around the old probability), so the probability
 * model is part of the compressed stream itself. Every field group
 * is one `vp9:field` step carrying its bool decisions; the working
 * frame context is copied from the slot the uncompressed header
 * selected and returned for the tile decode (and saved back when
 * refresh_frame_context is set).
 */
import type { DecodeStep } from '../steps'
import { Vp9BoolDecoder } from './bool-decoder'
import { VP9_INV_MAP_TABLE } from './tables'
import type { Vp9UncompressedHeader } from './uncompressed-header'
import {
  cloneVp9FrameContext,
  type Vp9FrameContext,
  type Vp9NmvComponent,
} from './state'

export interface Vp9CompressedHeader {
  txMode: number
  referenceMode: number
  frameContext: Vp9FrameContext
  /** The bool decoder AFTER the compressed header (for tests: the
   *  compressed header must stay inside its own byte range). */
  decoder: Vp9BoolDecoder
  steps: DecodeStep[]
}

function invRecenterNonneg(v: number, m: number): number {
  if (v > 2 * m) return v
  return v & 1 ? m - ((v + 1) >> 1) : m + (v >> 1)
}

function invRemapProb(v: number, m: number): number {
  const mapped = VP9_INV_MAP_TABLE[v]
  if (mapped === undefined) throw new Error(`VP9 probability remap index ${v} out of range`)
  const mm = m - 1
  if ((mm << 1) <= 255) return 1 + invRecenterNonneg(mapped, mm)
  return 255 - invRecenterNonneg(mapped, 255 - 1 - mm)
}

function decodeTermSubexp(dec: Vp9BoolDecoder, context: string): number {
  if (!dec.literal(`${context} subexp 0-15?`)) return dec.literalBits(4, `${context} value`)
  if (!dec.literal(`${context} subexp 16-31?`)) return dec.literalBits(4, `${context} value`) + 16
  if (!dec.literal(`${context} subexp 32-63?`)) return dec.literalBits(5, `${context} value`) + 32
  // decode_uniform: m = (1<<8)-191 = 65; a 7-bit value below m is
  // direct, otherwise expand with one more bit.
  const m = (1 << 8) - 191
  const v = dec.literalBits(7, `${context} uniform`)
  return (v < m ? v : (v << 1) - m + dec.literal(`${context} uniform extra`)) + 64
}

export const __vp9DiffTrace: { old: number; delp: number; next: number }[] = []
export function diffUpdateProb(
  dec: Vp9BoolDecoder,
  prob: number,
  context: string,
): number {
  if (!dec.decision(252, `${context} update gate`)) return prob
  const delp = decodeTermSubexp(dec, context)
  const next = invRemapProb(delp, prob)
  __vp9DiffTrace.push({ old: prob, delp, next })
  return next
}

function updateMvProbs(dec: Vp9BoolDecoder, probs: number[], context: string): void {
  for (let i = 0; i < probs.length; i++) {
    if (dec.decision(252, `${context}[${i}] update gate`)) {
      probs[i] = (dec.literalBits(7, `${context}[${i}] value`) << 1) | 1
    }
  }
}

function readTxModeProbs(dec: Vp9BoolDecoder, ctx: Vp9FrameContext): void {
  const t = ctx.txProbs
  for (let i = 0; i < 2; i++) {
    for (let j = 0; j < 1; j++) t.p8x8[i]![j] = diffUpdateProb(dec, t.p8x8[i]![j]!, `tx p8x8[${i}][${j}]`)
  }
  for (let i = 0; i < 2; i++) {
    for (let j = 0; j < 2; j++) t.p16x16[i]![j] = diffUpdateProb(dec, t.p16x16[i]![j]!, `tx p16x16[${i}][${j}]`)
  }
  for (let i = 0; i < 2; i++) {
    for (let j = 0; j < 3; j++) t.p32x32[i]![j] = diffUpdateProb(dec, t.p32x32[i]![j]!, `tx p32x32[${i}][${j}]`)
  }
}

function bandContexts(band: number): number {
  return band === 0 ? 3 : 6
}

function readCoefProbsForTx(
  dec: Vp9BoolDecoder,
  coefProbs: number[][][][][],
  txLabel: string,
): { gate: boolean; updates: number } {
  if (!dec.literal(`${txLabel} coef probs update?`)) return { gate: false, updates: 0 }
  let updates = 0
  for (let i = 0; i < 2; i++) {
    for (let j = 0; j < 2; j++) {
      for (let k = 0; k < 6; k++) {
        for (let l = 0; l < bandContexts(k); l++) {
          for (let m = 0; m < 3; m++) {
            const before = coefProbs[i]![j]![k]![l]![m]!
            const after = diffUpdateProb(
              dec,
              before,
              `coef[${txLabel}][plane ${i}][ref ${j}][band ${k}][ctx ${l}][node ${m}]`,
            )
            if (after !== before) updates++
            coefProbs[i]![j]![k]![l]![m] = after
          }
        }
      }
    }
  }
  return { gate: true, updates }
}

function readNmvComponent(dec: Vp9BoolDecoder, comp: Vp9NmvComponent, label: string): void {
  // The sign is a scalar, not an array slot — assigning through a
  // temporary `[comp.sign]` would update the temporary and leave the
  // frame context's sign probability stale.
  if (dec.decision(252, `${label} sign[0] update gate`)) {
    comp.sign = (dec.literalBits(7, `${label} sign[0] value`) << 1) | 1
  }
  updateMvProbs(dec, comp.classes, `${label} classes`)
  updateMvProbs(dec, comp.class0, `${label} class0`)
  updateMvProbs(dec, comp.bits, `${label} bits`)
}

function readNmvProbs(dec: Vp9BoolDecoder, ctx: Vp9FrameContext, allowHp: boolean): void {
  updateMvProbs(dec, ctx.nmv.joints, 'mv joints')
  for (let i = 0; i < 2; i++) readNmvComponent(dec, ctx.nmv.comps[i]!, `mv comp ${i}`)
  for (let i = 0; i < 2; i++) {
    const comp = ctx.nmv.comps[i]!
    for (let j = 0; j < 2; j++) updateMvProbs(dec, comp.class0Fp[j]!, `mv comp ${i} class0 fp[${j}]`)
    updateMvProbs(dec, comp.fp, `mv comp ${i} fp`)
  }
  if (allowHp) {
    for (let i = 0; i < 2; i++) {
      const comp = ctx.nmv.comps[i]!
      if (dec.decision(252, `mv comp ${i} class0 hp update gate`)) {
        comp.class0Hp = (dec.literalBits(7, `mv comp ${i} class0 hp`) << 1) | 1
      }
      if (dec.decision(252, `mv comp ${i} hp update gate`)) {
        comp.hp = (dec.literalBits(7, `mv comp ${i} hp`) << 1) | 1
      }
    }
  }
}

export function vp9CompoundReferenceAllowed(refSignBias: readonly number[]): boolean {
  return refSignBias[1] !== refSignBias[0] || refSignBias[2] !== refSignBias[0]
}

/** The fixed/variable references when compound prediction is allowed
 *  (libvpx's vp9_setup_compound_reference_mode). */
export function vp9CompoundReferences(refSignBias: readonly number[]): {
  fixed: number
  variable: [number, number]
} {
  if (refSignBias[0] === refSignBias[1]) return { fixed: 3, variable: [1, 2] }
  if (refSignBias[0] === refSignBias[2]) return { fixed: 2, variable: [1, 3] }
  return { fixed: 1, variable: [2, 3] }
}

/** Decode the compressed header. `ctx` is a COPY of the selected
 *  frame context (the caller saves it when refreshing). */
export function readVp9CompressedHeader(
  bytes: Uint8Array,
  header: Vp9UncompressedHeader,
  ctx: Vp9FrameContext,
): Vp9CompressedHeader {
  const steps: DecodeStep[] = []
  const dec = new Vp9BoolDecoder(bytes, header.compressedHeaderStart, header.compressedHeaderEnd)
  const frameContext = cloneVp9FrameContext(ctx)
  dec.readMarker()
  const emit = (description: string): void => {
    const span = dec.collectedSpan()
    steps.push({
      type: 'vp9:field',
      category: 'vp9Header',
      bitStart: span.bitStart,
      bitEnd: span.bitEnd,
      description,
      bools: dec.takeBools(),
    })
  }

  // tx_mode: 2 literal bits, plus one when the value is ALLOW_32X32.
  let txMode: number
  if (header.quant.lossless) {
    txMode = 0
  } else {
    txMode = dec.literalBits(2, 'tx mode')
    if (txMode === 3) txMode += dec.literal('tx mode allow 32×32')
  }
  emit(`tx mode ${['only 4×4', 'allow 8×8', 'allow 16×16', 'allow 32×32', 'tx select'][txMode] ?? txMode}`)

  if (txMode === 4) {
    readTxModeProbs(dec, frameContext)
    emit('transform-size probabilities updated')
  }

  // One global coefficient-probability update gate per tx size up to
  // the largest the tx mode allows.
  const maxTx = header.quant.lossless ? 0 : txMode === 4 ? 3 : txMode
  for (let tx = 0; tx <= maxTx; tx++) {
    const result = readCoefProbsForTx(
      dec,
      frameContext.coefProbs[tx]!,
      ['4×4', '8×8', '16×16', '32×32'][tx]!,
    )
    emit(`coefficient probabilities ${['4×4', '8×8', '16×16', '32×32'][tx]}: ${result.gate ? `${result.updates} updated` : 'no update'}`)
  }

  for (let k = 0; k < 3; k++) {
    frameContext.skipProbs[k] = diffUpdateProb(dec, frameContext.skipProbs[k]!, `skip prob[${k}]`)
  }
  emit(`skip probabilities: ${frameContext.skipProbs.join(', ')}`)

  let referenceMode = 0
  if (header.frameType !== 'key' && !header.intraOnly) {
    for (let i = 0; i < 7; i++) {
      for (let j = 0; j < 3; j++) {
        frameContext.interModeProbs[i]![j] = diffUpdateProb(
          dec,
          frameContext.interModeProbs[i]![j]!,
          `inter mode prob[${i}][${j}]`,
        )
      }
    }
    emit('inter-mode probabilities updated')

    if (header.interpolationFilter === 4) {
      for (let j = 0; j < 4; j++) {
        for (let i = 0; i < 2; i++) {
          frameContext.switchableInterpProb[j]![i] = diffUpdateProb(
            dec,
            frameContext.switchableInterpProb[j]![i]!,
            `switchable interp[${j}][${i}]`,
          )
        }
      }
      emit('switchable interpolation-filter probabilities updated')
    }

    for (let i = 0; i < 4; i++) {
      frameContext.intraInterProb[i] = diffUpdateProb(
        dec,
        frameContext.intraInterProb[i]!,
        `intra/inter prob[${i}]`,
      )
    }
    emit('intra/inter probabilities updated')

    if (vp9CompoundReferenceAllowed(header.refSignBias)) {
      if (dec.literal('compound reference allowed?')) {
        referenceMode = dec.literal('reference mode select?') ? 2 : 1
      }
    }
    emit(`reference mode: ${['single reference', 'compound reference', 'select per block'][referenceMode]}`)

    if (referenceMode === 2) {
      for (let i = 0; i < 5; i++) {
        frameContext.compInterProb[i] = diffUpdateProb(dec, frameContext.compInterProb[i]!, `comp inter prob[${i}]`)
      }
    }
    if (referenceMode !== 1) {
      for (let i = 0; i < 5; i++) {
        frameContext.singleRefProb[i]![0] = diffUpdateProb(
          dec,
          frameContext.singleRefProb[i]![0]!,
          `single ref prob[${i}][0]`,
        )
        frameContext.singleRefProb[i]![1] = diffUpdateProb(
          dec,
          frameContext.singleRefProb[i]![1]!,
          `single ref prob[${i}][1]`,
        )
      }
    }
    if (referenceMode !== 0) {
      for (let i = 0; i < 5; i++) {
        frameContext.compRefProb[i] = diffUpdateProb(dec, frameContext.compRefProb[i]!, `comp ref prob[${i}]`)
      }
    }
    emit('reference-mode probabilities updated')

    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 9; i++) {
        frameContext.yModeProbs[j]![i] = diffUpdateProb(
          dec,
          frameContext.yModeProbs[j]![i]!,
          `y mode prob[${j}][${i}]`,
        )
      }
    }
    emit('inter-frame luma mode probabilities updated')

    for (let j = 0; j < 16; j++) {
      for (let i = 0; i < 3; i++) {
        frameContext.partitionProbs[j]![i] = diffUpdateProb(
          dec,
          frameContext.partitionProbs[j]![i]!,
          `partition prob[${j}][${i}]`,
        )
      }
    }
    emit('partition probabilities updated')

    readNmvProbs(dec, frameContext, header.allowHighPrecisionMv)
    emit('motion-vector probabilities updated')
  }

  return { txMode, referenceMode, frameContext, decoder: dec, steps }
}