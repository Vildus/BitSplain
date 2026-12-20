/**
 * The CAVLC table adapter: every spec table variant must be a
 * PREFIX-FREE code — no code is a prefix of another, no duplicates —
 * the invariant that makes the shared HuffmanTableView/HuffmanTree
 * (and the decoder's peek-match) valid over CAVLC's fixed tables,
 * and guards the generated cavlc-tables.ts against regeneration
 * drift. NOTE: some spec tables are deliberately INCOMPLETE (the
 * nC 0–8+ columns, total_zeros at totalCoeff 1, run_before's
 * zerosLeft > 6 column leave code space unused — never sent by a
 * valid encoder); the shared view's complete/incomplete badge shows
 * that honestly.
 */
import { describe, expect, it } from 'vitest'

import { CAVLC_VARIANTS, variantOfStep } from '@/lib/avc/cavlc-views'
import type { AvcCavlcStep } from '@/lib/steps'

describe('the CAVLC table variants', () => {
  it('every variant is a prefix-free code with unique codes', () => {
    expect(CAVLC_VARIANTS.length).toBeGreaterThan(20)
    for (const v of CAVLC_VARIANTS) {
      const codes = v.info.entries.map((e) => e.codeBinary).sort()
      expect(new Set(codes).size, `${v.key} unique codes`).toBe(codes.length)
      for (let i = 0; i < codes.length - 1; i++) {
        expect(
          codes[i + 1]!.startsWith(codes[i]!),
          `${v.key}: "${codes[i]}" is a prefix of "${codes[i + 1]}"`,
        ).toBe(false)
      }
    }
  })

  it('the known-incomplete spec tables are flagged (honestly, not complete)', () => {
    // Table 9-5's luma columns and two sub-tables leave code space
    // unused; the adapter reports it.
    const byKey = new Map(CAVLC_VARIANTS.map((v) => [v.key, v]))
    expect(byKey.get('token:01')!.info.complete).toBe(false)
    expect(byKey.get('token:4p')!.info.complete).toBe(false)
    expect(byKey.get('tz:l1')!.info.complete).toBe(false)
    // Most sub-tables are exactly complete.
    expect(byKey.get('tz:l2')!.info.complete).toBe(true)
    expect(byKey.get('tz:c1')!.info.complete).toBe(true)
    expect(byKey.get('rb:1')!.info.complete).toBe(true)
  })

  it('the variant families and counts match the spec tables', () => {
    const by = (f: string) => CAVLC_VARIANTS.filter((v) => v.family === f)
    // Table 9-5's five nC columns.
    expect(by('token').length).toBe(5)
    // total_zeros: luma totalCoeff 1–15 (Tables 9-7/9-8) + the
    // chroma DC's 1–3 (Table 9-9a).
    expect(by('total-zeros').length).toBe(18)
    // run_before: zerosLeft 1..>6 (Table 9-10).
    expect(by('run-before').length).toBe(7)
  })

  it('the entries are emitted in CANONICAL order (by code length, then code)', () => {
    // The shared view's "by code" shows entries as given — the
    // adapter must hand over canonical order like a real Huffman
    // table's construction does (the spec tables are payload-ordered,
    // which is why "by code" used to equal "by symbol").
    for (const v of CAVLC_VARIANTS) {
      const es = v.info.entries
      for (let i = 0; i < es.length - 1; i++) {
        const a = es[i]!
        const b = es[i + 1]!
        expect(
          a.codeLength < b.codeLength ||
            (a.codeLength === b.codeLength && a.codeBinary <= b.codeBinary),
          `${v.key}: "${a.codeBinary}" after "${b.codeBinary}"`,
        ).toBe(true)
      }
    }
    // The order genuinely differs from by-symbol for at least some
    // tables (the sort has something to do).
    const differing = CAVLC_VARIANTS.filter((v) =>
      v.info.entries.some((e, i, arr) => arr.slice(0, i).some((p) => p.symbol > e.symbol)),
    )
    expect(differing.length).toBeGreaterThan(0)
  })

  it('a spot row: the nC 0–1 column\'s shortest code is the empty block', () => {
    const first = CAVLC_VARIANTS[0]!
    expect(first.key).toBe('token:01')
    const empty = first.info.entries.find((e) => e.symbol === 0) // (0 T1s, 0 totalCoeff)
    expect(empty?.codeBinary).toBe('1')
    expect(empty?.codeLength).toBe(1)
  })

  it('variantOfStep picks by context (null on t1/level — no table)', () => {
    const token: AvcCavlcStep = {
      type: 'avc:cavlc', category: 'avc', bitStart: 0, bitEnd: 1,
      kind: 'coeff-token', mbIndex: 0, mbRow: 0, mbCol: 0, plane: 0, block: 0,
      codeLen: 1, code: 1, table: '4p', totalCoeff: 3, trailingOnes: 1,
    }
    expect(variantOfStep(token, false, undefined)?.key).toBe('token:4p')
    const tz: AvcCavlcStep = {
      ...token, kind: 'total-zeros', totalZeros: 4,
    }
    expect(variantOfStep(tz, false, 6)?.key).toBe('tz:l6')
    expect(variantOfStep(tz, true, 2)?.key).toBe('tz:c2')
    const rb: AvcCavlcStep = {
      ...token, kind: 'run-before', zerosLeft: 9, run: 2,
    }
    expect(variantOfStep(rb, false, undefined)?.key).toBe('rb:7')
    const t1: AvcCavlcStep = { ...token, kind: 't1' }
    expect(variantOfStep(t1, false, undefined)).toBeNull()
    const level: AvcCavlcStep = { ...token, kind: 'level' }
    expect(variantOfStep(level, false, undefined)).toBeNull()
  })
})
