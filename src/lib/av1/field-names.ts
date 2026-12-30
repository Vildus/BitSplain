/**
 * AV1 arithmetic-syntax field names, shared by the decoder (which
 * writes `av1:symbol` steps) and the core step-description/inspector
 * modules. The list is the complete set of fields the decoder can
 * emit; the numeric index is stable for the step log, and the text is
 * resolved without loading the decoder chunk.
 */
export const AV1_SYMBOL_FIELDS = [
  'partition',
  'partition_bottom',
  'partition_right',
  'skip_txfm',
  'y_mode',
  'angle_delta_y',
  'uv_mode',
  'angle_delta_uv',
  'cfl_sign',
  'cfl_alpha_u',
  'cfl_alpha_v',
  'palette_y_mode',
  'palette_uv_mode',
  'tx_size',
  'tx_type',
  'txb_skip',
  'eob_pt',
  'eob_extra',
  'coeff_base_eob',
  'coeff_base',
  'coeff_br',
  'dc_sign',
  'is_inter',
  'ref_frame',
  'newmv',
  'zeromv',
  'refmv',
  'drl_index',
  'mv_sign',
  'mv_class',
  'mv_class0_bit',
  'mv_class_bit',
  'mv_fraction',
  'mv_hp',
  'mv_joint',
  'delta_q',
  'delta_lf',
  'restore_type',
  'filter_intra',
  'filter_intra_mode',
  'skip_mode',
  'comp_inter',
  'comp_ref_type',
  'uni_comp_ref',
  'comp_ref',
  'comp_bwdref',
  'switchable_interp',
  'inter_compound_mode',
  'interintra',
  'interintra_mode',
  'wedge_interintra',
  'wedge_idx',
  'motion_mode',
  'compound_idx',
  'comp_group_idx',
  'compound_type',
  'mask_type',
  'wedge_sign',
  'intrabc',
  'palette_y_size',
  'palette_uv_size',
  'palette_color_y',
  'palette_color_uv',
  'segment_id',
  'seg_id_predicted',
] as const

const IDS = new Map<string, number>(AV1_SYMBOL_FIELDS.map((name, i) => [name, i]))

/** The stable numeric id for an `av1:symbol` field. Unknown names are
 *  a decoder bug, not a display fallback — fail loudly in tests. */
export function av1SymbolFieldId(name: string): number {
  const id = IDS.get(name)
  if (id === undefined) throw new Error(`unknown AV1 symbol field ${name}`)
  return id
}

export function av1SymbolFieldName(id: number): string {
  return AV1_SYMBOL_FIELDS[id] ?? `field ${id}`
}
