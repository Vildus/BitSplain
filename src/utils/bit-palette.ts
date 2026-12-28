/**
 * Palette + fills for the Bit Stream view's per-field highlighting.
 *
 * A step's `bitFields` describe which bits belong to what: `group` is the
 * semantic owner (DEFLATE's length vs distance, zstd's three FSE state
 * machines…), `role` is how those bits were read (entropy-coded through a
 * table vs raw "+ n bits" arguments vs structural header bits). This
 * module maps group → color and role → fill pattern, and renders the CSS
 * for a bit cell.
 */
import type { StepBitField } from '@/lib/steps'

/** group → base color (hex). */
const GROUP_COLORS: Record<string, string> = {
  // DEFLATE
  length: '#38bdf8', // sky
  distance: '#fbbf24', // amber
  'block-header': '#94a3b8', // slate
  'stored-length': '#38bdf8', // sky
  'stored-check': '#94a3b8', // slate
  'code-length-alphabet': '#2dd4bf', // teal
  // zstd (sequence steps use the global stream colors; the rest are
  // locally colored — see LOCAL_FIELD_COLORS)
  literals: '#34d399', // emerald
  'literal-length-state': '#38bdf8', // sky
  'match-length-state': '#fbbf24', // amber
  'offset-state': '#a78bfa', // violet
  'fse-table-description': '#2dd4bf', // teal
  'huffman-weight': '#34d399', // emerald
  // JPEG
  'jpeg-dc': '#34d399', // emerald
  'jpeg-ac': '#fb7185', // rose
  // LZ4
  'lz4-literals': '#38bdf8', // sky
  'lz4-match': '#fbbf24', // amber
  'lz4-offset': '#a78bfa', // violet
  // FLAC
  'rice-quotient': '#38bdf8', // sky
  'rice-remainder': '#fbbf24', // amber
  // Brotli
  'br-distance': '#fbbf24', // amber
  // WebP
  'code-length': '#2dd4bf', // teal
  // Opus
  'opus-config': '#38bdf8', // sky
  'opus-stereo': '#fbbf24', // amber
  'opus-code': '#a78bfa', // violet
  // Vorbis
  vorbis: '#2dd4bf', // teal
  floor: '#a78bfa', // violet
  residue: '#fbbf24', // amber
}

/** group → human name for the legend. */
const GROUP_LABELS: Record<string, string> = {
  length: 'literal/length',
  distance: 'distance',
  'block-header': 'block header',
  'stored-length': 'stored LEN',
  'stored-check': 'stored NLEN check',
  bfinal: 'BFINAL (last block?)',
  btype: 'BTYPE (block type)',
  hlit: 'HLIT (literal/length codes)',
  hdist: 'HDIST (distance codes)',
  hclen: 'HCLEN (code-length codes)',
  'code-length-alphabet': 'code-length alphabet',
  literals: 'literals',
  'literal-length-state': 'literal-length stream',
  'match-length-state': 'match-length stream',
  'offset-state': 'offset stream',
  'last-block': 'last block flag',
  'block-type': 'block type',
  'block-size': 'block size',
  'weights-state1': 'state1 (weights #0, #2, …)',
  'weights-state2': 'state2 (weights #1, #3, …)',
  'fse-table-description': 'FSE table description',
  'huffman-weight': 'Huffman weight',
  'jpeg-dc': 'DC coefficient',
  'jpeg-ac': 'AC coefficient',
  'lz4-literals': 'literal length',
  'lz4-match': 'match length',
  'lz4-offset': 'match offset',
  'rice-quotient': 'Rice quotient (unary)',
  'rice-remainder': 'Rice remainder',
  'br-distance': 'distance',
  'code-length': 'code-length code',
  'opus-config': 'config (mode + bandwidth + duration)',
  'opus-stereo': 'stereo flag',
  'opus-code': 'frame count code',
  vorbis: 'Vorbis packet/header',
  floor: 'floor curve',
  residue: 'residue vector',
}

export const ROLE_LABELS: Record<StepBitField['role'], string> = {
  code: 'code bits (table-coded)',
  argument: 'extra bits (+ n)',
  structure: 'structural bits',
}

/** One legend row: a distinct (group, role) pair of the current step. */
export interface LegendEntry {
  key: string
  group: string
  role: StepBitField['role']
  /** Total bits this entry covers in the current step. */
  bitCount: number
  example: StepBitField
}

export function groupColor(group: string): string {
  return GROUP_COLORS[group] ?? '#38bdf8'
}

/**
 * The local palette: colors only need to separate meanings WITHIN one
 * step, so they are assigned by first-seen group order — blue, amber,
 * violet, … reused across steps.
 */
export const LOCAL_FIELD_COLORS = ['#38bdf8', '#fbbf24', '#a78bfa', '#34d399', '#fb7185', '#2dd4bf']

/**
 * group → color for a locally-colored step: the n-th distinct group in
 * the step's fields gets the n-th local color. (Empty for globally
 * colored steps — those use groupColor.)
 */
export function buildLocalColorMap(fields: StepBitField[]): Map<string, string> {
  const map = new Map<string, string>()
  let index = 0
  for (const field of fields) {
    if (!map.has(field.group)) {
      map.set(field.group, LOCAL_FIELD_COLORS[index % LOCAL_FIELD_COLORS.length]!)
      index++
    }
  }
  return map
}

/** The color of a field, through the local map when one is in effect. */
export function fieldColor(field: StepBitField, localMap: Map<string, string>): string {
  return localMap.get(field.group) ?? groupColor(field.group)
}

export function groupLabel(group: string): string {
  return GROUP_LABELS[group] ?? group
}

/**
 * The CSS for a bit cell carrying this field: a solid fill for coded
 * bits, a checkerboard for raw "+ n bits" arguments and a diagonal
 * cross-hatch for structural header bits — so color (the owner) and
 * pattern (how the bits were read) are two independent signals.
 */
export function bitFieldCellStyle(
  field: StepBitField,
  localMap: Map<string, string> = new Map(),
): Record<string, string> {
  const color = fieldColor(field, localMap)
  if (field.role === 'code') {
    return {
      backgroundColor: color,
      backgroundImage: 'none',
      color: '#041420',
      boxShadow: `inset 0 0 0 1px ${color}`,
    }
  }
  if (field.role === 'argument') {
    // Checkerboard: fine 2px bars of the color over a dimmed tint of
    // itself. The bit text is near-white — the group color would blend
    // into the stripes.
    return {
      backgroundColor: `${color}2b`,
      backgroundImage: `repeating-linear-gradient(45deg, ${color}cc 0 2px, ${color}33 2px 4px)`,
      color: '#f8fafc',
      boxShadow: `inset 0 0 0 1px ${color}88`,
      textShadow: '0 1px 2px rgba(2, 6, 23, 0.9)',
    }
  }
  // structure: diagonal cross-hatch.
  return {
    backgroundColor: `${color}2b`,
    backgroundImage: `repeating-linear-gradient(45deg, ${color}aa 0 2px, transparent 2px 6px), repeating-linear-gradient(-45deg, ${color}aa 0 2px, transparent 2px 6px)`,
    color: '#cbd5e1',
    boxShadow: `inset 0 0 0 1px ${color}88`,
  }
}

/** A swatch's inline style for the legend (same fills as the cells). */
export function bitFieldSwatchStyle(
  field: StepBitField,
  localMap: Map<string, string> = new Map(),
): Record<string, string> {
  return bitFieldCellStyle(field, localMap)
}
