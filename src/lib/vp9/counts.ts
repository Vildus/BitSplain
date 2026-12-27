/** VP9 frame counts for backward probability adaptation.
 *
 * When frame_parallel_decoding_mode is off, the decoder adapts the
 * selected frame context from the just-decoded frame's symbol counts
 * (libvpx's vp9_adapt_coef_probs / vp9_adapt_mode_probs /
 * vp9_adapt_mv_probs). The merge math and the branch-count shapes
 * mirror vpx_dsp/prob.h and vp9_entropymode.c exactly; the generated
 * trees keep the leaf-count layout honest.
 */
import {
  VP9_INTER_MODE_TREE,
  VP9_INTRA_MODE_TREE,
  VP9_MV_CLASS0_TREE,
  VP9_MV_CLASS_TREE,
  VP9_MV_FP_TREE,
  VP9_MV_JOINT_TREE,
  VP9_PARTITION_TREE,
  VP9_SWITCHABLE_INTERP_TREE,
} from './tables'
import type {
  Vp9FrameContext,
  Vp9NmvComponent,
  Vp9TxProbs,
} from './state'

export interface Vp9MvComponentCounts {
  sign: number[]
  classes: number[]
  class0: number[]
  bits: number[][]
  class0Fp: number[][]
  fp: number[]
  class0Hp: number[]
  hp: number[]
}

export interface Vp9FrameCounts {
  yMode: number[][]
  uvMode: number[][]
  partition: number[][]
  /** [tx][plane type][ref type][band][context][token 0/1/2/eob]. */
  coef: number[][][][][][]
  /** [tx][plane type][ref type][band][context]. */
  eobBranch: number[][][][][]
  switchableInterp: number[][]
  interMode: number[][]
  intraInter: number[][]
  compInter: number[][]
  singleRef: number[][][]
  compRef: number[][]
  tx: {
    p8x8: number[][]
    p16x16: number[][]
    p32x32: number[][]
  }
  skip: number[][]
  mv: {
    joints: number[]
    comps: [Vp9MvComponentCounts, Vp9MvComponentCounts]
  }
}


function incrementMvComponentCounts(v: number, counts: Vp9MvComponentCounts): void {
  if (v === 0) return
  const sign = v < 0 ? 1 : 0
  const z = (sign ? -v : v) - 1
  let cls: number
  if (z >= 8192) cls = 10
  else {
    const n = z >> 3
    cls = n === 0 ? 0 : 31 - Math.clz32(n)
  }
  const base = cls === 0 ? 0 : 2 << (cls + 2)
  const offset = z - base
  const d = offset >> 3
  const f = (offset >> 1) & 3
  const e = offset & 1
  counts.sign[sign]!++
  counts.classes[cls]!++
  if (cls === 0) {
    counts.class0[d]!++
    counts.class0Fp[d]![f]!++
    counts.class0Hp[e]!++
  } else {
    for (let i = 0; i < cls; i++) counts.bits[i]![(d >> i) & 1]!++
    counts.fp[f]!++
    counts.hp[e]!++
  }
}

/** libvpx's vp9_inc_mv: the MV counts are derived from the FINAL
 *  decoded difference vector, not from the individual bool decisions
 *  (the class tree can take a different path for the same value). */
export function incrementVp9MvCounts(
  counts: Vp9FrameCounts,
  joint: number,
  diff: { row: number; col: number },
): void {
  counts.mv.joints[joint]!++
  if (joint === 2 || joint === 3) incrementMvComponentCounts(diff.row, counts.mv.comps[0])
  if (joint === 1 || joint === 3) incrementMvComponentCounts(diff.col, counts.mv.comps[1])
}

function zeros(n: number): number[] {
  return Array.from({ length: n }, () => 0)
}
function zeros2(a: number, b: number): number[][] {
  return Array.from({ length: a }, () => zeros(b))
}

function mvComponentCounts(): Vp9MvComponentCounts {
  return {
    sign: zeros(2),
    classes: zeros(11),
    class0: zeros(2),
    bits: zeros2(10, 2),
    class0Fp: zeros2(2, 4),
    fp: zeros(4),
    class0Hp: zeros(2),
    hp: zeros(2),
  }
}

export function createVp9FrameCounts(): Vp9FrameCounts {
  return {
    yMode: zeros2(4, 10),
    uvMode: zeros2(10, 10),
    partition: zeros2(16, 4),
    coef: Array.from({ length: 4 }, () =>
      Array.from({ length: 2 }, () =>
        Array.from({ length: 2 }, () =>
          Array.from({ length: 6 }, () => zeros2(6, 4))))),
    eobBranch: Array.from({ length: 4 }, () =>
      Array.from({ length: 2 }, () =>
        Array.from({ length: 2 }, () =>
          Array.from({ length: 6 }, () => zeros(6))))),
    switchableInterp: zeros2(4, 3),
    interMode: zeros2(7, 4),
    intraInter: zeros2(4, 2),
    compInter: zeros2(5, 2),
    singleRef: Array.from({ length: 5 }, () => zeros2(2, 2)),
    compRef: zeros2(5, 2),
    tx: {
      p8x8: zeros2(2, 4),
      p16x16: zeros2(2, 4),
      p32x32: zeros2(2, 4),
    },
    skip: zeros2(3, 2),
    mv: { joints: zeros(4), comps: [mvComponentCounts(), mvComponentCounts()] },
  }
}

/** libvpx's get_prob: floor(num*256/den) with rounding, clamped [1,255]. */
function getProb(num: number, den: number): number {
  const p = Math.floor((num * 256 + Math.floor(den / 2)) / den)
  return p > 255 ? 255 : p < 1 ? 1 : p
}

function weightedProb(pre: number, prob: number, factor: number): number {
  return (pre * (256 - factor) + prob * factor + 128) >> 8
}

function mergeProbs(
  pre: number,
  ct: readonly [number, number],
  countSat: number,
  maxUpdateFactor: number,
): number {
  const prob = ct[0] + ct[1] === 0 ? 128 : getProb(ct[0], ct[0] + ct[1])
  const count = Math.min(ct[0] + ct[1], countSat)
  const factor = Math.floor(maxUpdateFactor * count / countSat)
  return weightedProb(pre, prob, factor)
}

const COUNT_TO_UPDATE_FACTOR = [
  0, 6, 12, 19, 25, 32, 38, 44, 51, 57, 64, 70, 76, 83, 89, 96, 102, 108, 115, 121, 128,
]

function modeMvMerge(pre: number, ct: readonly number[]): number {
  const den = (ct[0] ?? 0) + (ct[1] ?? 0)
  if (den === 0) return pre
  const count = Math.min(den, 20)
  const factor = COUNT_TO_UPDATE_FACTOR[count]!
  return weightedProb(pre, getProb(ct[0]!, den), factor)
}

function treeMerge(
  tree: readonly number[],
  pre: readonly number[],
  counts: readonly number[],
): number[] {
  const out = [...pre]
  const visit = (i: number): number => {
    const left = tree[i]!
    const right = tree[i + 1]!
    const leftCount = left <= 0 ? (counts[-left] ?? 0) : visit(left)
    const rightCount = right <= 0 ? (counts[-right] ?? 0) : visit(right)
    out[i >> 1] = modeMvMerge(pre[i >> 1]!, [leftCount, rightCount])
    return leftCount + rightCount
  }
  visit(0)
  return out
}

function adaptNmvComponent(
  current: Vp9NmvComponent,
  pre: Vp9NmvComponent,
  counts: Vp9MvComponentCounts,
  allowHp: boolean,
): void {
  current.sign = modeMvMerge(pre.sign, counts.sign)
  current.classes = treeMerge(VP9_MV_CLASS_TREE, pre.classes, counts.classes)
  current.class0 = treeMerge(VP9_MV_CLASS0_TREE, pre.class0, counts.class0)
  for (let j = 0; j < current.bits.length; j++) {
    current.bits[j] = modeMvMerge(pre.bits[j]!, counts.bits[j]!)
  }
  for (let j = 0; j < current.class0Fp.length; j++) {
    current.class0Fp[j] = treeMerge(VP9_MV_FP_TREE, pre.class0Fp[j]!, counts.class0Fp[j]!)
  }
  current.fp = treeMerge(VP9_MV_FP_TREE, pre.fp, counts.fp)
  if (allowHp) {
    current.class0Hp = modeMvMerge(pre.class0Hp, counts.class0Hp)
    current.hp = modeMvMerge(pre.hp, counts.hp)
  }
}

function txBranchCounts(
  counts: number[],
  kind: 'p8x8' | 'p16x16' | 'p32x32',
): number[][] {
  if (kind === 'p8x8') {
    return [[counts[0] ?? 0, counts[1] ?? 0]]
  }
  if (kind === 'p16x16') {
    return [
      [counts[0] ?? 0, (counts[1] ?? 0) + (counts[2] ?? 0)],
      [counts[1] ?? 0, counts[2] ?? 0],
    ]
  }
  return [
    [counts[0] ?? 0, (counts[1] ?? 0) + (counts[2] ?? 0) + (counts[3] ?? 0)],
    [counts[1] ?? 0, (counts[2] ?? 0) + (counts[3] ?? 0)],
    [counts[2] ?? 0, counts[3] ?? 0],
  ]
}

function adaptTxProbs(
  current: Vp9TxProbs,
  pre: Vp9TxProbs,
  counts: Vp9FrameCounts['tx'],
): void {
  for (let i = 0; i < 2; i++) {
    const b8 = txBranchCounts(counts.p8x8[i]!, 'p8x8')
    for (let j = 0; j < b8.length; j++) {
      current.p8x8[i]![j] = modeMvMerge(pre.p8x8[i]![j]!, b8[j]!)
    }
    const b16 = txBranchCounts(counts.p16x16[i]!, 'p16x16')
    for (let j = 0; j < b16.length; j++) {
      current.p16x16[i]![j] = modeMvMerge(pre.p16x16[i]![j]!, b16[j]!)
    }
    const b32 = txBranchCounts(counts.p32x32[i]!, 'p32x32')
    for (let j = 0; j < b32.length; j++) {
      current.p32x32[i]![j] = modeMvMerge(pre.p32x32[i]![j]!, b32[j]!)
    }
  }
}

/** Adapt `current` (the context after this frame's compressed-header
 *  updates) using `pre` (the context slot as it was BEFORE the frame)
 *  and the frame's counts. Returns a new context; `pre` is never
 *  mutated. */
export function adaptVp9FrameContext(
  current: Vp9FrameContext,
  pre: Vp9FrameContext,
  counts: Vp9FrameCounts,
  options: {
    frameType: 'key' | 'inter'
    intraOnly: boolean
    lastFrameType: 'key' | 'inter'
    interpolationFilter: number
    txMode: number
    allowHighPrecisionMv: boolean
  },
): Vp9FrameContext {
  const out = cloneContext(current)
  const intraOnly = options.frameType === 'key' || options.intraOnly
  const countSat = 24
  const updateFactor = intraOnly ? 112 : options.lastFrameType === 'key' ? 128 : 112

  for (let tx = 0; tx < 4; tx++) {
    for (let plane = 0; plane < 2; plane++) {
      for (let ref = 0; ref < 2; ref++) {
        for (let band = 0; band < 6; band++) {
          const contexts = band === 0 ? 3 : 6
          for (let ctx = 0; ctx < contexts; ctx++) {
            const c = counts.coef[tx]![plane]![ref]![band]![ctx]!
            const neob = c[3]!
            const eobTotal = counts.eobBranch[tx]![plane]![ref]![band]![ctx]!
            const branch: [number, number][] = [
              [neob, eobTotal - neob],
              [c[0]!, c[1]! + c[2]!],
              [c[1]!, c[2]!],
            ]
            for (let m = 0; m < 3; m++) {
              out.coefProbs[tx]![plane]![ref]![band]![ctx]![m] = mergeProbs(
                pre.coefProbs[tx]![plane]![ref]![band]![ctx]![m]!,
                branch[m]!,
                countSat,
                updateFactor,
              )
            }
          }
        }
      }
    }
  }

  if (!intraOnly) {
    for (let i = 0; i < 4; i++) {
      out.intraInterProb[i] = modeMvMerge(pre.intraInterProb[i]!, counts.intraInter[i]!)
    }
    for (let i = 0; i < 5; i++) {
      out.compInterProb[i] = modeMvMerge(pre.compInterProb[i]!, counts.compInter[i]!)
      out.compRefProb[i] = modeMvMerge(pre.compRefProb[i]!, counts.compRef[i]!)
      for (let j = 0; j < 2; j++) {
        out.singleRefProb[i]![j] = modeMvMerge(pre.singleRefProb[i]![j]!, counts.singleRef[i]![j]!)
      }
    }
    for (let i = 0; i < 7; i++) {
      out.interModeProbs[i] = treeMerge(VP9_INTER_MODE_TREE, pre.interModeProbs[i]!, counts.interMode[i]!)
    }
    for (let i = 0; i < 4; i++) {
      out.yModeProbs[i] = treeMerge(VP9_INTRA_MODE_TREE, pre.yModeProbs[i]!, counts.yMode[i]!)
    }
    for (let i = 0; i < 10; i++) {
      out.uvModeProbs[i] = treeMerge(VP9_INTRA_MODE_TREE, pre.uvModeProbs[i]!, counts.uvMode[i]!)
    }
    for (let i = 0; i < 16; i++) {
      out.partitionProbs[i] = treeMerge(VP9_PARTITION_TREE, pre.partitionProbs[i]!, counts.partition[i]!)
    }
    if (options.interpolationFilter === 4) {
      for (let i = 0; i < 4; i++) {
        out.switchableInterpProb[i] = treeMerge(
          VP9_SWITCHABLE_INTERP_TREE,
          pre.switchableInterpProb[i]!,
          counts.switchableInterp[i]!,
        )
      }
    }
    if (options.txMode === 4) adaptTxProbs(out.txProbs, pre.txProbs, counts.tx)
    for (let i = 0; i < 3; i++) {
      out.skipProbs[i] = modeMvMerge(pre.skipProbs[i]!, counts.skip[i]!)
    }
    out.nmv.joints = treeMerge(VP9_MV_JOINT_TREE, pre.nmv.joints, counts.mv.joints)
    for (let i = 0; i < 2; i++) {
      adaptNmvComponent(out.nmv.comps[i]!, pre.nmv.comps[i]!, counts.mv.comps[i]!, options.allowHighPrecisionMv)
    }
  }
  return out
}

function cloneContext(c: Vp9FrameContext): Vp9FrameContext {
  return {
    yModeProbs: c.yModeProbs.map((r) => [...r]),
    uvModeProbs: c.uvModeProbs.map((r) => [...r]),
    partitionProbs: c.partitionProbs.map((r) => [...r]),
    coefProbs: c.coefProbs.map((tx) =>
      tx.map((p) => p.map((r) => r.map((b) => b.map((ctx) => [...ctx]))))),
    switchableInterpProb: c.switchableInterpProb.map((r) => [...r]),
    interModeProbs: c.interModeProbs.map((r) => [...r]),
    intraInterProb: [...c.intraInterProb],
    compInterProb: [...c.compInterProb],
    singleRefProb: c.singleRefProb.map((r) => [...r]),
    compRefProb: [...c.compRefProb],
    txProbs: {
      p32x32: c.txProbs.p32x32.map((r) => [...r]),
      p16x16: c.txProbs.p16x16.map((r) => [...r]),
      p8x8: c.txProbs.p8x8.map((r) => [...r]),
    },
    skipProbs: [...c.skipProbs],
    nmv: {
      joints: [...c.nmv.joints],
      comps: c.nmv.comps.map((comp) => ({
        sign: comp.sign,
        classes: [...comp.classes],
        class0: [...comp.class0],
        bits: [...comp.bits],
        class0Fp: comp.class0Fp.map((r) => [...r]),
        fp: [...comp.fp],
        class0Hp: comp.class0Hp,
        hp: comp.hp,
      })) as [Vp9NmvComponent, Vp9NmvComponent],
    },
  }
}