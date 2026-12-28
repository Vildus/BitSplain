/** The codebook read a timeline step is performing, if any.
 *
 *  Vorbis codebooks are stream-defined, so the Blocks & Codes tab follows
 *  the book the decoder is actually using rather than a fixed catalog
 *  selection. Raw floor posts have no book; floor/residue/coupling steps
 *  that read no codeword return null and the panel keeps the last book
 *  visible as a dimmed, explicitly inactive view.
 */
import type { DecodeStep } from '../steps'

export type VorbisCodebookRole =
  | 'floor-master'
  | 'floor-post'
  | 'residue-class'
  | 'residue-vector'

export interface VorbisCodebookUse {
  book: number
  entry: number
  code: number
  codeLen: number
  role: VorbisCodebookRole
  /** Human context for the current read. */
  context: string
}

export function vorbisCodebookUseAt(
  step: DecodeStep | null | undefined,
): VorbisCodebookUse | null {
  if (!step) return null
  if (step.type === 'vorbis:floor-read') {
    if (step.book < 0) return null
    return {
      book: step.book,
      entry: step.entry,
      code: step.code,
      codeLen: step.codeLen,
      role: step.master ? 'floor-master' : 'floor-post',
      context: step.master
        ? `floor ${step.floorNumber} · partition ${step.partition} master class`
        : `floor ${step.floorNumber} · channel ${step.channel} · X ${step.x}`,
    }
  }
  if (step.type === 'vorbis:residue') {
    if (step.book === undefined || step.entry === undefined) return null
    return {
      book: step.book,
      entry: step.entry,
      code: step.code ?? 0,
      codeLen: step.codeLen ?? 0,
      role: step.stage === 'class' ? 'residue-class' : 'residue-vector',
      context:
        step.stage === 'class'
          ? `residue class · submap ${step.submap} · partition ${step.partition ?? 0}`
          : `residue vector · submap ${step.submap} · partition ${step.partition ?? 0} · pass ${step.pass ?? 0}`,
    }
  }
  return null
}

export function vorbisCodebookRoleLabel(role: VorbisCodebookRole): string {
  switch (role) {
    case 'floor-master': return 'floor master class'
    case 'floor-post': return 'floor post'
    case 'residue-class': return 'residue class word'
    case 'residue-vector': return 'residue VQ vector'
  }
}
