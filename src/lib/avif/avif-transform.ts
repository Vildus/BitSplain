/** AVIF transformative item properties (irot/imir), applied to the
 *  final display image after decoding and composition. These are
 *  presentation operations: the coded planes and their step timeline
 *  stay in the bitstream's own orientation. */

export type AvifTransformOp =
  | { type: 'irot'; angle: number }
  | { type: 'imir'; axis: number }

function inverseOp(op: AvifTransformOp): AvifTransformOp {
  if (op.type === 'irot') return { type: 'irot', angle: (4 - (op.angle & 3)) & 3 }
  return op
}

function mapPoint(
  x: number,
  y: number,
  width: number,
  height: number,
  op: AvifTransformOp,
): { x: number; y: number; width: number; height: number } {
  if (op.type === 'irot') {
    switch (op.angle & 3) {
      case 1:
        return { x: y, y: width - 1 - x, width: height, height: width }
      case 2:
        return { x: width - 1 - x, y: height - 1 - y, width, height }
      case 3:
        return { x: height - 1 - y, y: x, width: height, height: width }
      default:
        return { x, y, width, height }
    }
  }
  if ((op.axis & 1) === 0) return { x, y: height - 1 - y, width, height }
  return { x: width - 1 - x, y, width, height }
}

export function avifTransformedSize(
  width: number,
  height: number,
  ops: AvifTransformOp[],
): { width: number; height: number } {
  let w = width
  let h = height
  for (const op of ops) {
    if (op.type === 'irot' && (op.angle & 1) === 1) {
      const next = w
      w = h
      h = next
    }
  }
  return { width: w, height: h }
}

/** Apply the operations in item-property association order. */
export function applyAvifTransforms(
  pixels: Uint8Array,
  width: number,
  height: number,
  ops: AvifTransformOp[],
): { pixels: Uint8Array; width: number; height: number } {
  let current = pixels
  let w = width
  let h = height
  for (const op of ops) {
    if (op.type === 'irot' && (op.angle & 3) === 0) continue
    const size = avifTransformedSize(w, h, [op])
    const out = new Uint8Array(size.width * size.height * 4)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dst = mapPoint(x, y, w, h, op)
        const from = (y * w + x) * 4
        const to = (dst.y * size.width + dst.x) * 4
        out[to] = current[from]!
        out[to + 1] = current[from + 1]!
        out[to + 2] = current[from + 2]!
        out[to + 3] = current[from + 3]!
      }
    }
    current = out
    w = size.width
    h = size.height
  }
  return { pixels: current, width: w, height: h }
}

/** Map a display pixel back to the coded picture (for hover/click). */
export function inverseAvifTransformPoint(
  x: number,
  y: number,
  displayWidth: number,
  displayHeight: number,
  ops: AvifTransformOp[],
): { x: number; y: number; width: number; height: number } {
  let px = x
  let py = y
  let w = displayWidth
  let h = displayHeight
  for (let i = ops.length - 1; i >= 0; i--) {
    const inverse = inverseOp(ops[i]!)
    const mapped = mapPoint(px, py, w, h, inverse)
    px = mapped.x
    py = mapped.y
    w = mapped.width
    h = mapped.height
  }
  return { x: px, y: py, width: w, height: h }
}

/** Human-readable operation list for captions. */
export function avifTransformLabel(ops: AvifTransformOp[]): string {
  return ops
    .map((op) =>
      op.type === 'irot'
        ? `rotate ${(op.angle & 3) * 90}° anti-clockwise`
        : (op.axis & 1) === 0
          ? 'mirror top-to-bottom'
          : 'mirror left-to-right',
    )
    .join(' · ')
}