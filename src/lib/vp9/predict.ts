/** VP9 intra prediction: the ten modes, all transform sizes, with the
 *  reference's exact edge-extension rules (above/left/above-right
 *  availability, 127/129 border fills, bottom/right clamping). The
 *  predictors are transliterated from libvpx's vpx_dsp/intrapred.c
 *  generic forms; the 4×4/8×8/16×16/32×32 specializations use the
 *  same arithmetic.
 */
import type { Vp9Planes } from './state'
import { chromaHeight, chromaWidth } from './state'

const AVG2 = (a: number, b: number): number => (a + b + 1) >> 1
const AVG3 = (a: number, b: number, c: number): number => (a + 2 * b + c + 2) >> 2
const clip8 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v)

export interface Vp9IntraEdges {
  above: Int16Array // index -1..2*bs-1 (offset by 1 internally)
  left: Int16Array
  upAvailable: boolean
  leftAvailable: boolean
}

/** Build the reference edge samples for a TU at (x,y) in one plane.
 *  `x`/`y` are absolute plane pixel coordinates; `bs` the transform
 *  side; `rightAvailable` is libvpx's have_right for above-right
 *  extension (only consulted for 4×4 TUs). */
export function buildIntraEdges(
  plane: Uint8Array,
  planeWidth: number,
  planeHeight: number,
  stride: number,
  x: number,
  y: number,
  bs: number,
  rightAvailable: boolean,
  leftAvailableOverride?: boolean,
): Vp9IntraEdges {
  const above = new Int16Array(2 * bs + 1)
  const left = new Int16Array(bs)
  const upAvailable = y > 0
  const leftAvailable = leftAvailableOverride ?? x > 0
  // above[0] is stored at index 1 so above[-1] maps to index 0.
  if (upAvailable) {
    const row = (y - 1) * stride
    for (let i = 0; i < bs; i++) {
      const xx = x + i
      above[1 + i] = xx < planeWidth ? plane[row + xx]! : plane[row + planeWidth - 1]!
    }
    above[0] = leftAvailable ? plane[row + x - 1]! : 129
    // Above-right extension: for 4×4 only, use real samples when the
    // TU's right side is inside the current block; otherwise replicate
    // the last above sample. Larger transforms replicate in libvpx.
    if (bs === 4 && rightAvailable) {
      for (let i = bs; i < 2 * bs; i++) {
        const xx = x + i
        above[1 + i] = xx < planeWidth ? plane[row + xx]! : plane[row + planeWidth - 1]!
      }
    } else {
      for (let i = bs; i < 2 * bs; i++) above[1 + i] = above[bs]!
    }
  } else {
    for (let i = 0; i < 2 * bs; i++) above[1 + i] = 127
    above[0] = 127
  }
  if (leftAvailable) {
    for (let i = 0; i < bs; i++) {
      const yy = y + i
      left[i] = yy < planeHeight
        ? plane[yy * stride + x - 1]!
        : plane[(planeHeight - 1) * stride + x - 1]!
    }
  } else {
    left.fill(129)
  }
  return { above, left, upAvailable, leftAvailable }
}


/** The 4×4 specializations differ from the generic directional
 *  formulas at the block's far edge (libvpx's vpx_*_predictor_4x4_c).
 *  They are exact transcriptions of those functions. */
function predict4Special(
  mode: number,
  A: (i: number) => number,
  L: (i: number) => number,
  X: () => number,
): Uint8Array | null {
  const out = new Uint8Array(16)
  const set = (r: number, c: number, v: number): void => { out[r * 4 + c] = v }
  switch (mode) {
    case 3: { // D45_PRED
      const a=A(0),b=A(1),c=A(2),d=A(3),e=A(4),f=A(5),g=A(6),h=A(7)
      set(0,0,AVG3(a,b,c))
      set(0,1,AVG3(b,c,d)); set(1,0,AVG3(b,c,d))
      set(0,2,AVG3(c,d,e)); set(1,1,AVG3(c,d,e)); set(2,0,AVG3(c,d,e))
      set(0,3,AVG3(d,e,f)); set(1,2,AVG3(d,e,f)); set(2,1,AVG3(d,e,f)); set(3,0,AVG3(d,e,f))
      set(1,3,AVG3(e,f,g)); set(2,2,AVG3(e,f,g)); set(3,1,AVG3(e,f,g))
      set(2,3,AVG3(f,g,h)); set(3,2,AVG3(f,g,h))
      set(3,3,h)
      return out
    }
    case 4: { // D135_PRED
      const i=L(0),j=L(1),k=L(2),l=L(3),x=X(),a=A(0),b=A(1),c=A(2),d=A(3)
      set(3,0,AVG3(j,k,l))
      set(3,1,AVG3(i,j,k)); set(2,0,AVG3(i,j,k))
      set(3,2,AVG3(x,i,j)); set(2,1,AVG3(x,i,j)); set(1,0,AVG3(x,i,j))
      set(0,0,AVG3(a,x,i)); set(1,1,AVG3(a,x,i)); set(2,2,AVG3(a,x,i)); set(3,3,AVG3(a,x,i))
      set(0,1,AVG3(b,a,x)); set(1,2,AVG3(b,a,x)); set(2,3,AVG3(b,a,x))
      set(0,2,AVG3(c,b,a)); set(1,3,AVG3(c,b,a))
      set(0,3,AVG3(d,c,b))
      return out
    }
    case 5: { // D117_PRED
      const i=L(0),j=L(1),k=L(2),x=X(),a=A(0),b=A(1),c=A(2),d=A(3)
      set(0,0,AVG2(x,a)); set(2,1,AVG2(x,a))
      set(0,1,AVG2(a,b)); set(2,2,AVG2(a,b))
      set(0,2,AVG2(b,c)); set(2,3,AVG2(b,c))
      set(0,3,AVG2(c,d))
      set(3,0,AVG3(k,j,i))
      set(2,0,AVG3(j,i,x))
      set(1,0,AVG3(i,x,a)); set(3,1,AVG3(i,x,a))
      set(1,1,AVG3(x,a,b)); set(3,2,AVG3(x,a,b))
      set(1,2,AVG3(a,b,c)); set(3,3,AVG3(a,b,c))
      set(1,3,AVG3(b,c,d))
      return out
    }
    case 6: { // D153_PRED
      const i=L(0),j=L(1),k=L(2),l=L(3),x=X(),a=A(0),b=A(1),c=A(2)
      set(0,0,AVG2(i,x)); set(1,2,AVG2(i,x))
      set(1,0,AVG2(j,i)); set(2,2,AVG2(j,i))
      set(2,0,AVG2(k,j)); set(3,2,AVG2(k,j))
      set(3,0,AVG2(l,k))
      set(0,3,AVG3(a,b,c))
      set(0,2,AVG3(x,a,b))
      set(0,1,AVG3(i,x,a)); set(1,3,AVG3(i,x,a))
      set(1,1,AVG3(j,i,x)); set(2,3,AVG3(j,i,x))
      set(2,1,AVG3(k,j,i)); set(3,3,AVG3(k,j,i))
      set(3,1,AVG3(l,k,j))
      return out
    }
    case 7: { // D207_PRED
      const i=L(0),j=L(1),k=L(2),l=L(3)
      set(0,0,AVG2(i,j))
      set(0,2,AVG2(j,k)); set(1,0,AVG2(j,k))
      set(1,2,AVG2(k,l)); set(2,0,AVG2(k,l))
      set(0,1,AVG3(i,j,k))
      set(0,3,AVG3(j,k,l)); set(1,1,AVG3(j,k,l))
      set(1,3,AVG3(k,l,l)); set(2,1,AVG3(k,l,l))
      set(2,2,l); set(2,3,l); set(3,0,l); set(3,1,l); set(3,2,l); set(3,3,l)
      return out
    }
    case 8: { // D63_PRED
      const a=A(0),b=A(1),c=A(2),d=A(3),e=A(4),f=A(5),g=A(6)
      set(0,0,AVG2(a,b))
      set(0,1,AVG2(b,c)); set(2,0,AVG2(b,c))
      set(0,2,AVG2(c,d)); set(2,1,AVG2(c,d))
      set(0,3,AVG2(d,e)); set(2,2,AVG2(d,e))
      set(2,3,AVG2(e,f))
      set(1,0,AVG3(a,b,c))
      set(1,1,AVG3(b,c,d)); set(3,0,AVG3(b,c,d))
      set(1,2,AVG3(c,d,e)); set(3,1,AVG3(c,d,e))
      set(1,3,AVG3(d,e,f)); set(3,2,AVG3(d,e,f))
      set(3,3,AVG3(e,f,g))
      return out
    }
    default:
      return null
  }
}

function predictBlock(
  mode: number,
  bs: number,
  edges: Vp9IntraEdges,
): Uint8Array {
  const out = new Uint8Array(bs * bs)
  const A = (i: number): number => edges.above[1 + i]!
  const L = (i: number): number => edges.left[i]!
  const X = (): number => edges.above[0]!
  const set = (r: number, c: number, v: number): void => {
    out[r * bs + c] = v
  }
  if (bs === 4) {
    const special = predict4Special(mode, A, L, X)
    if (special) return special
  }
  switch (mode) {
    case 0: { // DC_PRED
      let dc: number
      if (edges.leftAvailable && edges.upAvailable) {
        let sum = 0
        for (let i = 0; i < bs; i++) sum += A(i) + L(i)
        dc = (sum + bs) >> (Math.log2(bs) + 1)
      } else if (edges.upAvailable) {
        let sum = 0
        for (let i = 0; i < bs; i++) sum += A(i)
        dc = (sum + (bs >> 1)) / bs
      } else if (edges.leftAvailable) {
        let sum = 0
        for (let i = 0; i < bs; i++) sum += L(i)
        dc = (sum + (bs >> 1)) / bs
      } else {
        dc = 128
      }
      out.fill(dc)
      break
    }
    case 1: // V_PRED
      for (let r = 0; r < bs; r++) for (let c = 0; c < bs; c++) set(r, c, A(c))
      break
    case 2: // H_PRED
      for (let r = 0; r < bs; r++) for (let c = 0; c < bs; c++) set(r, c, L(r))
      break
    case 3: { // D45_PRED
      const aboveRight = A(bs - 1)
      for (let x = 0; x < bs - 1; x++) set(0, x, AVG3(A(x), A(x + 1), A(x + 2)))
      set(0, bs - 1, aboveRight)
      for (let x = 1, size = bs - 2; x < bs; x++, size--) {
        for (let c = 0; c < size; c++) set(x, c, out[x + c]!)
        for (let c = size; c < bs; c++) set(x, c, aboveRight)
      }
      break
    }
    case 4: { // D135_PRED
      const border = new Int16Array(2 * bs + 1)
      for (let i = 0; i < bs - 2; i++) {
        border[i] = AVG3(L(bs - 3 - i), L(bs - 2 - i), L(bs - 1 - i))
      }
      border[bs - 2] = AVG3(X(), L(0), L(1))
      border[bs - 1] = AVG3(L(0), X(), A(0))
      border[bs] = AVG3(X(), A(0), A(1))
      for (let i = 0; i < bs - 2; i++) {
        border[bs + 1 + i] = AVG3(A(i), A(i + 1), A(i + 2))
      }
      for (let r = 0; r < bs; r++) {
        for (let c = 0; c < bs; c++) set(r, c, border[bs - 1 - r + c]!)
      }
      break
    }
    case 5: { // D117_PRED
      for (let c = 0; c < bs; c++) set(0, c, AVG2(A(c - 1), A(c)))
      set(1, 0, AVG3(L(0), X(), A(0)))
      for (let c = 1; c < bs; c++) set(1, c, AVG3(A(c - 2), A(c - 1), A(c)))
      set(2, 0, AVG3(X(), L(0), L(1)))
      for (let r = 3; r < bs; r++) set(r, 0, AVG3(L(r - 3), L(r - 2), L(r - 1)))
      for (let r = 2; r < bs; r++) {
        for (let c = 1; c < bs; c++) set(r, c, out[(r - 2) * bs + c - 1]!)
      }
      break
    }
    case 6: { // D153_PRED
      set(0, 0, AVG2(X(), L(0)))
      for (let r = 1; r < bs; r++) set(r, 0, AVG2(L(r - 1), L(r)))
      set(0, 1, AVG3(L(0), X(), A(0)))
      set(1, 1, AVG3(X(), L(0), L(1)))
      for (let r = 2; r < bs; r++) set(r, 1, AVG3(L(r - 2), L(r - 1), L(r)))
      for (let c = 0; c < bs - 2; c++) set(0, 2 + c, AVG3(A(c - 1), A(c), A(c + 1)))
      for (let r = 1; r < bs; r++) {
        for (let c = 0; c < bs - 2; c++) set(r, 2 + c, out[(r - 1) * bs + c]!)
      }
      break
    }
    case 7: { // D207_PRED
      for (let r = 0; r < bs - 1; r++) set(r, 0, AVG2(L(r), L(r + 1)))
      set(bs - 1, 0, L(bs - 1))
      for (let r = 0; r < bs - 2; r++) set(r, 1, AVG3(L(r), L(r + 1), L(r + 2)))
      set(bs - 2, 1, AVG3(L(bs - 2), L(bs - 1), L(bs - 1)))
      set(bs - 1, 1, L(bs - 1))
      for (let c = 0; c < bs - 2; c++) set(bs - 1, 2 + c, L(bs - 1))
      for (let r = bs - 2; r >= 0; r--) {
        for (let c = 0; c < bs - 2; c++) set(r, 2 + c, out[(r + 1) * bs + c]!)
      }
      break
    }
    case 8: { // D63_PRED
      for (let c = 0; c < bs; c++) {
        set(0, c, AVG2(A(c), A(c + 1)))
        set(1, c, AVG3(A(c), A(c + 1), A(c + 2)))
      }
      for (let r = 2, size = bs - 2; r < bs; r += 2, size--) {
        // The two rows copy the first two rows shifted right by
        // r/2 (libvpx's d63_predictor memcpy form).
        for (let c = 0; c < size; c++) set(r, c, out[(r >> 1) + c]!)
        for (let c = size; c < bs; c++) set(r, c, A(bs - 1))
        for (let c = 0; c < size; c++) set(r + 1, c, out[bs + (r >> 1) + c]!)
        for (let c = size; c < bs; c++) set(r + 1, c, A(bs - 1))
      }
      break
    }
    case 9: { // TM_PRED
      const topLeft = X()
      for (let r = 0; r < bs; r++) {
        for (let c = 0; c < bs; c++) set(r, c, clip8(L(r) + A(c) - topLeft))
      }
      break
    }
    default:
      throw new Error(`unknown VP9 intra mode ${mode}`)
  }
  return out
}

export interface Vp9IntraPredictArgs {
  /** Destination planes (the prediction is written here). */
  planes: Vp9Planes
  /** Optional source planes for the neighbour samples. Intra
   *  prediction reads already-RECONSTRUCTED neighbours, so a
   *  prediction-only view must source the real pre-filter picture
   *  while writing its zero-residual prediction elsewhere. Defaults
   *  to `planes` (the decoder's in-place reconstruction). */
  sourcePlanes?: Vp9Planes
  plane: number
  x: number
  y: number
  bs: number
  mode: number
  rightAvailable: boolean
  /** MI-aligned luma dimensions. libvpx edge-extends intra
   *  prediction at y_width/y_height (the coded size aligned to 8),
   *  while writes still use the padded plane stride. */
  edgeWidth: number
  edgeHeight: number
  /** Overrides the default x>0 test for tile-left edges. */
  leftAvailable?: boolean
}

/** Predict one TU into the plane (writes the prediction samples). */
export function predictIntraIntoPlane(args: Vp9IntraPredictArgs): void {
  const { planes, plane, x, y, bs, mode, rightAvailable } = args
  const source = args.sourcePlanes ?? planes
  const planeData = plane === 0 ? planes.y : plane === 1 ? planes.u : planes.v
  const sourceData = plane === 0 ? source.y : plane === 1 ? source.u : source.v
  const planeWidth = plane === 0 ? planes.width : chromaWidth(planes.width)
  const planeHeight = plane === 0 ? planes.height : chromaHeight(planes.height)
  const sourceWidth = plane === 0 ? source.width : chromaWidth(source.width)
  const stride = planeWidth
  const edgeWidth = plane === 0 ? args.edgeWidth : chromaWidth(args.edgeWidth)
  const edgeHeight = plane === 0 ? args.edgeHeight : chromaHeight(args.edgeHeight)
  const edges = buildIntraEdges(
    sourceData,
    edgeWidth,
    edgeHeight,
    sourceWidth,
    x,
    y,
    bs,
    rightAvailable,
    args.leftAvailable,
  )
  const pred = predictBlock(mode, bs, edges)
  if (x < 0 || y < 0 || x + bs > planeWidth || y + bs > planeHeight) {
    throw new Error(`intra prediction OOB plane=${plane} x=${x} y=${y} bs=${bs} plane=${planeWidth}x${planeHeight} mode=${mode}`)
  }
  for (let r = 0; r < bs; r++) {
    planeData.set(pred.subarray(r * bs, (r + 1) * bs), (y + r) * stride + x)
  }
}

/** Allocate tight-packed YUV planes for a frame. */
export function createVp9Planes(width: number, height: number): Vp9Planes {
  const cw = chromaWidth(width)
  const ch = chromaHeight(height)
  return {
    width,
    height,
    y: new Uint8Array(width * height),
    u: new Uint8Array(cw * ch),
    v: new Uint8Array(cw * ch),
  }
}

/** Allocate the MI-aligned reconstruction surface for a visible
 *  frame. The visible width/height stay on the header/reference slot;
 *  these planes carry the padding libvpx reconstructs and loop-filters
 *  before the visible crop. */
export function createVp9PaddedPlanes(width: number, height: number): Vp9Planes {
  // The MI-aligned surface plus a 32-pixel border: a 32×32 transform
  // at the last MI row/column writes past the visible frame (libvpx
  // reconstructs into a bordered YV12 buffer, then crops). The crop
  // and the loop-filter masks only expose the visible/MI regions.
  const paddedW = ((width + 7) & ~7) + 32
  const paddedH = ((height + 7) & ~7) + 32
  return createVp9Planes(paddedW, paddedH)
}