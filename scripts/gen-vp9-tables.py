#!/usr/bin/env python3
"""Generate src/lib/vp9/tables.ts from the pinned libvpx source.

The VP9 probability/tree/scan/quant/filter tables are large and
interdependent; they are extracted from libvpx's own C initializers
(never hand-transcribed — the BETA/TC0 lesson). The generated file is
committed, so normal builds and tests do not need the source tree.

Usage: python3 scripts/gen-vp9-tables.py [libvpx-source-dir]
Default source dir: .corpus/vp9-src (a pinned libvpx checkout).
"""
import re
import sys
from pathlib import Path

SRC = Path(sys.argv[1] if len(sys.argv) > 1 else
           Path(__file__).resolve().parent.parent / '.corpus' / 'vp9-src')
OUT = Path(__file__).resolve().parent.parent / 'src' / 'lib' / 'vp9' / 'tables.ts'

if not (SRC / 'vp9' / 'common' / 'vp9_entropy.c').exists():
    raise SystemExit(f'libvpx source not found at {SRC} (clone the pinned v1.17.0 tag)')

ENUMS = {
    'PARTITION_NONE': 0, 'PARTITION_HORZ': 1, 'PARTITION_VERT': 2,
    'PARTITION_SPLIT': 3, 'PARTITION_INVALID': 4, 'PARTITION_TYPES': 4,
    'TX_4X4': 0, 'TX_8X8': 1, 'TX_16X16': 2, 'TX_32X32': 3, 'TX_SIZES': 4,
    'DCT_DCT': 0, 'ADST_DCT': 1, 'DCT_ADST': 2, 'ADST_ADST': 3, 'TX_TYPES': 4,
    'DC_PRED': 0, 'V_PRED': 1, 'H_PRED': 2, 'D45_PRED': 3, 'D135_PRED': 4,
    'D117_PRED': 5, 'D153_PRED': 6, 'D207_PRED': 7, 'D63_PRED': 8,
    'TM_PRED': 9, 'NEARESTMV': 10, 'NEARMV': 11, 'ZEROMV': 12, 'NEWMV': 13,
    'MB_MODE_COUNT': 14, 'INTRA_MODES': 10,
    'BLOCK_4X4': 0, 'BLOCK_4X8': 1, 'BLOCK_8X4': 2, 'BLOCK_8X8': 3,
    'BLOCK_8X16': 4, 'BLOCK_16X8': 5, 'BLOCK_16X16': 6, 'BLOCK_16X32': 7,
    'BLOCK_32X16': 8, 'BLOCK_32X32': 9, 'BLOCK_32X64': 10,
    'BLOCK_64X32': 11, 'BLOCK_64X64': 12, 'BLOCK_INVALID': 13,
    'BLOCK_SIZES': 13,
    'MV_JOINT_ZERO': 0, 'MV_JOINT_HNZVZ': 1, 'MV_JOINT_HZVNZ': 2,
    'MV_JOINT_HNZVNZ': 3,
    'MV_CLASS_0': 0, 'MV_CLASS_1': 1, 'MV_CLASS_2': 2, 'MV_CLASS_3': 3,
    'MV_CLASS_4': 4, 'MV_CLASS_5': 5, 'MV_CLASS_6': 6, 'MV_CLASS_7': 7,
    'MV_CLASS_8': 8, 'MV_CLASS_9': 9, 'MV_CLASS_10': 10,
    'ZERO_TOKEN': 0, 'ONE_TOKEN': 1, 'TWO_TOKEN': 2, 'THREE_TOKEN': 3,
    'FOUR_TOKEN': 4, 'CATEGORY1_TOKEN': 5, 'CATEGORY2_TOKEN': 6,
    'CATEGORY3_TOKEN': 7, 'CATEGORY4_TOKEN': 8, 'CATEGORY5_TOKEN': 9,
    'CATEGORY6_TOKEN': 10, 'ENTROPY_TOKENS': 11, 'EOB_MODEL_TOKEN': 11,
    'EIGHTTAP': 0, 'EIGHTTAP_SMOOTH': 1, 'EIGHTTAP_SHARP': 2,
    'BILINEAR': 3, 'SWITCHABLE': 4, 'SWITCHABLE_FILTERS': 3,
    'PLANE_TYPE_Y': 0, 'PLANE_TYPE_UV': 1,
    'INTRA_FRAME': 0, 'LAST_FRAME': 1, 'GOLDEN_FRAME': 2, 'ALTREF_FRAME': 3,
    'MAXQ': 255, 'MAX_LOOP_FILTER': 63,
    'SEG_LVL_ALT_Q': 0, 'SEG_LVL_ALT_LF': 1, 'SEG_LVL_REF_FRAME': 2,
    'SEG_LVL_SKIP': 3, 'SEG_LVL_MAX': 4,
    'BOTH_ZERO': 0, 'ZERO_PLUS_PREDICTED': 1, 'BOTH_PREDICTED': 2,
    'NEW_PLUS_NON_INTRA': 3, 'BOTH_NEW': 4, 'INTRA_PLUS_NON_INTRA': 5,
    'BOTH_INTRA': 6, 'INVALID_CASE': 9,
}


def strip_comments(text: str) -> str:
    text = re.sub(r'/\*.*?\*/', '', text, flags=re.S)
    return re.sub(r'//[^\n]*', '', text)


def find_initializer(text: str, name: str) -> str:
    m = re.search(r'\b' + re.escape(name) + r'\b[^=;]*=\s*', text)
    if not m:
        raise SystemExit(f'array {name} not found')
    i = text.find('{', m.end())
    if i < 0:
        raise SystemExit(f'initializer for {name} not found')
    depth = 0
    j = i
    while j < len(text):
        if text[j] == '{':
            depth += 1
        elif text[j] == '}':
            depth -= 1
            if depth == 0:
                return text[i:j + 1]
        j += 1
    raise SystemExit(f'unbalanced initializer for {name}')


def parse_value(text: str, i: int = 0):
    while i < len(text) and text[i].isspace():
        i += 1
    if text[i] == '{':
        out = []
        i += 1
        while True:
            while i < len(text) and (text[i].isspace() or text[i] == ','):
                i += 1
            if text[i] == '}':
                return out, i + 1
            value, i = parse_value(text, i)
            out.append(value)
    else:
        m = re.match(r'[^,{}]+', text[i:])
        if not m:
            raise SystemExit(f'cannot parse at {text[i:i+40]!r}')
        token = m.group(0).strip()
        i += m.end()
        token = token.replace('ULL', '').strip()
        negative = token.startswith('-')
        if negative:
            token = token[1:].strip()
        macro = re.fullmatch(r'INTER_OFFSET\(([A-Z0-9_]+)\)', token)
        if macro:
            value = ENUMS[macro.group(1)] - ENUMS['NEARESTMV']
            return (-value if negative else value), i
        if token in ENUMS:
            value = ENUMS[token]
            return (-value if negative else value), i
        if re.fullmatch(r'\d+', token):
            value = int(token)
            return (-value if negative else value), i
        if re.fullmatch(r'0x[0-9a-fA-F]+', token):
            value = int(token, 16)
            return (-value if negative else value), i
        raise SystemExit(f'unknown token {token!r}')


def scalar(text: str, name: str):
    m = re.search(r'\b' + re.escape(name) + r'\s*=\s*([^;]+);', strip_comments(text))
    if not m:
        raise SystemExit(f'scalar {name} not found')
    token = m.group(1).strip().replace('ULL', '').strip()
    return int(token, 16) if token.lower().startswith('0x') else int(token)


def emit_big(name: str, value, doc: str = '') -> list[str]:
    """Emit integer arrays as BigInt literals (64-bit masks exceed
    JavaScript's exact integer range)."""
    def render(v):
        if isinstance(v, list):
            return '[' + ', '.join(render(x) for x in v) + ']'
        return f'{v}n'
    lines = []
    if doc:
        lines.append(f'/** {doc} */')
    lines.append(f'export const {name} = {render(value)} as const')
    return lines


def array(text: str, name: str):
    body = find_initializer(strip_comments(text), name)
    value, _ = parse_value(body)
    return value


def emit(name: str, value, doc: str = '') -> list[str]:
    def render(v):
        if isinstance(v, list):
            return '[' + ', '.join(render(x) for x in v) + ']'
        return str(v)
    lines = []
    if doc:
        lines.append(f'/** {doc} */')
    lines.append(f'export const {name} = {render(value)} as const')
    return lines


entropy = (SRC / 'vp9/common/vp9_entropy.c').read_text()
entropymode = (SRC / 'vp9/common/vp9_entropymode.c').read_text()
entropymv = (SRC / 'vp9/common/vp9_entropymv.c').read_text()
scan = (SRC / 'vp9/common/vp9_scan.c').read_text()
quant = (SRC / 'vp9/common/vp9_quant_common.c').read_text()
filter_c = (SRC / 'vp9/common/vp9_filter.c').read_text()
common = (SRC / 'vp9/common/vp9_common_data.c').read_text()
mvref_h = (SRC / 'vp9/common/vp9_mvref_common.h').read_text()
reconintra = (SRC / 'vp9/common/vp9_reconintra.c').read_text()
seg = (SRC / 'vp9/common/vp9_seg_common.c').read_text()
loopfilter = (SRC / 'vp9/common/vp9_loopfilter.c').read_text()
dsubexp = (SRC / 'vp9/decoder/vp9_dsubexp.c').read_text()

out = [
    '/**',
    ' * GENERATED by scripts/gen-vp9-tables.py from the pinned libvpx',
    ' * source — do not edit by hand.',
    ' *',
    ' * VP9 probability trees, default models, scan orders, quantizer',
    ' * tables and interpolation filters. The source is libvpx v1.17.0',
    ' * (the same version as the oracle tools).',
    ' */',
    '',
]

# Trees (numeric leaf values).
for name in [
    'vp9_coef_con_tree', 'vp9_intra_mode_tree', 'vp9_inter_mode_tree',
    'vp9_partition_tree', 'vp9_segment_tree', 'vp9_switchable_interp_tree',
    'vp9_mv_joint_tree', 'vp9_mv_class_tree', 'vp9_mv_class0_tree',
    'vp9_mv_fp_tree',
]:
    src = entropy if 'coef_con' in name else seg if 'segment' in name else entropymv if '_mv_' in name else entropymode
    out += emit(name.upper(), array(src, name), name)
    out.append('')

# Default mode/probability models.
for name in [
    'vp9_kf_y_mode_prob', 'vp9_kf_uv_mode_prob', 'vp9_kf_partition_probs',
    'default_if_y_probs', 'default_if_uv_probs', 'default_partition_probs',
    'default_inter_mode_probs', 'default_skip_probs',
    'default_switchable_interp_prob', 'default_intra_inter_p',
    'default_comp_inter_p', 'default_comp_ref_p', 'default_single_ref_p',
    'default_tx_probs',
]:
    out += emit(name.upper(), array(entropymode, name), name)
    out.append('')

# MV defaults: emit the struct as a nested array. The two components
# follow the joints; the TS side names the fields.
out += emit('VP9_DEFAULT_NMV_CONTEXT', array(entropymv, 'default_nmv_context'),
            'joints[3], then per component: sign, classes[10], class0[1], bits[10], class0_fp[2][3], fp[3], class0_hp, hp')
out.append('')

# Coefficient models (flattened: plane, ref, band, context, node).
for tx in ['4x4', '8x8', '16x16', '32x32']:
    out += emit(f'VP9_DEFAULT_COEF_PROBS_{tx.upper()}',
                array(entropy, f'default_coef_probs_{tx}'),
                f'default_coef_probs_{tx}, flattened [plane][ref][band][context][node]')
    out.append('')

out += emit('VP9_PARETO8_FULL', array(entropy, 'vp9_pareto8_full'),
            'Pareto model probabilities [64][8]; index 0 is unused')
out.append('')
for n in range(1, 7):
    out += emit(f'VP9_CAT{n}_PROB', array(entropy, f'vp9_cat{n}_prob'), f'category {n} extra-bit probabilities')
    out.append('')
out += emit('VP9_COEFBAND_TRANS_4X4', array(entropy, 'vp9_coefband_trans_4x4'))
out.append('')

out += emit('VP9_INV_MAP_TABLE', array(dsubexp, 'inv_map_table'),
            'the diff-update probability remap (vp9_dsubexp.c)')
out.append('')
out += emit('VP9_COEFBAND_TRANS_8X8PLUS', array(entropy, 'vp9_coefband_trans_8x8plus'))
out.append('')

# Scan orders: emit every scan/neighbor array, then the tx/type mapping.
scan_names = re.findall(r'DECLARE_ALIGNED\(\s*16,\s*static const int16_t,\s*(\w+)\[', scan)
for name in dict.fromkeys(scan_names):
    out += emit(name.upper(), array(scan, name), name)
    out.append('')
out.append('/** [txSize][txType] scan + neighbor tables. */')
out.append('export const VP9_SCAN_ORDERS = [')
for tx in ['4x4', '8x8', '16x16', '32x32']:
    default = f'DEFAULT_SCAN_{tx.upper()}'
    if tx == '32x32':
        entries = [default] * 4
    else:
        entries = [default, f'ROW_SCAN_{tx.upper()}', f'COL_SCAN_{tx.upper()}', default]
    rendered = ', '.join(
        f'{{ scan: {e}, neighbors: {e}_NEIGHBORS }}' for e in entries
    )
    out.append(f'  [{rendered}],')
out.append('] as const')
out.append('')
out += emit('VP9_DEFAULT_SCAN_ORDERS', [
    f'{{ scan: DEFAULT_SCAN_{tx.upper()}, neighbors: DEFAULT_SCAN_{tx.upper()}_NEIGHBORS }}'
    for tx in ['4x4', '8x8', '16x16', '32x32']
], 'default scan per tx size')
out.append('')

# Quantizer tables.
for name in ['dc_qlookup', 'ac_qlookup']:
    out += emit('VP9_' + name.upper(), array(quant, name), name)
    out.append('')

# Interpolation filters. The kernel pointer array is name-based.
for name in ['bilinear_filters', 'sub_pel_filters_8', 'sub_pel_filters_8s',
             'sub_pel_filters_8lp', 'sub_pel_filters_4']:
    out += emit('VP9_' + name.upper(), array(filter_c, name), name)
    out.append('')
out.append('/** Interpolation kernels in VP9 INTERP_FILTER order. */')
out.append('export const VP9_FILTER_KERNELS = [')
out.append('  VP9_SUB_PEL_FILTERS_8,')
out.append('  VP9_SUB_PEL_FILTERS_8LP,')
out.append('  VP9_SUB_PEL_FILTERS_8S,')
out.append('  VP9_BILINEAR_FILTERS,')
out.append('  VP9_SUB_PEL_FILTERS_4,')
out.append('] as const')
out.append('')

# Block/partition/size lookup tables.
for name in [
    'b_width_log2_lookup', 'b_height_log2_lookup',
    'num_4x4_blocks_wide_lookup', 'num_4x4_blocks_high_lookup',
    'mi_width_log2_lookup', 'num_8x8_blocks_wide_lookup',
    'num_8x8_blocks_high_lookup', 'size_group_lookup', 'num_pels_log2_lookup',
    'partition_lookup', 'subsize_lookup', 'max_txsize_lookup',
    'txsize_to_bsize', 'tx_mode_to_biggest_tx_size', 'ss_size_lookup',
    'uv_txsize_lookup',
]:
    out += emit('VP9_' + name.upper(), array(common, name), name)
    out.append('')

out += emit('VP9_INTRA_MODE_TO_TX_TYPE', array(reconintra, 'intra_mode_to_tx_type_lookup'))
out.append('')
out += emit('VP9_MODE_LF_LUT', array(loopfilter, 'mode_lf_lut'))
out.append('')

# Loop-filter edge masks. The luma masks are 64 bits wide, so they
# are emitted as BigInt; the UV masks share the same exact-integer
# representation for one consistent runtime shape.
for name in [
    'left_64x64_txform_mask', 'above_64x64_txform_mask',
    'left_prediction_mask', 'above_prediction_mask', 'size_mask',
    'left_64x64_txform_mask_uv', 'above_64x64_txform_mask_uv',
    'left_prediction_mask_uv', 'above_prediction_mask_uv', 'size_mask_uv',
]:
    out += emit_big('VP9_LF_' + name.upper(), array(loopfilter, name), name)
    out.append('')
for name in ['left_border', 'above_border', 'left_border_uv', 'above_border_uv']:
    out += emit_big('VP9_LF_' + name.upper(), scalar(loopfilter, name), name)
    out.append('')
out += emit('VP9_PARTITION_CONTEXT_LOOKUP',
            array(common, 'partition_context_lookup'),
            'above/left partition context bytes per block size')
out.append('')
out += emit('VP9_MV_REF_BLOCKS', array(mvref_h, 'mv_ref_blocks'),
            '[block size][8] neighbor MI offsets for MV reference search')
out.append('')
out += emit('VP9_MODE_2_COUNTER', array(mvref_h, 'mode_2_counter'))
out.append('')
out += emit('VP9_COUNTER_TO_CONTEXT', array(mvref_h, 'counter_to_context'))
out.append('')
out += emit('VP9_SEG_FEATURE_DATA_MAX', [255, 63, 3, 0], 'per-segment feature maxima (quant, loop filter, ref frame, skip)')
out.append('export const VP9_SEG_FEATURE_DATA_SIGNED = [1, 1, 0, 0] as const')
out.append('')

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text('\n'.join(out))
print(f'wrote {OUT} ({len(out)} lines)')
