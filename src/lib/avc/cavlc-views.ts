/**
 * The CAVLC tables as HuffmanTableInfo — the codes tab's shared table
 * view (sorting, filtering, the tree) over the spec's fixed VLC
 * tables. CAVLC is NOT Huffman: the tables are fixed in the H.264
 * spec (generated here from the spec markdown) and selected by
 * context (nC, totalCoeff, zerosLeft), not built from the file's
 * data. But every variant is a COMPLETE PREFIX CODE — which is all
 * the shared view and the tree need. The unit test pins that
 * invariant.
 */
import type { HuffmanTableInfo } from '../huffman'
import type { AvcCavlcStep } from '../steps'
import {
  TOKEN_01, TOKEN_23, TOKEN_4p, TOKEN_8p, TOKEN_m1,
  TOTAL_ZEROS, TOTAL_ZEROS_CHROMA_DC, RUN_BEFORE,
} from './cavlc-tables'

/** The three table families (the chips). */
export type CavlcFamily = 'token' | 'total-zeros' | 'run-before'

export const FAMILY_LABELS: Record<CavlcFamily, string> = {
  token: 'coeff_token',
  'total-zeros': 'total_zeros',
  'run-before': 'run_before',
}

export interface CavlcVariant {
  /** Stable key: `token:4p`, `tz:l3`, `tz:c2`, `rb:7`. */
  key: string
  family: CavlcFamily
  /** The variant sub-row's chip label. */
  label: string
  /** The spec table (the caption's name). */
  spec: string
  info: HuffmanTableInfo
}

const binary = (code: number, len: number): string =>
  len === 0 ? '' : (code >>> 0).toString(2).padStart(len, '0')

/** Adapt [code, bits, ...payload] entries into the shared table shape.
 *  `symbolOf` picks the sortable value (the payload users care about);
 *  the meaning column derives from it via the alphabet. The entries
 *  are emitted in CANONICAL order (by code length, then code) — the
 *  shared view's "by code" shows entries as given, so the adapter
 *  must do what a real Huffman table's construction does. */
function adapt(
  entries: readonly (readonly number[])[],
  alphabet: string,
  symbolOf: (payload: readonly number[]) => number,
): HuffmanTableInfo {
  let kraft = 0
  const out = entries
    .map((e) => {
      kraft += 2 ** -(e[1] as number)
      return {
        symbol: symbolOf(e.slice(2)),
        codeBinary: binary(e[0] as number, e[1] as number),
        codeLength: e[1] as number,
      }
    })
    .sort(
      (a, b) =>
        a.codeLength - b.codeLength ||
        (a.codeBinary < b.codeBinary ? -1 : a.codeBinary > b.codeBinary ? 1 : 0),
    )
  return {
    entries: out,
    symbolCount: out.length,
    complete: Math.abs(kraft - 1) < 1e-9,
    empty: out.length === 0,
    alphabet,
  }
}

/** Every variant, in family order. */
export const CAVLC_VARIANTS: readonly CavlcVariant[] = [
  ...(
    [
      ['01', 'nC 0–1', TOKEN_01],
      ['23', 'nC 2–3', TOKEN_23],
      ['4p', 'nC 4–7', TOKEN_4p],
      ['8p', 'nC 8+', TOKEN_8p],
      ['m1', 'chroma DC (nC −1)', TOKEN_m1],
    ] as const
  ).map(([id, label, table]) => ({
    key: `token:${id}`,
    family: 'token' as const,
    label,
    spec: 'Table 9-5, coeff_token',
    info: adapt(table, `coeff_token, ${label}`, (p) => ((p[1] ?? 0) << 2) | (p[0] ?? 0)),
  })),
  ...Array.from({ length: 15 }, (_, i) => i + 1).map((tc) => ({
    key: `tz:l${tc}`,
    family: 'total-zeros' as const,
    label: `totalCoeff ${tc}`,
    spec: `Table ${tc > 7 ? '9-8' : '9-7'}, total_zeros (luma)`,
    info: adapt(TOTAL_ZEROS[tc]!, `total_zeros, luma totalCoeff ${tc}`, (p) => p[0]!),
  })),
  ...Array.from({ length: 3 }, (_, i) => i + 1).map((tc) => ({
    key: `tz:c${tc}`,
    family: 'total-zeros' as const,
    label: `chroma DC, totalCoeff ${tc}`,
    spec: 'Table 9-9(a), total_zeros (chroma DC)',
    info: adapt(TOTAL_ZEROS_CHROMA_DC[tc]!, `total_zeros, chroma DC totalCoeff ${tc}`, (p) => p[0]!),
  })),
  ...Array.from({ length: 7 }, (_, i) => i + 1).map((zl) => ({
    key: `rb:${zl}`,
    family: 'run-before' as const,
    label: `zerosLeft ${zl === 7 ? '> 6' : zl}`,
    spec: 'Table 9-10, run_before',
    info: adapt(RUN_BEFORE[zl]!, `run_before, zerosLeft ${zl === 7 ? '> 6' : zl}`, (p) => p[0]!),
  })),
]

/** The variant a VLC read used (null on t1/level — raw bits and
 *  structured codes, no table). `totalCoeff` disambiguates the
 *  total_zeros variant (it selects the sub-table). */
export function variantOfStep(
  step: AvcCavlcStep,
  chromaDc: boolean,
  totalCoeff: number | undefined,
): CavlcVariant | null {
  if (step.kind === 'coeff-token') return CAVLC_VARIANTS.find((v) => v.key === `token:${step.table}`) ?? null
  if (step.kind === 'total-zeros') {
    const key = chromaDc ? `tz:c${totalCoeff ?? 0}` : `tz:l${totalCoeff ?? 0}`
    return CAVLC_VARIANTS.find((v) => v.key === key) ?? null
  }
  if (step.kind === 'run-before') {
    return CAVLC_VARIANTS.find((v) => v.key === `rb:${Math.min(step.zerosLeft ?? 1, 7)}`) ?? null
  }
  return null
}
