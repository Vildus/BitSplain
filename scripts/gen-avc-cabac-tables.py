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
# ffmpeg's sources (the corpus's own oracle version): the flat ctxIdx
# context-init table (the spec's Table 9-12 layout) and the residual
# context-offset tables.
FF = sys.argv[2] if len(sys.argv) > 2 else "/tmp/opencode/mp3-shakeout/ffmpeg-src/libavcodec"
FF_CABAC_H264 = os.path.join(FF, "h264_cabac.c")
FF_CABAC = os.path.join(FF, "cabac.c")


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


def ff_init_table() -> list[list[int]]:
    """ffmpeg's cabac_context_init_I[1024][2] — the spec's flat ctxIdx
    (slope, intercept) pairs for I-slices (Table 9-12's layout)."""
    src = open(FF_CABAC_H264, encoding="latin-1").read()
    m = re.search(r"cabac_context_init_I\[1024\]\[2\]\s*=\s*\{(.*?)\n\};", src, re.S)
    assert m
    pairs = re.findall(r"\{\s*(-?\d+),\s*(-?\d+)\s*\}", m.group(1))
    assert len(pairs) == 1024, len(pairs)
    return [[int(a), int(b)] for a, b in pairs]


def ff_init_pb_table() -> list[list[list[int]]]:
    """ffmpeg's cabac_context_init_PB[3][1024][2] — the spec's
    Table 9-13 (P, SP and B slices SHARE one table per cabac_init_idc;
    only contexts 0..104 and the B suffixes differ from I's)."""
    src = open(FF_CABAC_H264, encoding="latin-1").read()
    m = re.search(r"cabac_context_init_PB\[3\]\[1024\]\[2\]\s*=\s*\{(.*?)\n\};", src, re.S)
    assert m
    pairs = re.findall(r"\{\s*(-?\d+),\s*(-?\d+)\s*\}", m.group(1))
    assert len(pairs) == 3 * 1024, len(pairs)
    vals = [[int(a), int(b)] for a, b in pairs]
    return [vals[i * 1024:(i + 1) * 1024] for i in range(3)]


def ff_static_ints(src_name: str, decl: str, count: int) -> list[int]:
    src = open(src_name, encoding="latin-1").read()
    m = re.search(decl + r"\s*=\s*\{(.*?)\};", src, re.S)
    assert m, decl
    body = re.sub(r"//[^\n]*", "", m.group(1))
    body = re.sub(r"/\*.*?\*/", "", body, flags=re.S)
    # The cells are sums ("105+0") — evaluate each.
    vals = [int(eval(cell, {"__builtins__": {}}, {})) for cell in re.findall(r"[-\d+]+", body)]
    assert len(vals) == count, (decl, len(vals))
    return vals


def fmt_rows(rows: list[list[int]]) -> str:
    return "\n".join("  [" + ", ".join(str(v) for v in row) + "]," for row in rows)


def ff_last8() -> list[int]:
    """The last-coefficient 8x8 context offsets — a commented SECTION
    of ffmpeg's flat ff_h264_cabac_tables array (cabac.c)."""
    src = open(FF_CABAC, encoding="latin-1").read()
    i = src.index("// last_coeff_flag_offset_8x8")
    # Skip the comment line itself — its "8x8" contains digits that
    # would otherwise shift the table (the exact bug this replaces).
    body = src[src.index("\n", i):]
    vals = [int(x) for x in re.findall(r"\d+", body)[:63]]
    assert len(vals) == 63
    return vals


def main() -> None:
    rps = table_of("rLPS_table_64x4", 64)
    lps = flat_table_of("AC_next_state_LPS_64", 64)
    mps = flat_table_of("AC_next_state_MPS_64", 64)
    ctxInit = ff_init_table()
    ctxInitPb = ff_init_pb_table()

    # ffmpeg's residual machinery tables (h264_cabac.c + cabac.c).
    ff = open(FF_CABAC_H264, encoding="latin-1").read()
    sig_off = ff_static_ints(FF_CABAC_H264, r"static const int significant_coeff_flag_offset\[2\]\[14\]", 28)
    last_off = ff_static_ints(FF_CABAC_H264, r"static const int last_coeff_flag_offset\[2\]\[14\]", 28)
    abs_off = ff_static_ints(FF_CABAC_H264, r"static const int coeff_abs_level_m1_offset\[14\]", 14)
    sig8 = ff_static_ints(FF_CABAC_H264, r"static const uint8_t significant_coeff_flag_offset_8x8\[2\]\[63\]", 126)
    last8 = ff_last8()
    lvl1 = ff_static_ints(FF_CABAC_H264, r"static const uint8_t coeff_abs_level1_ctx\[8\]", 8)
    lvgt1 = ff_static_ints(FF_CABAC_H264, r"static const uint8_t coeff_abs_levelgt1_ctx\[2\]\[8\]", 16)
    ltrans = ff_static_ints(FF_CABAC_H264, r"static const uint8_t coeff_abs_level_transition\[2\]\[8\]", 16)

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
    # The init table's anchors (the spec's Table 9-12 spot rows).
    assert ctxInit[0] == [20, -15] and ctxInit[6] == [-28, 127] and ctxInit[67] == [-7, 72]
    assert ctxInit[60] == [0, 41] and ctxInit[399] == [31, 21] and ctxInit[402] == [-17, 120]
    # The PB table's anchors (the printed source's spot rows): the
    # skip/type/mvd/ref contexts the inter walk reads.
    assert ctxInitPb[0][0] == [20, -15] and ctxInitPb[0][11] == [23, 33]
    assert ctxInitPb[0][20] == [1, 62] and ctxInitPb[0][23] == [17, 50]
    assert ctxInitPb[0][40] == [-3, 69] and ctxInitPb[0][47] == [0, 58] and ctxInitPb[0][54] == [-7, 67]
    # The three cabac_init_idc tables genuinely differ (the mvd
    # contexts at ctxIdx 40: −3/69, −2/69, −11/89).
    assert ctxInitPb[0][40] == [-3, 69] and ctxInitPb[1][40] == [-2, 69] and ctxInitPb[2][40] == [-11, 89]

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

/** The I-slice context init (slope, intercept) pairs — the spec's
 *  Table 9-12 layout in ffmpeg's flat ctxIdx order (GENERATED from
 *  ffmpeg's h264_cabac.c, the corpus's oracle version). preCtxState
 *  = Clip3(1, 126, ((m * Clip3(0, 51, SliceQPY)) >> 4) + n) — §9.3.1. */
export const CONTEXT_INIT_I: readonly (readonly [number, number])[] = [
{chr(10).join('  [' + str(a) + ', ' + str(b) + '],' for a, b in ctxInit)}
]

/** The P/SP/B-slice context init (slope, intercept) pairs — the spec's
 *  Table 9-13, one table per cabac_init_idc (P, SP and B slices share
 *  them; ffmpeg's h264_cabac.c layout — the corpus's oracle version).
 *  preCtxState = Clip3(1, 126, ((m * Clip3(0, 51, SliceQPY)) >> 4) + n). */
export const CONTEXT_INIT_PB: readonly (readonly (readonly [number, number])[])[] = [
{chr(10).join('  [' + chr(10).join('    [' + str(a) + ', ' + str(b) + '],' for a, b in tab) + chr(10) + '  ],' for tab in ctxInitPb)}
]

/** The residual machinery's context-offset bases (ffmpeg's tables,
 *  generated): sig/last/abs per block category [frame, field]. */
export const SIG_FLAG_OFFSET: readonly number[] = [
  {', '.join(str(v) for v in sig_off[:14])},
]
export const LAST_FLAG_OFFSET: readonly number[] = [
  {', '.join(str(v) for v in last_off[:14])},
]
export const ABS_LEVEL_OFFSET: readonly number[] = [
  {', '.join(str(v) for v in abs_off)},
]
/** The 8x8 significance contexts: scan position → ctx offset. */
export const SIG_OFFSET_8X8: readonly number[] = [
  {', '.join(str(v) for v in sig8[:63])},
]
/** The 8x8 last-coefficient contexts: scan position → ctx offset. */
export const LAST_OFFSET_8X8: readonly number[] = [
  {', '.join(str(v) for v in last8)},
]
/** The level node-context maps (ffmpeg's coeff_abs_level tables). */
export const ABS_LEVEL1_CTX: readonly number[] = [
  {', '.join(str(v) for v in lvl1)},
]
export const ABS_LEVELGT1_CTX: readonly number[] = [
  {', '.join(str(v) for v in lvgt1[:8])},
]
export const ABS_LEVEL_TRANSITION: readonly (readonly number[])[] = [
  [{', '.join(str(v) for v in ltrans[:8])}],
  [{', '.join(str(v) for v in ltrans[8:])}],
]
"""
    with open(os.path.join(os.path.dirname(__file__), "..", "src", "lib", "avc", "cabac-tables.ts"), "w") as f:
        f.write(out)
    print("wrote src/lib/avc/cabac-tables.ts")


if __name__ == "__main__":
    main()
