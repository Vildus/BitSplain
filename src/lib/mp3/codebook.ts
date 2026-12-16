/**
 * The MP3 Huffman codebooks, unpacked for display.
 *
 * minimp3 stores the 32 big-value tables and the two count1 tables as
 * packed lookup trees (the ISO/IEC 11172-3 2.4.14/2.4.15 tables). The
 * decoder walks them with 5-bit (big values) or 4-bit (count1) peeks,
 * descending through negative "subtree" entries; this module enumerates
 * every code exactly the way the decoder consumes bits, so the UI can
 * show the real tree and the full (code → values) list.
 */
import { tab32, tab33, tabs, tabindex } from './tables'

export interface BigValueCode {
  /** The code's bit pattern, MSB first. */
  code: number
  codeLen: number
  /** The two magnitudes (15 = escaped via linbits). */
  x: number
  y: number
}

export interface Count1Code {
  code: number
  codeLen: number
  /** Which quad components are nonzero — the nibble as stored in the
   *  packed leaf: bit 3 = v, bit 2 = w, bit 1 = x, bit 0 = y (the
   *  stream then carries one sign bit per set bit, in v,w,x,y order). */
  mask: number
}

const bigValueCache = new Map<number, BigValueCode[]>()
const count1Cache = new Map<number, Count1Code[]>()

/** All (code, x, y) entries of big-value table `table` (0..31). */
export function bigValueCodes(table: number): BigValueCode[] {
  const cached = bigValueCache.get(table)
  if (cached) return cached
  const base = tabindex[table]!
  const out: BigValueCode[] = []
  const seen = new Set<string>()
  // DFS over the packed tree. State: the peek width `w`, the lookup
  // offset (0 at the root; `-(previous leaf >> 3)` after a descent),
  // and the bit path so far. A leaf resolves `leaf >> 8` bits AT ITS
  // LEVEL — the total code length is the descent bits plus that, and
  // the level contributes the top bits of its peeked window (verified:
  // no leaf in any table resolves more than its window width).
  const walk = (prefix: number, prefixLen: number, w: number, delta: number): void => {
    for (let v = 0; v < (1 << w); v++) {
      const leaf = tabs[base + v + delta]!
      if (leaf < 0) {
        walk(((prefix << w) | v) >>> 0, prefixLen + w, leaf & 7, -(leaf >> 3))
        continue
      }
      const levelLen = leaf >> 8
      const levelBits = v >>> (w - levelLen)
      const total = prefixLen + levelLen
      const code = ((prefix << levelLen) | levelBits) >>> 0
      const key = `${total}:${code}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ code, codeLen: total, x: leaf & 15, y: (leaf >> 4) & 15 })
    }
  }
  walk(0, 0, 5, 0)
  out.sort((a, b) => a.codeLen - b.codeLen || a.code - b.code)
  bigValueCache.set(table, out)
  return out
}

/** All (code, mask) entries of count1 table 0 (A) or 1 (B). */
export function count1Codes(which: number): Count1Code[] {
  const cached = count1Cache.get(which)
  if (cached) return cached
  const cb = which ? tab33 : tab32
  const out: Count1Code[] = []
  const seen = new Set<string>()
  for (let v = 0; v < 16; v++) {
    const leaf = cb[v]!
    if (leaf & 8) {
      const codeLen = leaf & 7
      const key = `${codeLen}:${v >>> (4 - codeLen)}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({ code: v >>> (4 - codeLen), codeLen, mask: leaf >> 4 })
      }
      continue
    }
    // Second level: (leaf & 3) more bits, at offset leaf >> 3.
    const w2 = leaf & 3
    const off = leaf >> 3
    for (let v2 = 0; v2 < 1 << w2; v2++) {
      const leaf2 = cb[off + v2]!
      const codeLen = leaf2 & 7
      const total = 4 + w2
      const path = (v << w2) | v2
      const code = total > codeLen ? path >>> (total - codeLen) : path
      const key = `${codeLen}:${code}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ code, codeLen, mask: leaf2 >> 4 })
    }
  }
  out.sort((a, b) => a.codeLen - b.codeLen || a.code - b.code)
  count1Cache.set(which, out)
  return out
}

/** The binary tree of a code list: each code inserted as a leaf at its
 *  length; edge labels carry the bit run from the previous branch point. */
export interface CodeTreeNode {
  /** The bit run from the last branch point ('' for the root). */
  label: string
  /** The code ending at this node, when it is a leaf. */
  leaf?: { code: number; codeLen: number }
  child0?: CodeTreeNode
  child1?: CodeTreeNode
}

export function buildCodeTree<T extends { code: number; codeLen: number }>(codes: T[]): CodeTreeNode {
  const root: CodeTreeNode = { label: '' }
  for (const entry of codes) {
    let node = root
    let run = ''
    for (let i = 0; i < entry.codeLen; i++) {
      const bit = (entry.code >>> (entry.codeLen - 1 - i)) & 1
      run += bit ? '1' : '0'
      let child = bit ? node.child1 : node.child0
      if (!child) {
        child = { label: run }
        if (bit) node.child1 = child
        else node.child0 = child
      }
      node = child
    }
    node.leaf = { code: entry.code, codeLen: entry.codeLen }
  }
  return root
}
