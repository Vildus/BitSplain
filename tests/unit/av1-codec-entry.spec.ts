/** The AV1 codec entry's named failures for samples that carry no
 *  coded picture (show_existing_frame). */
import { describe, expect, it } from 'vitest'

import { decodeAv1Sample } from '@/lib/av1/av1-codec-entry'

describe('AV1 codec entry', () => {
  it('names the reference slot of a show_existing_frame sample', () => {
    // OBU_FRAME_HEADER, one payload byte, show_existing_frame=1,
    // frame_to_show_map_idx=6.
    const bytes = new Uint8Array([0x1a, 0x01, 0xe8])
    expect(() => decodeAv1Sample(bytes, 0, bytes.length, null, 0)).toThrow(
      /show_existing_frame displays reference slot 6.*reference state is not implemented/,
    )
  })
})
