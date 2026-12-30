#!/usr/bin/env python3
"""Generate src/lib/av1/tables.ts from the pinned libaom source.

The AV1 default CDFs, scan orders and block/transform conversion tables
are large and interdependent; they are extracted from libaom's own C
initializers (never hand-transcribed). The generated file is committed,
so normal builds and tests do not need the source tree.

Usage: python3 scripts/gen-av1-tables.py [libaom-source-dir]
Default source dir: .corpus/av1-src (a pinned libaom checkout).
"""
import ast
import json
import re
import sys
from pathlib import Path

SRC = Path(sys.argv[1] if len(sys.argv) > 1 else
           Path(__file__).resolve().parent.parent / '.corpus' / 'av1-src')
OUT = Path(__file__).resolve().parent.parent / 'src' / 'lib' / 'av1' / 'tables.ts'

if not (SRC / 'av1' / 'common' / 'entropymode.c').exists():
    raise SystemExit(f'libaom source not found at {SRC} (clone the pinned v3.15.3 tag)')


def strip_comments(text: str) -> str:
    text = re.sub(r'/\*.*?\*/', '', text, flags=re.S)
    text = re.sub(r'//[^\n]*', '', text)
    return text


def parse_enum(text: str, first_name: str) -> dict[str, int]:
    """Parse the C enum block containing `first_name` into name→value."""
    for match in re.finditer(r'enum\s*(?:\w+\s*)?\{([^}]*)\}', text, re.S):
        body = match.group(1)
        if not re.search(r'\b' + re.escape(first_name) + r'\b', body):
            continue
        values: dict[str, int] = {}
        next_value = 0
        for item in body.split(','):
            item = item.strip()
            if not item:
                continue
            if '=' in item:
                name, expr = item.split('=', 1)
                name = name.strip()
                expr = expr.strip()
                # Only simple arithmetic over already-known enum values.
                if not re.fullmatch(r'[A-Za-z0-9_+\-*/() ]+', expr):
                    raise SystemExit(f'unsupported enum expression: {name} = {expr}')
                next_value = eval(expr, {'__builtins__': {}}, values)
            else:
                name = item.strip()
            if not re.fullmatch(r'[A-Za-z_]\w*', name):
                raise SystemExit(f'unsupported enum item: {item}')
            values[name] = next_value
            next_value += 1
        return values
    raise SystemExit(f'enum containing {first_name} not found')


enums_h = strip_comments((SRC / 'av1' / 'common' / 'enums.h').read_text())
entropy_h = strip_comments((SRC / 'av1' / 'common' / 'entropy.h').read_text())
txfm_h = strip_comments((SRC / 'aom_dsp' / 'txfm_common.h').read_text())
IDENTIFIERS: dict[str, int] = {}
for source, first in [
    (enums_h, 'BLOCK_4X4'),
    (enums_h, 'PARTITION_NONE'),
    (txfm_h, 'TX_4X4'),
    (txfm_h, 'DCT_DCT'),
    (txfm_h, 'EXT_TX_SET_DCTONLY'),
    (entropy_h, 'TX_CLASS_2D'),
    (enums_h, 'DCT_1D'),
    (enums_h, 'DC_PRED'),
    (strip_comments((SRC / 'av1' / 'common' / 'reconinter.h').read_text()), 'WEDGE_HORIZONTAL'),
]:
    IDENTIFIERS.update(parse_enum(source, first))


def extract_initializer(text: str, name: str) -> str:
    """Return the brace-balanced initializer of a C array named `name`."""
    m = re.search(r'\b' + re.escape(name) + r'\b', text)
    if not m:
        raise SystemExit(f'array {name} not found')
    eq = text.find('=', m.end())
    brace = text.find('{', eq)
    if eq < 0 or brace < 0:
        raise SystemExit(f'initializer for {name} not found')
    depth = 0
    for i in range(brace, len(text)):
        if text[i] == '{':
            depth += 1
        elif text[i] == '}':
            depth -= 1
            if depth == 0:
                return text[brace:i + 1]
    raise SystemExit(f'unbalanced initializer for {name}')


def eval_cdf_macro(match: re.Match) -> str:
    args = [a.strip() for a in match.group(1).split(',') if a.strip()]
    values = []
    for arg in args:
        if not re.fullmatch(r'[0-9+\-*/ ()]+', arg):
            raise SystemExit(f'unsafe CDF expression: {arg}')
        values.append(int(eval(arg, {'__builtins__': {}}, {})))
    # AOM_CDFn stores inverse CDF entries for the n-1 cumulative
    # probabilities, then the final zero and the adaptation count.
    # It expands to a comma list, not a nested initializer.
    return ','.join(str(32768 - v) for v in values) + ',0,0'


def parse_initializer(init: str) -> list:
    init = strip_comments(init)
    init = re.sub(r'AOM_CDF\d+\s*\(([^)]*)\)', eval_cdf_macro, init)
    init = init.replace('{', '[').replace('}', ']')
    init = re.sub(r',\s*\]', ']', init)
    init = re.sub(r'-\s+(?=\d)', '-', init)
    init = re.sub(
        r'\b[A-Za-z_]\w*\b',
        lambda m: str(IDENTIFIERS[m.group(0)]) if m.group(0) in IDENTIFIERS else m.group(0),
        init,
    )
    try:
        return json.loads(init)
    except Exception as exc:
        raise SystemExit(f'could not parse initializer: {exc}\n{init[:500]}')


def load_array(text: str, name: str) -> list:
    return parse_initializer(extract_initializer(text, name))


def ts_value(value, indent=0) -> str:
    pad = '  ' * indent
    if isinstance(value, list):
        if not value:
            return '[]'
        # Keep leaf CDF rows on one line; expand outer dimensions.
        if all(isinstance(v, (int, float)) for v in value):
            return '[' + ', '.join(str(v) for v in value) + ']'
        inner = ',\n'.join(pad + '  ' + ts_value(v, indent + 1) for v in value)
        return '[\n' + inner + '\n' + pad + ']'
    return str(value)


def ts_type(value) -> str:
    if isinstance(value, list):
        return ts_type(value[0]) + '[]' if value else 'number[]'
    return 'number'


common_data = strip_comments((SRC / 'av1' / 'common' / 'common_data.h').read_text())
common_data_c = strip_comments((SRC / 'av1' / 'common' / 'common_data.c').read_text())
blockd = strip_comments((SRC / 'av1' / 'common' / 'blockd.h').read_text())
txb_common_c = strip_comments((SRC / 'av1' / 'common' / 'txb_common.c').read_text())
txb_common_h = strip_comments((SRC / 'av1' / 'common' / 'txb_common.h').read_text())
quant_common_c = strip_comments((SRC / 'av1' / 'common' / 'quant_common.c').read_text())
reconintra_h = strip_comments((SRC / 'av1' / 'common' / 'reconintra.h').read_text())
reconintra_c = strip_comments((SRC / 'av1' / 'common' / 'reconintra.c').read_text())
intrapred_common_h = strip_comments((SRC / 'aom_dsp' / 'intrapred_common.h').read_text())
entropymode = strip_comments((SRC / 'av1' / 'common' / 'entropymode.c').read_text())
entropymode_h = strip_comments((SRC / 'av1' / 'common' / 'entropymode.h').read_text())
restoration_c = strip_comments((SRC / 'av1' / 'common' / 'restoration.c').read_text())
entropymv = strip_comments((SRC / 'av1' / 'common' / 'entropymv.c').read_text())
filter_h = strip_comments((SRC / 'av1' / 'common' / 'filter.h').read_text())
token_cdfs = strip_comments((SRC / 'av1' / 'common' / 'token_cdfs.h').read_text())
scan_c = strip_comments((SRC / 'av1' / 'common' / 'scan.c').read_text())
warped_motion_c = strip_comments((SRC / 'av1' / 'common' / 'warped_motion.c').read_text())
reconinter_c = strip_comments((SRC / 'av1' / 'common' / 'reconinter.c').read_text())
resize_c = re.sub(r'^\s*#.*$', '', strip_comments((SRC / 'av1' / 'common' / 'resize.c').read_text()), flags=re.M)
mvref_common_c = strip_comments((SRC / 'av1' / 'common' / 'mvref_common.c').read_text())
wedge_masks_inc = strip_comments((SRC / 'av1' / 'common' / 'wedge_masks_data.inc').read_text())
wedge_tool_py = (SRC / 'tools' / 'gen_wedge_masks_data.py').read_text()

ARRAYS: list[tuple[str, str, str]] = []
for name in [
    'mi_size_wide', 'mi_size_high', 'mi_size_wide_log2', 'mi_size_high_log2',
    'block_size_wide', 'block_size_high', 'size_group_lookup',
    'num_pels_log2_lookup', 'subsize_lookup', 'max_txsize_lookup',
    'max_txsize_rect_lookup', 'sub_tx_size_map', 'txsize_horz_map',
    'txsize_vert_map', 'tx_size_wide', 'tx_size_high', 'tx_size_wide_unit',
    'tx_size_high_unit', 'tx_size_wide_log2', 'tx_size_high_log2',
    'tx_size_wide_unit_log2', 'tx_size_high_unit_log2', 'partition_context_lookup', 'intra_mode_context',
    'txsize_sqr_map', 'txsize_sqr_up_map', 'tx_mode_to_biggest_tx_size',
    'txsize_to_bsize', 'txsize_log2_minus4', 'vtx_tab', 'htx_tab',
]:
    ARRAYS.append(('common_data', name, name))
ARRAYS.append(('common_data_c', 'av1_ss_size_lookup', 'av1_ss_size_lookup'))
for name in ['av1_ext_tx_set_lookup', 'av1_num_ext_tx_set', 'av1_ext_tx_used',
             'bsize_to_max_depth_table', 'bsize_to_tx_size_depth_table',
             '_intra_mode_to_tx_type', 'ext_tx_set_index']:
    ARRAYS.append(('blockd', name, name))
for name in ['av1_ext_tx_inv']:
    ARRAYS.append(('entropymode_h', name, name))
for name in [
    'av1_eob_group_start', 'av1_eob_offset_bits',
    'av1_nz_map_ctx_offset_4x4', 'av1_nz_map_ctx_offset_8x8',
    'av1_nz_map_ctx_offset_16x16', 'av1_nz_map_ctx_offset_32x32',
    'av1_nz_map_ctx_offset_4x8', 'av1_nz_map_ctx_offset_8x16',
    'av1_nz_map_ctx_offset_16x32', 'av1_nz_map_ctx_offset_32x16',
    'av1_nz_map_ctx_offset_32x64', 'av1_nz_map_ctx_offset_64x32',
    'av1_nz_map_ctx_offset_4x16', 'av1_nz_map_ctx_offset_16x4',
    'av1_nz_map_ctx_offset_8x32', 'av1_nz_map_ctx_offset_32x8',
]:
    ARRAYS.append(('txb_common_c', name, name))
for name in [
    'kTxbCtxSigns', 'kTxbCtxDcSignContexts', 'kTxbCtxSkipContexts',
    'tx_type_to_class',
]:
    ARRAYS.append(('txb_common_h', name, name))
for name in [
    'dc_qlookup_QTX', 'dc_qlookup_10_QTX', 'dc_qlookup_12_QTX',
    'ac_qlookup_QTX', 'ac_qlookup_10_QTX', 'ac_qlookup_12_QTX',
]:
    ARRAYS.append(('quant_common_c', name, name))
ARRAYS.append(('reconintra_h', 'dr_intra_derivative', 'dr_intra_derivative'))
ARRAYS.append(('mvref_common_c', 'div_mult', 'div_mult'))
ARRAYS.append(('reconintra_c', 'av1_filter_intra_taps', 'av1_filter_intra_taps'))
ARRAYS.append(('blockd', 'fimode_to_intradir', 'fimode_to_intradir'))
ARRAYS.append(('intrapred_common_h', 'smooth_weights', 'smooth_weights'))
ARRAYS.append(('entropymode', 'av1_palette_color_index_context_lookup', 'av1_palette_color_index_context_lookup'))
ARRAYS.append(('warped_motion_c', 'av1_warped_filter', 'av1_warped_filter'))
ARRAYS.append(('warped_motion_c', 'div_lut', 'av1_div_lut'))
for name in ['obmc_mask_1', 'obmc_mask_2', 'obmc_mask_4', 'obmc_mask_8', 'obmc_mask_16', 'obmc_mask_32', 'obmc_mask_64']:
    ARRAYS.append(('reconinter_c', name, name))
ARRAYS.append(('resize_c', 'av1_resize_filter_normative', 'av1_resize_filter_normative'))
for name in [
    'default_partition_cdf', 'default_kf_y_mode_cdf', 'default_if_y_mode_cdf',
    'default_uv_mode_cdf', 'default_tx_size_cdf', 'default_intra_ext_tx_cdf',
    'default_inter_ext_tx_cdf', 'default_skip_txfm_cdfs',
    'default_newmv_cdf', 'default_zeromv_cdf', 'default_refmv_cdf',
    'default_drl_cdf', 'default_intra_inter_cdf', 'default_single_ref_cdf',
    'default_switchable_restore_cdf', 'default_wiener_restore_cdf',
    'default_sgrproj_restore_cdf',
    'default_delta_q_cdf', 'default_delta_lf_cdf', 'default_delta_lf_multi_cdf',
    'default_angle_delta_cdf', 'default_palette_y_mode_cdf',
    'default_palette_uv_mode_cdf', 'default_palette_y_size_cdf',
    'default_palette_uv_size_cdf', 'default_palette_y_color_index_cdf',
    'default_palette_uv_color_index_cdf', 'default_segment_pred_cdf',
    'default_spatial_pred_seg_tree_cdf', 'default_cfl_sign_cdf',
    'default_cfl_alpha_cdf', 'default_filter_intra_mode_cdf',
    'default_filter_intra_cdfs', 'default_switchable_interp_cdf',
    'default_inter_compound_mode_cdf', 'default_interintra_cdf',
    'default_interintra_mode_cdf', 'default_wedge_interintra_cdf',
    'default_compound_type_cdf', 'default_wedge_idx_cdf',
    'default_motion_mode_cdf', 'default_obmc_cdf',
    'default_comp_inter_cdf', 'default_comp_ref_type_cdf',
    'default_uni_comp_ref_cdf', 'default_comp_ref_cdf',
    'default_comp_bwdref_cdf', 'default_skip_mode_cdfs',
    'default_compound_idx_cdfs', 'default_comp_group_idx_cdfs',
    'default_intrabc_cdf', 'default_txfm_partition_cdf',
]:
    ARRAYS.append(('entropymode', name, name))
ARRAYS.append(('entropymv', 'default_nmv_context', 'default_nmv_context'))
for name in ['av1_sgr_params', 'av1_x_by_xplus1', 'av1_one_by_x']:
    ARRAYS.append(('restoration_c', name, name))
for name in [
    'av1_sub_pel_filters_8', 'av1_sub_pel_filters_8smooth',
    'av1_sub_pel_filters_8sharp', 'av1_sub_pel_filters_4',
    'av1_sub_pel_filters_4smooth', 'av1_bilinear_filters',
]:
    ARRAYS.append(('filter_h', name, name))
for name in [
    'av1_default_txb_skip_cdfs', 'av1_default_eob_extra_cdfs',
    'av1_default_dc_sign_cdfs', 'av1_default_eob_multi16_cdfs',
    'av1_default_eob_multi32_cdfs', 'av1_default_eob_multi64_cdfs',
    'av1_default_eob_multi128_cdfs', 'av1_default_eob_multi256_cdfs',
    'av1_default_eob_multi512_cdfs', 'av1_default_eob_multi1024_cdfs',
    'av1_default_coeff_base_eob_multi_cdfs', 'av1_default_coeff_base_multi_cdfs',
    'av1_default_coeff_lps_multi_cdfs',
]:
    ARRAYS.append(('token_cdfs', name, name))
for tx in ['4x4', '4x8', '8x4', '8x8', '4x16', '16x4', '8x16', '16x8',
           '16x16', '8x32', '32x8', '16x32', '32x16', '32x32']:
    ARRAYS.append(('scan', f'default_scan_{tx}', f'default_scan_{tx}'))

sources = {
    'common_data': common_data,
    'common_data_c': common_data_c,
    'blockd': blockd,
    'entropymode_h': entropymode_h,
    'txb_common_c': txb_common_c,
    'txb_common_h': txb_common_h,
    'quant_common_c': quant_common_c,
    'reconintra_h': reconintra_h,
    'reconintra_c': reconintra_c,
    'intrapred_common_h': intrapred_common_h,
    'entropymode': entropymode,
    'entropymv': entropymv,
    'restoration_c': restoration_c,
    'filter_h': filter_h,
    'token_cdfs': token_cdfs,
    'scan': scan_c,
    'warped_motion_c': warped_motion_c,
    'reconinter_c': reconinter_c,
    'mvref_common_c': mvref_common_c,
    'resize_c': resize_c,
}


def camel(name: str) -> str:
    if name.startswith('av1_'):
        name = name[4:]
    parts = name.split('_')
    return 'av1' + ''.join(p[:1].upper() + p[1:] for p in parts)


lines = [
    '/**',
    ' * GENERATED by scripts/gen-av1-tables.py from libaom v3.15.3.',
    ' * Do not edit by hand. Re-run the generator with a pinned libaom',
    ' * source checkout to refresh.',
    ' */',
    '',
]
lines.append('export type Av1NmvComponent = [')
lines.append('  number[], number[][], number[], number[], number[], number[],')
lines.append('  number[], number[][],')
lines.append(']')
lines.append('export type Av1NmvContext = [number[], Av1NmvComponent[]]')
lines.append('')
for source, name, _ in ARRAYS:
    value = load_array(sources[source], name)
    if name == 'default_nmv_context':
        lines.append(f'export const {camel(name)}: Av1NmvContext = {ts_value(value)}')
    else:
        lines.append(f'export const {camel(name)}: {ts_type(value)} = {ts_value(value)}')
    lines.append('')

# The decoder's inverse quantization matrices. There are two declarations
# of the name (the forward table and the inverse table); pick the inverse
# definition specifically, then let the normal initializer parser handle it.
iwt_decl_at = quant_common_c.rfind('static const qm_val_t iwt_matrix_ref')
if iwt_decl_at < 0:
    raise SystemExit('iwt_matrix_ref definition not found')
iwt_matrix = parse_initializer(
    extract_initializer(quant_common_c[iwt_decl_at:], 'iwt_matrix_ref'))
if len(iwt_matrix) != 15 or len(iwt_matrix[0]) != 2 or len(iwt_matrix[0][0]) != 3344:
    raise SystemExit('unexpected iwt_matrix_ref shape')
lines.append('/** Inverse quantization matrices, [qm_level 0..14][luma/chroma][3344]. */')
lines.append(f'export const av1IwtMatrixRef: number[][][] = {ts_value(iwt_matrix)}')
lines.append('')

# The scan order is selected by (tx_size, tx_type), so keep the full
# table instead of only the DCT_DCT rows.
scan_pairs = re.findall(r'\{\s*((?:default|mrow|mcol)_scan_\w+)\s*,\s*\w+\s*\}', scan_c)
if len(scan_pairs) != 19 * 16:
    raise SystemExit(f'unexpected scan order table size: {len(scan_pairs)}')
scan_cache = {name: load_array(scan_c, name) for name in set(scan_pairs)}
scan_orders = []
for tx in range(19):
    scan_orders.append([scan_cache[scan_pairs[tx * 16 + ty]] for ty in range(16)])
lines.append('export const av1ScanOrders: number[][][] = ' + ts_value(scan_orders))
lines.append('')
OUT.write_text('\n'.join(lines))
print(f'wrote {OUT} ({OUT.stat().st_size:,} bytes, {len(ARRAYS) + 1} tables)')

# --- compound masks -------------------------------------------------------
# The master masks and codebooks are the source of truth for both the
# wedge masks and the inter-intra smooth masks; generate them beside the
# main tables so a normal build needs no libaom checkout.
def tool_assignment(name: str):
    tree = ast.parse(wedge_tool_py)
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == name for t in node.targets
        ):
            return node.value
    raise SystemExit(f'{name} not found in gen_wedge_masks_data.py')


def tool_literal(name: str):
    return ast.literal_eval(tool_assignment(name))


master_odd = tool_literal('WEDGE_MASTER_OBLIQUE_ODD')
master_even = tool_literal('WEDGE_MASTER_OBLIQUE_EVEN')
master_vertical = tool_literal('WEDGE_MASTER_VERTICAL')
wedge_signflip = load_array(reconinter_c, 'wedge_signflip_lookup')
wedge_hgtw = load_array(reconinter_c, 'wedge_codebook_16_hgtw')
wedge_hltw = load_array(reconinter_c, 'wedge_codebook_16_hltw')
wedge_heqw = load_array(reconinter_c, 'wedge_codebook_16_heqw')
wedge_params_env = {
    'MAX_WEDGE_TYPES': 16,
    'WEDGE_CODEBOOK_16_HGTW': 1,
    'WEDGE_CODEBOOK_16_HLTW': 2,
    'WEDGE_CODEBOOK_16_HEQW': 3,
    'None': None,
}
wedge_params = [
    [bsize, wtypes, 0 if codebook is None else codebook]
    for bsize, (wtypes, codebook) in enumerate(
        eval(compile(ast.Expression(tool_assignment('WEDGE_PARAMS_LOOKUP')), '<wedge>', 'eval'),
             {'__builtins__': {}}, wedge_params_env)
    )
]
compound_lines = [
    '/** GENERATED by scripts/gen-av1-tables.py from the pinned libaom source.',
    ' *  Wedge master masks, codebooks and sign-flip table. Do not edit by hand. */',
    f'export const av1WedgeMasterObliqueOdd = {ts_value(master_odd)}',
    f'export const av1WedgeMasterObliqueEven = {ts_value(master_even)}',
    f'export const av1WedgeMasterVertical = {ts_value(master_vertical)}',
    f'export const av1WedgeSignFlip = {ts_value(wedge_signflip)}',
    f'export const av1WedgeCodebookHgtw = {ts_value(wedge_hgtw)}',
    f'export const av1WedgeCodebookHltw = {ts_value(wedge_hltw)}',
    f'export const av1WedgeCodebookHeqw = {ts_value(wedge_heqw)}',
    '/** [bsize, wedge-type count, codebook] (codebook: 0=none, 1=hgtw, 2=hltw, 3=heqw). */',
    'export const av1WedgeParams: [number, number, number][] = ' + ts_value(wedge_params),
    '',
]
(OUT.parent / 'compound-mask-tables.ts').write_text('\n'.join(compound_lines))

# Smooth inter-intra masks: the source stores a fixed 16x16 region per
# mode/bsize; pack the real block width x height rows into tight arrays.
smooth = load_array(wedge_masks_inc, 'smooth_interintra_mask_buf')
block_w = load_array(common_data, 'block_size_wide')
block_h = load_array(common_data, 'block_size_high')
interintra = []
for mode in range(4):
    per_mode = []
    for bsize in range(10):  # inter-intra is only defined through 32x32
        w, h = block_w[bsize], block_h[bsize]
        src = smooth[mode][bsize]
        per_mode.append([
            src[y * w + x]
            for y in range(h)
            for x in range(w)
        ])
    interintra.append(per_mode)
inter_lines = [
    '/** GENERATED by scripts/gen-av1-tables.py from the pinned libaom source.',
    ' *  Smooth inter-intra blend masks, packed rows (0..64 alpha). Do not edit. */',
    'export const av1InterIntraMasks: number[][][] = ' + ts_value(interintra),
    '',
]
(OUT.parent / 'interintra-tables.ts').write_text('\n'.join(inter_lines))
print('wrote compound-mask-tables.ts and interintra-tables.ts')

# Film grain's Gaussian source sequence. This is the exact 2048-entry
# 12-bit table libaom's grain_synthesis.c samples through its 16-bit LFSR.
grain_c = strip_comments((SRC / 'av1' / 'decoder' / 'grain_synthesis.c').read_text())
gaussian = load_array(grain_c, 'gaussian_sequence')
if len(gaussian) != 2048:
    raise SystemExit(f'unexpected gaussian_sequence length: {len(gaussian)}')
grain_lines = [
    '/** GENERATED by scripts/gen-av1-tables.py from the pinned libaom source.',
    ' *  Film-grain Gaussian samples (12-bit, zero mean). Do not edit by hand. */',
    'export const av1FilmGrainGaussian: number[] = ' + ts_value(gaussian),
    '',
]
(OUT.parent / 'film-grain-tables.ts').write_text('\n'.join(grain_lines))
print('wrote film-grain-tables.ts')
