/**
 * AV1 sample-kind vocabulary, shared by the MP4 and Matroska
 * sidebars. The compact row badge follows the other video formats'
 * convention (I = intra-coded, P = predicted); the summary and
 * tooltip keep the exact AV1 frame_type name. show_existing_frame is
 * a display event, not a coded picture, so it gets its own badge.
 */
import type { Av1FrameKind } from './peek'

export interface Av1SampleLabelFacts {
  av1FrameType?: Av1FrameKind
  av1ShowExisting?: boolean
  av1ShowExistingIndex?: number
}

export type Av1SampleSummaryKind =
  | 'key'
  | 'intra-only'
  | 'inter'
  | 'switch'
  | 'show-existing'
  | 'unknown'

export interface Av1SampleKind {
  /** Compact row badge: I, P, ref N, or ? when the peek failed. */
  badge: string
  /** Exact category for the sample-list summary. */
  summary: Av1SampleSummaryKind
  /** Full tooltip phrase (the exact AV1 name and what it means). */
  description: string
  /** False for show_existing and unknown samples: no coded picture. */
  coded: boolean
  /** True only for a random-access key frame. */
  randomAccess: boolean
  /** Reference slot for show_existing_frame, when known. */
  slot?: number
}

const SUMMARY_ORDER: Av1SampleSummaryKind[] = [
  'key',
  'intra-only',
  'inter',
  'switch',
  'show-existing',
  'unknown',
]

export function av1SampleKind(sample: Av1SampleLabelFacts): Av1SampleKind {
  if (sample.av1ShowExisting) {
    const slot = sample.av1ShowExistingIndex
    return {
      badge: slot === undefined ? 'ref ?' : `ref ${slot}`,
      summary: 'show-existing',
      description:
        slot === undefined
          ? 'AV1 show_existing_frame — display an earlier reference; no coded picture'
          : `AV1 show_existing_frame — display reference slot ${slot}; no coded picture`,
      coded: false,
      randomAccess: false,
      slot,
    }
  }
  switch (sample.av1FrameType) {
    case 'key':
      return {
        badge: 'I',
        summary: 'key',
        description: 'AV1 key frame (KEY_FRAME) — a random-access point',
        coded: true,
        randomAccess: true,
      }
    case 'intra-only':
      return {
        badge: 'I',
        summary: 'intra-only',
        description:
          'AV1 intra-only frame (INTRA_ONLY_FRAME) — intra-coded, not a random-access point',
        coded: true,
        randomAccess: false,
      }
    case 'inter':
      return {
        badge: 'P',
        summary: 'inter',
        description: 'AV1 inter frame (INTER_FRAME) — predicted from reference frames',
        coded: true,
        randomAccess: false,
      }
    case 'switch':
      return {
        badge: 'P',
        summary: 'switch',
        description: 'AV1 switch frame (SWITCH_FRAME) — an inter-coded switch point',
        coded: true,
        randomAccess: false,
      }
    default:
      return {
        badge: '?',
        summary: 'unknown',
        description: 'AV1 sample — the frame header could not be read',
        coded: false,
        randomAccess: false,
      }
  }
}

/** "12 key · 2 intra-only · …" for the sidebar header. Exact AV1
 *  categories, in a stable order, so the row badges can stay compact. */
export function av1SampleSummary(samples: Iterable<Av1SampleLabelFacts>): string {
  const counts = new Map<Av1SampleSummaryKind, number>()
  for (const sample of samples) {
    const kind = av1SampleKind(sample).summary
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  const parts: string[] = []
  for (const kind of SUMMARY_ORDER) {
    const n = counts.get(kind)
    if (n) parts.push(`${n.toLocaleString()} ${kind}`)
  }
  return parts.join(' · ')
}

/** The row-badge color, matching the other formats' I/P language;
 *  show-existing is violet (the reference/alt-ref color). */
export function av1SampleBadgeClass(sample: Av1SampleLabelFacts): string {
  const kind = av1SampleKind(sample)
  if (kind.summary === 'show-existing') return 'text-violet-300'
  if (kind.badge === 'I') return 'text-sky-400'
  if (kind.badge === 'P') return 'text-slate-300'
  return 'text-slate-500'
}
