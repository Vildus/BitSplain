/**
 * The plane-based prediction view: computes a block's intra
 * prediction from the PRE-FILTER planes — exactly what the
 * reconstruction used (its top-sample stash is a copy of those
 * pixels; the edge rules mirror the cache initialization). The
 * exactness is pinned by test: prediction + IDCT(residuals) must
 * equal the pre-filter plane crop for every block.
 */
import type { Vp8Planes } from './reconstruct'

/** The edge rules, mirroring the reconstruction's cache init:
 *  row −1 is 127 (and the 4 top-right pixels replicate the last top
 *  pixel at the right border), the left column is 129. */
function sample(planes: Vp8Planes, plane: 0 | 1 | 2, x: number, y: number): number {
  const w = plane === 0 ? planes.yStride : planes.uvStride
  const buf = plane === 0 ? planes.y : plane === 1 ? planes.u : planes.v
  // y < 0 only happens at the frame's top row: the 127 strip (the
  // corner included). x < 0 only at the left edge: the 129 column.
  if (y < 0) return 127
  if (x < 0) return 129
  if (x >= w) {
    // Beyond the MB-aligned plane: only read for the rightmost
    // sub-blocks' top-right inputs (handled by the caller's
    // right-edge replication); fall back to the row's last value.
    return buf[y * w + (w - 1)]!
  }
  return buf[y * w + x]!
}

const avg2 = (a: number, b: number): number => (a + b + 1) >> 1
const avg3 = (a: number, b: number, c: number): number => (a + 2 * b + c + 2) >> 2
const clip1 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v)

/** Predict one luma 4×4 sub-block (the ten directional modes).
 *  The MB origin is needed for the top-right inputs: the rightmost
 *  sub-block column reads the MB's OWN top-right strip (replicated
 *  down by the reconstruction), not the block's above row. */
export function predictLuma4(
  pre: Vp8Planes,
  mbX: number,
  mbY: number,
  sub: number,
  mode: number,
  mbRightEdge: boolean,
): number[] {
  const x0 = mbX * 16 + (sub % 4) * 4
  const y0 = mbY * 16 + Math.floor(sub / 4) * 4
  const g = (dx: number, dy: number): number => sample(pre, 0, x0 + dx, y0 + dy)
  // The top-right inputs: cols past the block. Only the RIGHTMOST
  // sub-block column (sub % 4 === 3) reads past the macroblock —
  // from the MB's top row, replicated down by the reconstruction;
  // at the frame's right edge, the MB's last top pixel.
  const tr = (i: number): number => {
    if (i <= 3 || sub % 4 < 3) return sample(pre, 0, x0 + i, y0 - 1)
    if (mbRightEdge) return sample(pre, 0, mbX * 16 + 15, mbY * 16 - 1)
    return sample(pre, 0, mbX * 16 + 12 + i, mbY * 16 - 1)
  }
  const top = (i: number): number => tr(i)
  const out = new Array<number>(16).fill(0)
  const set = (x: number, y: number, v: number) => {
    out[y * 4 + x] = v
  }
  switch (mode) {
    case 0: {
      // B_DC_PRED
      let dc = 4
      for (let i = 0; i < 4; i++) dc += g(i, -1) + g(-1, i)
      dc >>= 3
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) set(x, y, dc)
      return out
    }
    case 1: {
      // B_TM_PRED
      const tl = g(-1, -1)
      for (let y = 0; y < 4; y++) {
        const left = g(-1, y)
        for (let x = 0; x < 4; x++) set(x, y, clip1(left + g(x, -1) - tl))
      }
      return out
    }
    case 2: {
      // B_VE_PRED
      const vals = [
        avg3(g(-1, -1), g(0, -1), g(1, -1)),
        avg3(g(0, -1), g(1, -1), g(2, -1)),
        avg3(g(1, -1), g(2, -1), g(3, -1)),
        avg3(g(2, -1), g(3, -1), top(4)),
      ]
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) set(x, y, vals[x]!)
      return out
    }
    case 3: {
      // B_HE_PRED
      const rows = [
        avg3(g(-1, -1), g(-1, 0), g(-1, 1)),
        avg3(g(-1, 0), g(-1, 1), g(-1, 2)),
        avg3(g(-1, 1), g(-1, 2), g(-1, 3)),
        avg3(g(-1, 2), g(-1, 3), g(-1, 3)),
      ]
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) set(x, y, rows[y]!)
      return out
    }
    case 4: {
      // B_LD_PRED (down-left)
      const A = g(0, -1), B = g(1, -1), C = g(2, -1), D = g(3, -1)
      const E = top(4), F = top(5), G = top(6), H = top(7)
      set(0, 0, avg3(A, B, C)); set(1, 0, avg3(B, C, D)); set(0, 1, avg3(B, C, D)); set(2, 0, avg3(C, D, E)); set(1, 1, avg3(C, D, E)); set(0, 2, avg3(C, D, E))
      set(3, 0, avg3(D, E, F)); set(2, 1, avg3(D, E, F)); set(1, 2, avg3(D, E, F)); set(0, 3, avg3(D, E, F))
      set(3, 1, avg3(E, F, G)); set(2, 2, avg3(E, F, G)); set(1, 3, avg3(E, F, G))
      set(3, 2, avg3(F, G, H)); set(2, 3, avg3(F, G, H))
      set(3, 3, avg3(G, H, H))
      return out
    }
    case 5: {
      // B_RD_PRED (down-right)
      const I = g(-1, 0), J = g(-1, 1), K = g(-1, 2), L = g(-1, 3)
      const X = g(-1, -1)
      const A = g(0, -1), B = g(1, -1), C = g(2, -1), D = g(3, -1)
      set(0, 3, avg3(J, K, L)); set(1, 3, avg3(I, J, K)); set(0, 2, avg3(I, J, K))
      set(2, 3, avg3(X, I, J)); set(1, 2, avg3(X, I, J)); set(0, 1, avg3(X, I, J))
      set(3, 3, avg3(A, X, I)); set(2, 2, avg3(A, X, I)); set(1, 1, avg3(A, X, I)); set(0, 0, avg3(A, X, I))
      set(3, 2, avg3(B, A, X)); set(2, 1, avg3(B, A, X)); set(1, 0, avg3(B, A, X))
      set(3, 1, avg3(C, B, A)); set(2, 0, avg3(C, B, A))
      set(3, 0, avg3(D, C, B))
      return out
    }
    case 6: {
      // B_VR_PRED (vertical-right)
      const I = g(-1, 0), J = g(-1, 1), K = g(-1, 2)
      const X = g(-1, -1)
      const A = g(0, -1), B = g(1, -1), C = g(2, -1), D = g(3, -1)
      set(0, 0, avg2(X, A)); set(1, 2, avg2(X, A))
      set(1, 0, avg2(A, B)); set(2, 2, avg2(A, B))
      set(2, 0, avg2(B, C)); set(3, 2, avg2(B, C))
      set(3, 0, avg2(C, D))
      set(0, 3, avg3(K, J, I)); set(0, 2, avg3(J, I, X))
      set(0, 1, avg3(I, X, A)); set(1, 3, avg3(I, X, A))
      set(1, 1, avg3(X, A, B)); set(2, 3, avg3(X, A, B))
      set(2, 1, avg3(A, B, C)); set(3, 3, avg3(A, B, C))
      set(3, 1, avg3(B, C, D))
      return out
    }
    case 7: {
      // B_VL_PRED (vertical-left)
      const A = g(0, -1), B = g(1, -1), C = g(2, -1), D = g(3, -1)
      const E = top(4), F = top(5), G = top(6), H = top(7)
      set(0, 0, avg2(A, B)); set(1, 0, avg2(B, C)); set(0, 2, avg2(B, C))
      set(2, 0, avg2(C, D)); set(1, 2, avg2(C, D)); set(3, 0, avg2(D, E)); set(2, 2, avg2(D, E))
      set(0, 1, avg3(A, B, C)); set(1, 1, avg3(B, C, D)); set(0, 3, avg3(B, C, D))
      set(2, 1, avg3(C, D, E)); set(1, 3, avg3(C, D, E)); set(3, 1, avg3(D, E, F)); set(2, 3, avg3(D, E, F))
      set(3, 2, avg3(E, F, G)); set(3, 3, avg3(F, G, H))
      return out
    }
    case 8: {
      // B_HD_PRED (horizontal-down)
      const I = g(-1, 0), J = g(-1, 1), K = g(-1, 2), L = g(-1, 3)
      const X = g(-1, -1)
      const A = g(0, -1), B = g(1, -1), C = g(2, -1)
      set(0, 0, avg2(I, X)); set(2, 1, avg2(I, X))
      set(0, 1, avg2(J, I)); set(2, 2, avg2(J, I))
      set(0, 2, avg2(K, J)); set(2, 3, avg2(K, J))
      set(0, 3, avg2(L, K))
      set(3, 0, avg3(A, B, C)); set(2, 0, avg3(X, A, B))
      set(1, 0, avg3(I, X, A)); set(3, 1, avg3(I, X, A))
      set(1, 1, avg3(J, I, X)); set(3, 2, avg3(J, I, X))
      set(1, 2, avg3(K, J, I)); set(3, 3, avg3(K, J, I))
      set(1, 3, avg3(L, K, J))
      return out
    }
    default: {
      // B_HU_PRED (horizontal-up)
      const I = g(-1, 0), J = g(-1, 1), K = g(-1, 2), L = g(-1, 3)
      set(0, 0, avg2(I, J)); set(2, 0, avg2(J, K)); set(0, 1, avg2(J, K))
      set(2, 1, avg2(K, L)); set(0, 2, avg2(K, L)); set(1, 0, avg3(I, J, K))
      set(3, 0, avg3(J, K, L)); set(1, 1, avg3(J, K, L)); set(3, 1, avg3(K, L, L)); set(1, 2, avg3(K, L, L))
      set(3, 2, L); set(2, 2, L); set(0, 3, L); set(1, 3, L); set(2, 3, L); set(3, 3, L)
      return out
    }
  }
}

/** Predict a whole macroblock's luma (16×16 mode) or chroma (8×8):
 *  DC (with the edge variants), V, H, TM. Size 16 for luma, 8 for
 *  chroma. */
export function predictSquare(
  pre: Vp8Planes,
  plane: 0 | 1 | 2,
  x0: number,
  y0: number,
  size: number,
  mode: number,
): number[] {
  const g = (dx: number, dy: number): number => sample(pre, plane, x0 + dx, y0 + dy)
  const out = new Array<number>(size * size).fill(0)
  const set = (x: number, y: number, v: number) => {
    out[y * size + x] = v
  }
  const half = size / 2
  switch (mode) {
    case 0: {
      // DC (with the frame-edge variants)
      let dc: number
      const topOk = y0 > 0
      const leftOk = x0 > 0
      if (topOk && leftOk) {
        dc = size === 16 ? 16 : 8
        for (let i = 0; i < size; i++) dc += g(i, -1) + g(-1, i)
        dc >>= size === 16 ? 5 : 4
      } else if (leftOk) {
        dc = size === 16 ? 8 : 4
        for (let i = 0; i < size; i++) dc += g(-1, i)
        dc >>= size === 16 ? 4 : 3
      } else if (topOk) {
        dc = size === 16 ? 8 : 4
        for (let i = 0; i < size; i++) dc += g(i, -1)
        dc >>= size === 16 ? 4 : 3
      } else {
        dc = 0x80
      }
      void half
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) set(x, y, dc)
      return out
    }
    case 1: {
      // V: copy the row above
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) set(x, y, g(x, -1))
      return out
    }
    case 2: {
      // H: copy the column to the left
      for (let y = 0; y < size; y++) {
        const left = g(-1, y)
        for (let x = 0; x < size; x++) set(x, y, left)
      }
      return out
    }
    default: {
      // TM: left + top − top-left, clamped
      const tl = g(-1, -1)
      for (let y = 0; y < size; y++) {
        const left = g(-1, y)
        for (let x = 0; x < size; x++) set(x, y, clip1(left + g(x, -1) - tl))
      }
      return out
    }
  }
}
