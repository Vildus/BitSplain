#!/usr/bin/env python3
"""Generate src/lib/aac/tables.ts from FFmpeg's AAC table sources.

The AAC Huffman codebooks, scalefactor-band offsets and TNS band limits
are normative tables. They are transcribed by this script from the
reference source, never by hand (the AVC BETA-table lesson).

Usage: python3 scripts/gen-aac-tables.py [ffmpeg-aac-dir]

`ffmpeg-aac-dir` is a checkout/copy of FFmpeg's AAC table sources
(aactab.c and aacdec_tab.c); when omitted, `.corpus/ffmpeg-aac` under
the repository root is used. The generated TypeScript is committed;
the script only needs to run when the tables are regenerated.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

SRC = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / ".corpus" / "ffmpeg-aac"
AACTAB = SRC / "aactab.c"
DECTAB = SRC / "aacdec_tab.c"
AV_CHANNEL_HEADER = Path("/usr/include/libavutil/channel_layout.h")
OUT = Path(__file__).resolve().parent.parent / "src" / "lib" / "aac" / "tables.ts"


def body_of(text: str, name: str, kind: str = "uint") -> str:
    """The brace body of a C array declaration (first match)."""
    m = re.search(r"\b" + re.escape(name) + r"(?:\s*\[[^\]]*\])+\s*=\s*\{(.*?)\}\s*;", text, re.S)
    if not m:
        raise SystemExit(f"missing table {name}")
    return m.group(1)


def ints(body: str) -> list[int]:
    body = re.sub(r"/\*.*?\*/", "", body, flags=re.S)
    body = re.sub(r"//[^\n]*", "", body)
    vals = []
    for cell in body.split(","):
        cell = cell.strip()
        if not cell:
            continue
        if not re.fullmatch(r"[-+]?(?:0x[0-9a-fA-F]+|\d+)", cell):
            raise SystemExit(f"unexpected table cell: {cell!r}")
        vals.append(int(cell, 0))
    return vals


def floats(body: str) -> list[float]:
    body = re.sub(r"/\*.*?\*/", "", body, flags=re.S)
    body = re.sub(r"//[^\n]*", "", body)
    vals = []
    for cell in body.split(","):
        cell = cell.strip().rstrip("f")
        if not cell:
            continue
        if not re.fullmatch(r"[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?", cell):
            raise SystemExit(f"unexpected float cell: {cell!r}")
        vals.append(float(cell))
    return vals


def table(text: str, name: str) -> list[int]:
    return ints(body_of(text, name))


def ptr_table(text: str, name: str) -> list[str]:
    body = re.sub(r"/\*.*?\*/", "", body_of(text, name), flags=re.S)
    out = []
    for cell in body.split(","):
        cell = cell.strip()
        if not cell:
            continue
        m = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)", cell)
        if not m:
            raise SystemExit(f"unexpected pointer cell in {name}: {cell!r}")
        out.append(m.group(1))
    return out


def macro_alias(text: str, name: str) -> str | None:
    m = re.search(rf"^#define\s+{re.escape(name)}\s+([A-Za-z_][A-Za-z0-9_]*)", text, re.M)
    return m.group(1) if m else None


def resolve_arrays(text: str, names: list[str], count: int | None = None) -> list[list[int]]:
    arrays: dict[str, list[int]] = {}

    def get(name: str) -> list[int]:
        if name in arrays:
            return arrays[name]
        alias = macro_alias(text, name)
        if alias:
            arrays[name] = get(alias)
            return arrays[name]
        values = table(text, name)
        arrays[name] = values
        return values

    rows = [get(n) for n in names]
    if count is not None:
        assert len(rows) == count, (len(rows), count)
    return rows


def parse_av_channels() -> dict[str, int]:
    """AVChannel enum values from the installed libavutil header. The
    enum order is the native channel order; explicit values are honored."""
    text = AV_CHANNEL_HEADER.read_text()
    body = re.search(r"enum AVChannel\s*\{(.*?)\n\};", text, re.S)
    if not body:
        raise SystemExit("AVChannel enum not found")
    values: dict[str, int] = {}
    next_value = 0
    for raw in body.group(1).splitlines():
        line = raw.split("//")[0].split("/*")[0].strip().rstrip(",")
        if not line.startswith("AV_CHAN_"):
            continue
        m = re.match(r"(AV_CHAN_[A-Z0-9_]+)(?:\s*=\s*(0x[0-9a-fA-F]+|\d+))?", line)
        if not m:
            continue
        name, explicit = m.group(1), m.group(2)
        if explicit is not None:
            next_value = int(explicit, 0)
        values[name] = next_value
        next_value += 1
    return values


def brace_groups(text: str) -> list[str]:
    """Contents of the top-level { ... } groups, preserving nesting."""
    out: list[str] = []
    depth = 0
    start = -1
    for i, ch in enumerate(text):
        if ch == "{":
            depth += 1
            if depth == 1:
                start = i + 1
        elif ch == "}":
            depth -= 1
            if depth == 0 and start >= 0:
                out.append(text[start:i])
                start = -1
    return out


def parse_layout_map(text: str) -> list[list[tuple[int, int, int]]]:
    """ff_aac_channel_layout_map[16][16][3] as symbolic constants. Only
    the first ff_tags_per_config entries of each row are meaningful. """
    type_val = {"TYPE_SCE": 0, "TYPE_CPE": 1, "TYPE_CCE": 2, "TYPE_LFE": 3}
    pos_val = {
        "AAC_CHANNEL_FRONT": 1,
        "AAC_CHANNEL_SIDE": 2,
        "AAC_CHANNEL_BACK": 3,
        "AAC_CHANNEL_LFE": 4,
    }
    body = body_of(text, "ff_aac_channel_layout_map")
    rows: list[list[tuple[int, int, int]]] = []
    for row_text in brace_groups(body):
        entries = []
        for cell in brace_groups(row_text):
            parts = [p.strip() for p in cell.split(",")]
            if len(parts) != 3:
                continue
            entries.append((type_val[parts[0]], int(parts[1]), pos_val[parts[2]]))
        rows.append(entries)
    if len(rows) == 15:
        rows.append([])  # the trailing zero-initialized row
    if len(rows) != 16:
        raise SystemExit(f"channel layout rows: {len(rows)}")
    return rows


def parse_channel_map(text: str, av: dict[str, int]) -> list[list[list[int]]]:
    body = body_of(text, "ff_aac_channel_map")
    layers = []
    for layer_text in brace_groups(body):
        rows = []
        for row_text in brace_groups(layer_text):
            vals = []
            for cell in row_text.split(","):
                cell = cell.strip()
                if not cell:
                    continue
                vals.append(av[cell])
            rows.append(vals)
        if rows:
            layers.append(rows)
    if len(layers) != 3 or any(len(r) != 4 for r in layers) or any(len(c) != 6 for r in layers for c in r):
        raise SystemExit(f"channel map shape: {[len(r) for r in layers]}")
    return layers


def coded_channel_layout(rows: list[list[tuple[int, int, int]]], tags: int, config: int) -> list[dict]:
    """Expand a config's layout map into coded channel order. A CPE is
    one element carrying two channels (left then right)."""
    out: list[dict] = []
    for typ, elem_id, pos in rows[config - 1][:tags]:
        if typ == 1:  # CPE
            out.append({"type": typ, "id": elem_id, "position": pos, "channel": 0})
            out.append({"type": typ, "id": elem_id, "position": pos, "channel": 1})
        elif typ == 3:  # LFE
            out.append({"type": typ, "id": elem_id, "position": pos, "channel": 0})
        else:
            out.append({"type": typ, "id": elem_id, "position": pos, "channel": 0})
    return out


def ffmpeg_output_order(rows: list[list[tuple[int, int, int]]], tags: int, config: int,
                        av: dict[str, int], cmap: list[list[list[int]]]) -> list[int]:
    """Port of ffmpeg's sniff_channel_order/assign_channels for the
    default channel configurations, returning an index per output
    channel into the coded-channel list. The default-config 7 quirk
    (7.1 instead of 7.1-wide) is included, matching normal ffmpeg."""
    layout = [list(e) for e in rows[config - 1][:tags]]
    if config == 7:
        layout[2][2] = 3  # AAC_CHANNEL_BACK (Nero 7.1 compatibility)
    # e2c entries: [av_mask, type, id] per ELEMENT (CPE is one entry).
    e2c: list[list[int]] = []
    i = 0
    layer = 0
    while layer < 3:
        for pos in (1, 2, 3, 4):
            # count_paired_channels
            nb = 0
            first_cpe = 0
            sce_parity = 0
            j = i
            while j < tags and layout[j][2] == pos:
                if layout[j][0] == 1:
                    if sce_parity:
                        if pos == 1 and not first_cpe:
                            sce_parity = 0
                        else:
                            return list(range(len(coded_channel_layout(rows, tags, config))))
                    nb += 2
                    first_cpe = 1
                else:
                    nb += 1
                    if pos != 4:
                        sce_parity ^= 1
                j += 1
            if sce_parity and pos == 1 and first_cpe:
                return list(range(len(coded_channel_layout(rows, tags, config))))
            if nb < 0 or nb > 5:
                continue
            if pos == 4:  # LFE
                jj = 0
                while nb:
                    ch = cmap[layer][pos - 1][jj]
                    if ch == av["AV_CHAN_NONE"]:
                        return list(range(len(coded_channel_layout(rows, tags, config))))
                    e2c.append([1 << ch, layout[i][0], layout[i][1]])
                    i += 1
                    jj += 1
                    nb -= 1
                continue
            # First odd SCE (front center / back center).
            while nb & 1:
                ch = cmap[layer][pos - 1][0]
                if ch == av["AV_CHAN_NONE"]:
                    break
                if ch == av["AV_CHAN_UNUSED"]:
                    break
                e2c.append([1 << ch, layout[i][0], layout[i][1]])
                i += 1
                nb -= 1
            jj = 3 if (pos != 2 and nb <= 3) else 1
            while nb >= 2:
                left = cmap[layer][pos - 1][jj]
                right = cmap[layer][pos - 1][jj + 1]
                if left == av["AV_CHAN_NONE"] or right == av["AV_CHAN_NONE"]:
                    return list(range(len(coded_channel_layout(rows, tags, config))))
                if layout[i][0] == 1:
                    e2c.append([(1 << left) | (1 << right), 1, layout[i][1]])
                    i += 1
                else:
                    e2c.append([1 << left, 0, layout[i][1]])
                    e2c.append([1 << right, 0, layout[i + 1][1]])
                    i += 2
                jj += 2
                nb -= 2
            while nb & 1:
                ch = cmap[layer][pos - 1][5]
                if ch == av["AV_CHAN_NONE"]:
                    return list(range(len(coded_channel_layout(rows, tags, config))))
                e2c.append([1 << ch, layout[i][0], layout[i][1]])
                i += 1
                nb -= 1
        layer += 1
    # Stable sort by AV mask (FFmpeg's bubble sort only swaps on >).
    order = list(range(len(e2c)))
    changed = True
    while changed:
        changed = False
        for k in range(1, len(order)):
            a, b = order[k - 1], order[k]
            if e2c[a][0] > e2c[b][0]:
                order[k - 1], order[k] = b, a
                changed = True
    coded = coded_channel_layout(rows, tags, config)
    # Expand each sorted element into its channels, then map back to the
    # coded-channel index (the element's first occurrence).
    starts: dict[tuple[int, int], int] = {}
    for idx, ch in enumerate(coded):
        starts.setdefault((ch["type"], ch["id"]), idx)
    out: list[int] = []
    for idx in order:
        mask, typ, elem_id = e2c[idx]
        at = starts[(typ, elem_id)]
        out.append(at)
        if typ == 1:
            out.append(at + 1)
    return out


def fmt_num_list(values: list[int]) -> str:
    return "[" + ", ".join(str(v) for v in values) + "]"


def main() -> None:
    if not AACTAB.exists():
        raise SystemExit(f"FFmpeg AAC sources not found at {SRC}")
    aactab = AACTAB.read_text()
    dectab = DECTAB.read_text()

    # ---- scalefactor-band geometry (all standard sampling indices) ----
    names_1024 = [
        "swb_offset_1024_96", "swb_offset_1024_96", "swb_offset_1024_64",
        "swb_offset_1024_48", "swb_offset_1024_48", "swb_offset_1024_32",
        "swb_offset_1024_24", "swb_offset_1024_24", "swb_offset_1024_16",
        "swb_offset_1024_16", "swb_offset_1024_16", "swb_offset_1024_8",
        "swb_offset_1024_8",
    ]
    names_960 = [
        "swb_offset_960_96", "swb_offset_960_96", "swb_offset_960_64",
        "swb_offset_960_48", "swb_offset_960_48", "swb_offset_960_32",
        "swb_offset_960_24", "swb_offset_960_24", "swb_offset_960_16",
        "swb_offset_960_16", "swb_offset_960_16", "swb_offset_960_8",
        "swb_offset_960_8",
    ]
    names_128 = [
        "swb_offset_128_96", "swb_offset_128_96", "swb_offset_128_96",
        "swb_offset_128_48", "swb_offset_128_48", "swb_offset_128_48",
        "swb_offset_128_24", "swb_offset_128_24", "swb_offset_128_16",
        "swb_offset_128_16", "swb_offset_128_16", "swb_offset_128_8",
        "swb_offset_128_8",
    ]
    names_120 = [
        "swb_offset_120_96", "swb_offset_120_96", "swb_offset_120_96",
        "swb_offset_120_48", "swb_offset_120_48", "swb_offset_120_48",
        "swb_offset_120_24", "swb_offset_120_24", "swb_offset_120_16",
        "swb_offset_120_16", "swb_offset_120_16", "swb_offset_120_8",
        "swb_offset_120_8",
    ]
    swb_1024 = resolve_arrays(aactab, names_1024, 13)
    swb_960 = resolve_arrays(aactab, names_960, 13)
    swb_128 = resolve_arrays(aactab, names_128, 13)
    swb_120 = resolve_arrays(aactab, names_120, 13)
    num_1024 = table(aactab, "ff_aac_num_swb_1024")
    num_960 = table(aactab, "ff_aac_num_swb_960")
    num_128 = table(aactab, "ff_aac_num_swb_128")
    # aactab.h: ff_aac_num_swb_120 is an alias of ff_aac_num_swb_128.
    num_120 = num_128
    tns_1024 = table(aactab, "ff_tns_max_bands_1024")
    tns_128 = table(aactab, "ff_tns_max_bands_128")
    tags_per_config = table(dectab, "ff_tags_per_config")
    layout_rows = parse_layout_map(dectab)
    av_channels = parse_av_channels()
    channel_map = parse_channel_map(dectab, av_channels)
    channel_orders: dict[int, list[int]] = {}
    coded_layouts: dict[int, list[dict]] = {}
    for cfg in range(1, 15):
        if cfg in (8, 9, 10, 13):
            continue
        tags = tags_per_config[cfg]
        coded_layouts[cfg] = coded_channel_layout(layout_rows, tags, cfg)
        channel_orders[cfg] = ffmpeg_output_order(layout_rows, tags, cfg, av_channels, channel_map)
        assert len(channel_orders[cfg]) == len(coded_layouts[cfg]), (cfg, channel_orders[cfg], coded_layouts[cfg])
    for name, rows, nums in (
        ("1024", swb_1024, num_1024),
        ("960", swb_960, num_960),
        ("128", swb_128, num_128),
        ("120", swb_120, num_120),
    ):
        assert len(rows) == len(nums) == 13
        for i, (row, n) in enumerate(zip(rows, nums)):
            assert len(row) == n + 1, (name, i, len(row), n)
            assert row[0] == 0 and row[-1] == int(name), (name, i, row[-1])
            assert all(a < b for a, b in zip(row, row[1:])), (name, i)
    assert len(tns_1024) == len(tns_128) == 13

    # ---- scalefactor Huffman (121 symbols) ----
    sf_codes = table(aactab, "ff_aac_scalefactor_code")
    sf_bits = table(aactab, "ff_aac_scalefactor_bits")
    assert len(sf_codes) == len(sf_bits) == 121
    assert sf_bits[60] == 1  # delta 0 is the one-bit code

    # ---- spectral Huffman code arrays and their vector-code maps ----
    sizes = table(aactab, "ff_aac_spectral_sizes")
    assert sizes == [81, 81, 81, 81, 81, 81, 64, 64, 169, 169, 289]
    vector_idx_names = [
        "codebook_vector02_idx", "codebook_vector02_idx",
        "codebook_vector02_idx", "codebook_vector02_idx",
        "codebook_vector4_idx", "codebook_vector4_idx",
        "codebook_vector6_idx", "codebook_vector6_idx",
        "codebook_vector8_idx", "codebook_vector8_idx",
        "codebook_vector10_idx",
    ]
    code_names = [f"codes{i}" for i in range(1, 12)]
    bit_names = [f"bits{i}" for i in range(1, 12)]
    spectral_codes: list[list[int]] = []
    spectral_bits: list[list[int]] = []
    vector_codes: list[list[int]] = []
    for cb, (cn, bn, vn, size) in enumerate(
        zip(code_names, bit_names, vector_idx_names, sizes), start=1
    ):
        codes = table(aactab, cn)
        bits = table(aactab, bn)
        vec = table(aactab, vn)
        assert len(codes) == len(bits) == size, (cb, len(codes), len(bits), size)
        assert len(vec) == size, (cb, len(vec), size)
        # Every code must be unique and fit its declared length.
        seen = set()
        for code, width in zip(codes, bits):
            assert 0 <= width <= 19, (cb, width)
            assert 0 <= code < (1 << width), (cb, code, width)
            key = (width << 20) | code
            assert key not in seen, (cb, code, width)
            seen.add(key)
        spectral_codes.append(codes)
        spectral_bits.append(bits)
        vector_codes.append(vec)
    # Spot anchors from the reference tables (the tests pin more).
    assert spectral_codes[0][40] == 0 and spectral_bits[0][40] == 1  # cb1 zero quad
    assert spectral_codes[6][0] == 0 and spectral_bits[6][0] == 1    # cb7 first pair
    assert len(vector_codes[10]) == 289

    # TNS coefficient maps: [coef_compress][coef_res] → the tmp2 table.
    tns_map = [
        floats(body_of(aactab, "tns_tmp2_map_0_3")),
        floats(body_of(aactab, "tns_tmp2_map_0_4")),
        floats(body_of(aactab, "tns_tmp2_map_1_3")),
        floats(body_of(aactab, "tns_tmp2_map_1_4")),
    ]
    assert [len(v) for v in tns_map] == [8, 16, 4, 8]
    pow43_values = floats(body_of(aactab, "codebook_vector10_vals"))
    assert len(pow43_values) == 16

    out: list[str] = []
    out.append("/**")
    out.append(" * AAC-LC normative tables — GENERATED from FFmpeg's libavcodec/")
    out.append(" * aactab.c and aacdec_tab.c by scripts/gen-aac-tables.py (do not edit")
    out.append(" * by hand). The tables are the ISO/IEC 14496-3 scalefactor-band and")
    out.append(" * Huffman tables as carried by the reference decoder.")
    out.append(" */")
    out.append("")
    out.append("/** Sampling-frequency-index → Hz (index 15 is the explicit-rate escape). */")
    out.append("export const AAC_SAMPLE_RATES: readonly number[] = [")
    out.append("  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,")
    out.append("]")
    out.append("")
    out.append("/** Channel-configuration → output channel count (0 = PCE-defined). */")
    out.append("export const AAC_CHANNEL_COUNTS: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 8, 0, 0, 0, 7, 8, 24, 8, 0]")
    out.append("")
    out.append("/** One coded channel slot (a CPE has two: channel 0 = left, 1 = right). */")
    out.append("export interface AacCodedChannel { type: number; id: number; position: number; channel: number }")
    out.append("/**")
    out.append(" * Coded channel order for each default channel configuration — the")
    out.append(" * order the syntactic elements deliver channels in the bitstream.")
    out.append(" * GENERATED from ff_aac_channel_layout_map.")
    out.append(" */")
    out.append("export const AAC_CODED_LAYOUTS: Readonly<Record<number, readonly AacCodedChannel[]>> = {")
    for cfg in sorted(coded_layouts):
        entries = ", ".join(
            f"{{ type: {c['type']}, id: {c['id']}, position: {c['position']}, channel: {c['channel']} }}"
            for c in coded_layouts[cfg]
        )
        out.append(f"  {cfg}: [{entries}],")
    out.append("}")
    out.append("")
    out.append("/**")
    out.append(" * Output channel order for each default configuration: indices into")
    out.append(" * AAC_CODED_LAYOUTS in the order FFmpeg's default native layout emits")
    out.append(" * them (FL, FR, FC, LFE, BL, BR, …). GENERATED by replaying the")
    out.append(" * reference's channel-order assignment.")
    out.append(" */")
    out.append("export const AAC_OUTPUT_ORDERS: Readonly<Record<number, readonly number[]>> = {")
    for cfg in sorted(channel_orders):
        out.append(f"  {cfg}: {fmt_num_list(channel_orders[cfg])},")
    out.append("}")
    out.append("")
    for label, rows in (("1024", swb_1024), ("960", swb_960), ("128", swb_128), ("120", swb_120)):
        out.append(f"/** Scalefactor-band offsets for {label}-sample windows, by sampling index. */")
        out.append(f"export const AAC_SWB_OFFSET_{label}: readonly (readonly number[])[] = [")
        for i, row in enumerate(rows):
            out.append(f"  {fmt_num_list(row)}, // sampling index {i}")
        out.append("]")
        out.append("")
    out.append("/** Number of scalefactor bands per sampling index (long/short). */")
    out.append(f"export const AAC_NUM_SWB_1024: readonly number[] = {fmt_num_list(num_1024)}")
    out.append(f"export const AAC_NUM_SWB_960: readonly number[] = {fmt_num_list(num_960)}")
    out.append(f"export const AAC_NUM_SWB_128: readonly number[] = {fmt_num_list(num_128)}")
    out.append(f"export const AAC_NUM_SWB_120: readonly number[] = {fmt_num_list(num_120)}")
    out.append("")
    out.append("/** TNS band limits by sampling index (long/short). */")
    out.append(f"export const AAC_TNS_MAX_BANDS_1024: readonly number[] = {fmt_num_list(tns_1024)}")
    out.append(f"export const AAC_TNS_MAX_BANDS_128: readonly number[] = {fmt_num_list(tns_128)}")
    out.append("")
    out.append("/** Scalefactor Huffman codes: index = symbol, value = code. */")
    out.append("export const AAC_SCALEFACTOR_CODES: readonly number[] = [")
    for i in range(0, 121, 12):
        out.append("  " + ", ".join(str(v) for v in sf_codes[i:i + 12]) + ",")
    out.append("]")
    out.append("/** Scalefactor Huffman code lengths. */")
    out.append("export const AAC_SCALEFACTOR_BITS: readonly number[] = [")
    for i in range(0, 121, 20):
        out.append("  " + ", ".join(str(v) for v in sf_bits[i:i + 20]) + ",")
    out.append("]")
    out.append("")
    out.append("/**")
    out.append(" * Spectral codebook VLCs. Entry `s` of codebook `cb` (0-based) is the")
    out.append(" * bit code; its index into the vector map is the same `s`. Codebook")
    out.append(" * numbers in the bitstream are 1-based, so tables[0] is codebook 1.")
    out.append(" */")
    out.append("export const AAC_SPECTRAL_CODES: readonly (readonly number[])[] = [")
    for cb, codes in enumerate(spectral_codes, start=1):
        out.append(f"  [ // codebook {cb}")
        for i in range(0, len(codes), 12):
            out.append("    " + ", ".join(str(v) for v in codes[i:i + 12]) + ",")
        out.append("  ],")
    out.append("]")
    out.append("")
    out.append("/** Spectral codebook code lengths (parallel to AAC_SPECTRAL_CODES). */")
    out.append("export const AAC_SPECTRAL_BITS: readonly (readonly number[])[] = [")
    for cb, bits in enumerate(spectral_bits, start=1):
        out.append(f"  [ // codebook {cb}")
        for i in range(0, len(bits), 20):
            out.append("    " + ", ".join(str(v) for v in bits[i:i + 20]) + ",")
        out.append("  ],")
    out.append("]")
    out.append("")
    out.append("/** |q|^(4/3) for q = 0..15 — the float reference's exact table. */")
    out.append("export const AAC_POW43_VALUES: readonly number[] = [")
    out.append("  " + ", ".join(str(v) for v in pow43_values) + ",")
    out.append("]")
    out.append("")
    out.append("/** TNS tmp2 coefficient maps, indexed [coef_compress][coef_res]. */")
    out.append("export const AAC_TNS_TMP2_MAP: readonly (readonly number[])[] = [")
    for row in tns_map:
        out.append(f"  [{', '.join(str(v) for v in row)}],")
    out.append("]")
    out.append("")
    out.append("/**")
    out.append(" * Sparse-VLC symbol → packed vector code, exactly FFmpeg's")
    out.append(" * ff_aac_codebook_vector_idx tables. The decode logic interprets")
    out.append(" * the packed fields (component indices, sign count, escape mask).")
    out.append(" */")
    out.append("export const AAC_SPECTRAL_VECTOR_CODES: readonly (readonly number[])[] = [")
    for cb, vec in enumerate(vector_codes, start=1):
        out.append(f"  [ // codebook {cb}")
        for i in range(0, len(vec), 12):
            out.append("    " + ", ".join(str(v) for v in vec[i:i + 12]) + ",")
        out.append("  ],")
    out.append("]")
    out.append("")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text("\n".join(out))
    print(
        f"wrote {OUT}: swb 1024/960/128/120 × 13, scalefactor 121, "
        f"spectral codebooks {[len(c) for c in spectral_codes]}"
    )


if __name__ == "__main__":
    main()