#!/usr/bin/env python3
"""Generates src/lib/webp/vp8/inter-tables.ts — the VP8 inter-frame
constant tables, transcribed by the SCRIPT from the RFC 6386 reference
decoder appendix and libvpx's own source (never by hand — the
BETA/TC0 lesson).

Sources (cached outside the repo, like the H.264 spec markdown and the
JM tree):
  rfc6386.txt          RFC 6386 (the full reference decoder in the
                       appendix: sixtap/bilinear filters, the MV
                       update/default tables, the mode contexts)
  libvpx-entropymode.c trees + default probs (inter ymode/uv/bmode)
  libvpx-decodemv.c    sub_mv_ref_prob3, mbsplit fill tables
  libvpx-findnearmv.c  vp8_mbsplit_offset

Usage: python3 scripts/gen-vp8-inter-tables.py [rfc-dir]
"""
import re
import sys

RFC_DIR = sys.argv[1] if len(sys.argv) > 1 else "/tmp/opencode"


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def c_array(text, name):
    """The brace body of the first `name[...] = { ... };` (comments
    between the name and the brace are skipped)."""
    m = re.search(re.escape(name) + r"[^=]*=\s*(?:/\*.*?\*/\s*)?\{", text, flags=re.S)
    if not m:
        raise SystemExit(f"table {name} not found")
    i = m.end()
    depth = 1
    j = i
    while depth:
        if text[j] == "{":
            depth += 1
        elif text[j] == "}":
            depth -= 1
        j += 1
    return text[i:j - 1]


def ints(body):
    """Every integer literal in a C array body (comments stripped)."""
    body = re.sub(r"/\*.*?\*/", "", body, flags=re.S)
    body = re.sub(r"//[^\n]*", "", body)
    return [int(x) for x in re.findall(r"-?\d+", body)]


def rows(body):
    """Split a nested C array body into top-level { } rows."""
    out = []
    depth = 0
    start = None
    for i, ch in enumerate(body):
        if ch == "{":
            if depth == 0:
                start = i + 1
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                out.append(body[start:i])
    return out


def scalar_rows(body):
    """Rows of a nested array as lists of ints."""
    return [ints(r) for r in rows(body)]


def strip_comments(body):
    body = re.sub(r"/\*.*?\*/", "", body, flags=re.S)
    return re.sub(r"//[^\n]*", "", body)


# libvpx's enums (blockd.h) — the tree leaves are enum names.
MB_PRED = {
    "DC_PRED": 0, "V_PRED": 1, "H_PRED": 2, "TM_PRED": 3, "B_PRED": 4,
    "NEARESTMV": 5, "NEARMV": 6, "ZEROMV": 7, "NEWMV": 8, "SPLITMV": 9,
}
B_PRED_MODE = {
    "B_DC_PRED": 0, "B_TM_PRED": 1, "B_VE_PRED": 2, "B_HE_PRED": 3,
    "B_LD_PRED": 4, "B_RD_PRED": 5, "B_VR_PRED": 6, "B_VL_PRED": 7,
    "B_HD_PRED": 8, "B_HU_PRED": 9,
    "LEFT4X4": 10, "ABOVE4X4": 11, "ZERO4X4": 12, "NEW4X4": 13,
}


def tree_values(body, enum):
    """Tree leaves are `NAME` or `-NAME`; numbers stay numbers."""
    out = []
    for tok in re.findall(r"-\s*[A-Za-z0-9_]+|\b\d+\b", strip_comments(body)):
        neg = tok.startswith("-")
        name = tok.lstrip("- ").strip()
        if name in enum:
            v = enum[name]
        else:
            v = int(name)
        out.append(-v if neg else v)
    return out


rfc = read(f"{RFC_DIR}/rfc6386.txt")
entropymode = read(f"{RFC_DIR}/libvpx-entropymode.c")
decodemv = read(f"{RFC_DIR}/libvpx-decodemv.c")
findnearmv = read(f"{RFC_DIR}/libvpx-findnearmv.c")

sixtap = scalar_rows(c_array(rfc, "sixtap_filters"))
bilinear6 = scalar_rows(c_array(rfc, "bilinear_filters"))
mode_contexts = scalar_rows(c_array(rfc, "vp8_mode_contexts"))
mv_update = scalar_rows(c_array(rfc, "vp8_mv_update_probs"))
default_mvc = scalar_rows(c_array(rfc, "default_mv_context"))

ymode_tree = tree_values(c_array(entropymode, "vp8_ymode_tree"), MB_PRED)
uv_mode_tree = tree_values(c_array(entropymode, "vp8_uv_mode_tree"), MB_PRED)
mbsplit_tree = tree_values(c_array(entropymode, "vp8_mbsplit_tree"), {})
mbsplit_probs = ints(c_array(entropymode, "vp8_mbsplit_probs"))
sub_mv_ref_tree = tree_values(c_array(entropymode, "vp8_sub_mv_ref_tree"), B_PRED_MODE)
small_mvtree = tree_values(c_array(entropymode, "vp8_small_mvtree"), {})
bmode_tree = tree_values(c_array(entropymode, "vp8_bmode_tree"), B_PRED_MODE)

sub_mv_ref_prob3 = scalar_rows(c_array(decodemv, "vp8_sub_mv_ref_prob3"))
fill_count = ints(c_array(decodemv, "mbsplit_fill_count"))
fill_offset = scalar_rows(c_array(decodemv, "mbsplit_fill_offset"))
mbsplit_offset = scalar_rows(c_array(findnearmv, "vp8_mbsplit_offset"))

# The defaults the inter frame header starts from.
YMODE_PROBS = [112, 86, 140, 37]
UV_MODE_PROBS = [162, 101, 204]
BMODE_PROBS = [120, 90, 79, 133, 87, 85, 80, 111, 151]


def emit_array(name, values, width=12):
    lines = [f"export const {name} = ["]
    for i in range(0, len(values), width):
        chunk = ", ".join(str(v) for v in values[i:i + width])
        lines.append(f"  {chunk},")
    lines.append("] as const")
    return "\n".join(lines)


def emit_matrix(name, matrix):
    inner = ",\n".join("  [" + ", ".join(str(v) for v in row) + "]" for row in matrix)
    return f"export const {name} = [\n{inner},\n] as const"


# The bilinear filter is the six-tap table's center pair (libvpx keeps
# only these two coefficients).
bilinear = [[row[2], row[3]] for row in bilinear6]

parts = [
    "/**",
    " * GENERATED by scripts/gen-vp8-inter-tables.py — do not edit.",
    " *",
    " * VP8 inter-frame tables from the RFC 6386 reference decoder",
    " * appendix and libvpx's source (the mode contexts, the MV",
    " * update/default probabilities, the MV trees, the split tables,",
    " * the sub-pixel filters). The tables are GENERATED, never",
    " * hand-transcribed (the BETA/TC0 lesson).",
    " */",
    "",
    "/** The six-tap luma interpolation filters (fractional position 0..7). */",
    emit_matrix("VP8_SUB_PEL_FILTERS", sixtap),
    "",
    "/** The bilinear (2-tap) luma interpolation filters. */",
    emit_matrix("VP8_BILINEAR_FILTERS", bilinear),
    "",
    "/** The inter-MB mode-context probabilities [count][decision]. */",
    emit_matrix("VP8_MODE_CONTEXTS", mode_contexts),
    "",
    "/** MV probability update gates [component][19]. */",
    emit_matrix("VP8_MV_UPDATE_PROBS", mv_update),
    "",
    "/** Default MV decoding probabilities [component][19]. */",
    emit_matrix("VP8_DEFAULT_MV_CONTEXT", default_mvc),
    "",
    "/** The inter y-mode tree (16×16): DC/V/H/TM/B_PRED leaves. */",
    emit_array("VP8_YMODE_TREE", ymode_tree),
    "",
    "/** The inter uv-mode tree. */",
    emit_array("VP8_UV_MODE_TREE", uv_mode_tree),
    "",
    "/** The 4×4 sub-block mode tree (shared by keyframe and inter). */",
    emit_array("VP8_BMODE_TREE", bmode_tree),
    "",
    "/** The split-MV tree (16×8/8×16/8×8/4×4). */",
    emit_array("VP8_MBSPLIT_TREE", mbsplit_tree),
    "",
    "/** The split tree's fixed probabilities. */",
    emit_array("VP8_MBSPLIT_PROBS", mbsplit_probs),
    "",
    "/** The sub-block MV reference tree. */",
    emit_array("VP8_SUB_MV_REF_TREE", sub_mv_ref_tree),
    "",
    "/** The sub-block MV reference probabilities [left/above relation][3]. */",
    emit_matrix("VP8_SUB_MV_REF_PROB3", sub_mv_ref_prob3),
    "",
    "/** The small-MV tree. */",
    emit_array("VP8_SMALL_MVTREE", small_mvtree),
    "",
    "/** Blocks per split subset (the fill walk). */",
    emit_array("VP8_MBSPLIT_FILL_COUNT", fill_count),
    "",
    "/** The block indices each split subset fills. */",
    emit_matrix("VP8_MBSPLIT_FILL_OFFSET", fill_offset),
    "",
    "/** The block index each split subset starts at. */",
    emit_matrix("VP8_MBSPLIT_OFFSET", mbsplit_offset),
    "",
    "/** Default inter y-mode probabilities (frame-header updates). */",
    emit_array("VP8_YMODE_PROBS", YMODE_PROBS),
    "",
    "/** Default inter uv-mode probabilities (frame-header updates). */",
    emit_array("VP8_UV_MODE_PROBS", UV_MODE_PROBS),
    "",
    "/** The inter 4×4 sub-block mode probabilities (a fixed table). */",
    emit_array("VP8_BMODE_PROBS", BMODE_PROBS),
    "",
]

out = "\n".join(parts)
with open("src/lib/webp/vp8/inter-tables.ts", "w", encoding="utf-8") as f:
    f.write(out)

print("generated src/lib/webp/vp8/inter-tables.ts")
print("  sixtap rows:", len(sixtap), [len(r) for r in sixtap])
print("  mode contexts:", len(mode_contexts))
print("  mv update:", [len(r) for r in mv_update], "default:", [len(r) for r in default_mvc])
print("  trees:", len(ymode_tree), len(uv_mode_tree), len(bmode_tree), len(small_mvtree))
print("  split:", len(fill_count), len(fill_offset), len(mbsplit_offset))
