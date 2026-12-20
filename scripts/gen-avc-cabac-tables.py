#!/usr/bin/env python3
"""Generates src/lib/avc/cabac-tables.ts from JM 19.0's headers
(ldecod/inc/biaridecod.h: the rLPS table = spec Table 9-44, the state
transition tables = Table 9-45a/b) — transcribed by the SCRIPT, never
by hand (the BETA lesson). The engine's unit test pins spot-rows
against the same source.

Usage: python3 scripts/gen-avc-cabac-tables.py [jm-root]
"""
import os
import re
import sys

JM_ROOT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/opencode/jm19fresh/JM"
HEADER = os.path.join(JM_ROOT, "ldecod", "inc", "biaridecod.h")


def table_of(name: str, count: int) -> list[list[int]]:
    src = open(HEADER, encoding="latin-1").read()
    m = re.search(name + r"\[[0-9]+\]\[4\]\s*=\s*\{(.*?)\n\};", src, re.S)
    assert m, name
    vals = [int(x) for x in re.findall(r"\d+", m.group(1))]
    assert len(vals) == count * 4, (name, len(vals))
    return [vals[i * 4:(i + 1) * 4] for i in range(count)]


def flat_table_of(name: str, count: int) -> list[int]:
    src = open(HEADER, encoding="latin-1").read()
    m = re.search(name + r"\[[0-9]+\]\s*=\s*\{(.*?)\n\};", src, re.S)
    assert m, name
    vals = [int(x) for x in re.findall(r"\d+", m.group(1))]
    assert len(vals) == count, (name, len(vals))
    return vals


def fmt_rows(rows: list[list[int]]) -> str:
    return "\n".join("  [" + ", ".join(str(v) for v in row) + "]," for row in rows)


def main() -> None:
    rps = table_of("rLPS_table_64x4", 64)
    lps = flat_table_of("AC_next_state_LPS_64", 64)
    mps = flat_table_of("AC_next_state_MPS_64", 64)

    # Sanity: the spec's known shape (spot-rows the tests also pin).
    assert rps[0] == [128, 176, 208, 240]
    assert rps[63] == [2, 2, 2, 2]
    assert mps[0] == 1 and mps[62] == 62 and mps[63] == 63
    assert lps[0] == 0 and lps[1] == 0 and lps[63] == 63
    # Monotone non-increasing down the states (more probable MPS →
    # smaller LPS interval), per column.
    for col in range(4):
        for i in range(63):
            assert rps[i][col] >= rps[i + 1][col], (i, col)

    out = f"""/**
 * CABAC's arithmetic engine tables — GENERATED from JM 19.0's
 * ldecod/inc/biaridecod.h by scripts/gen-avc-cabac-tables.py (do not
 * edit by hand). rLPS = spec Table 9-44 (rangeTabLPS); the state
 * transitions = Tables 9-45a/b (transIdxLPS / transIdxMPS).
 */

/** Table 9-44: the LPS sub-interval size by [pStateIdx][qCodIRangeIdx]. */
export const RANGE_TAB_LPS: readonly (readonly number[])[] = [
{fmt_rows(rps)}
]

/** Table 9-45a: transIdxLPS — the state after an LPS. */
export const TRANS_IDX_LPS: readonly number[] = [
  {', '.join(str(v) for v in lps)},
]

/** Table 9-45b: transIdxMPS — the state after an MPS. */
export const TRANS_IDX_MPS: readonly number[] = [
  {', '.join(str(v) for v in mps)},
]
"""
    with open(os.path.join(os.path.dirname(__file__), "..", "src", "lib", "avc", "cabac-tables.ts"), "w") as f:
        f.write(out)
    print("wrote src/lib/avc/cabac-tables.ts")


if __name__ == "__main__":
    main()
