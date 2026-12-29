/** AV1 sample labels: compact I/P row badges shared with the other
 *  video formats, exact AV1 categories in the summary/tooltip, and a
 *  distinct badge for show_existing_frame display events. */
import { describe, expect, it } from 'vitest'

import { av1SampleBadgeClass, av1SampleKind, av1SampleSummary } from '@/lib/av1/labels'
import { peekAv1Sample } from '@/lib/av1/peek'

describe('AV1 sample labels', () => {
  it('uses the shared compact I/P badges but keeps exact AV1 categories', () => {
    expect(av1SampleKind({ av1FrameType: 'key' })).toMatchObject({
      badge: 'I',
      summary: 'key',
      coded: true,
      randomAccess: true,
    })
    expect(av1SampleKind({ av1FrameType: 'intra-only' })).toMatchObject({
      badge: 'I',
      summary: 'intra-only',
      coded: true,
      randomAccess: false,
    })
    expect(av1SampleKind({ av1FrameType: 'inter' })).toMatchObject({
      badge: 'P',
      summary: 'inter',
      coded: true,
    })
    expect(av1SampleKind({ av1FrameType: 'switch' })).toMatchObject({
      badge: 'P',
      summary: 'switch',
      coded: true,
    })
  })

  it('treats show_existing_frame as a reference display, not a coded frame', () => {
    const kind = av1SampleKind({ av1ShowExisting: true, av1ShowExistingIndex: 6 })
    expect(kind).toMatchObject({
      badge: 'ref 6',
      summary: 'show-existing',
      coded: false,
      randomAccess: false,
      slot: 6,
    })
    expect(kind.description).toContain('reference slot 6')
    expect(kind.description).toContain('no coded picture')
    expect(av1SampleBadgeClass({ av1ShowExisting: true, av1ShowExistingIndex: 6 })).toBe(
      'text-violet-300',
    )
  })

  it('counts the exact AV1 categories in a stable summary order', () => {
    expect(
      av1SampleSummary([
        { av1FrameType: 'key' },
        { av1FrameType: 'intra-only' },
        { av1FrameType: 'inter' },
        { av1FrameType: 'switch' },
        { av1ShowExisting: true, av1ShowExistingIndex: 6 },
      ]),
    ).toBe('1 key · 1 intra-only · 1 inter · 1 switch · 1 show-existing')
  })

  it('reads the 3-byte show-existing sample shape (OBU_FRAME_HEADER, slot 6)', () => {
    // 0x1a = OBU_FRAME_HEADER with a size field, 0x01 = one payload
    // byte, 0xe8 = show_existing_frame=1, frame_to_show_map_idx=6.
    const bytes = new Uint8Array([0x1a, 0x01, 0xe8])
    const peek = peekAv1Sample(bytes, 0, bytes.length, null)
    expect(peek).toMatchObject({
      showExisting: true,
      showExistingIndex: 6,
      showFrame: true,
      frameType: null,
    })
    expect(av1SampleKind({
      av1FrameType: peek.frameType ?? undefined,
      av1ShowExisting: peek.showExisting,
      av1ShowExistingIndex: peek.showExistingIndex,
    }).badge).toBe('ref 6')
  })
})

describe('AV1 temporal-unit peeks', () => {
  it('lets a trailing show-existing display event win over the coded frame', () => {
    // OBU_FRAME_HEADER: show_existing=0, frame_type=INTER, show_frame=0,
    // showable=0, error_resilient=0, then a show-existing OBU for slot 6.
    const bytes = new Uint8Array([0x1a, 0x01, 0x20, 0x1a, 0x01, 0xe8])
    const peek = peekAv1Sample(bytes, 0, bytes.length, null)
    expect(peek).toMatchObject({
      frameType: 'inter',
      showFrame: true,
      showExisting: true,
      showExistingIndex: 6,
      multipleFrames: true,
    })
  })

  it('lets a later shown coded frame win over an earlier show-existing', () => {
    // show-existing slot 6 first, then INTER with show_frame=1.
    const bytes = new Uint8Array([0x1a, 0x01, 0xe8, 0x1a, 0x01, 0x30])
    const peek = peekAv1Sample(bytes, 0, bytes.length, null)
    expect(peek).toMatchObject({
      frameType: 'inter',
      showFrame: true,
      showExisting: false,
      showExistingIndex: -1,
      multipleFrames: true,
    })
  })
})
