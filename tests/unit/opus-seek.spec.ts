/**
 * Opus seek state: a segment opened out of order starts from a FRESH
 * CELT/SILK state (no left overlap, no energy history), while an
 * adjacent segment threads the previous segment's exit state exactly.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeOpus } from '@/lib/opus/opus-model'
import { decodeOpusSegment, startOpusStreamDecode } from '@/lib/opus/decode-pcm'
import { CeltStreamState } from '@/lib/opus/celt/frame'
import { SilkStreamState } from '@/lib/opus/silk/state'

const corpusDir = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))

describe('Opus seek state', () => {
  it('a non-adjacent segment starts from a fresh CELT and SILK state', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'tone-mono.opus')))
    const model = decodeOpus(bytes, 'tone.opus')
    const decode = startOpusStreamDecode(model.container)

    // Decode segment 0 so the stream has a non-fresh state to leak.
    const first = decodeOpusSegment(decode, bytes, model.container, 0, 20)!
    expect(first.approximate).toBe(false)
    const stateAfterFirst = decode.state.clone()
    expect(stateAfterFirst.decodeMem[0]!.some((v) => v !== 0)).toBe(true)

    // Segment 2 is a seek (lastSegment is 0): fresh state, not the
    // state left by segment 0.
    const seek = decodeOpusSegment(decode, bytes, model.container, 2, 20)!
    expect(seek.approximate).toBe(true)
    const freshCelt = new CeltStreamState(model.container.head.channels)
    const freshSilk = new SilkStreamState(model.container.head.channels)
    expect([...seek.entryState.decodeMem[0]!]).toEqual([...freshCelt.decodeMem[0]!])
    expect([...seek.entryState.oldBandE]).toEqual([...freshCelt.oldBandE])
    expect([...seek.entryState.oldLogE]).toEqual([...freshCelt.oldLogE])
    expect([...seek.silkEntryState.channels[0]!.sLPCQ14Buf]).toEqual([
      ...freshSilk.channels[0]!.sLPCQ14Buf,
    ])

    // A fresh decoder opening the same segment directly agrees — the
    // first packet's PCM is not contaminated by the earlier audio.
    const freshDecode = startOpusStreamDecode(model.container)
    const direct = decodeOpusSegment(freshDecode, bytes, model.container, 2, 20)!
    expect([...seek.perPacket[0]!.frames[0]!.pcm]).toEqual([
      ...direct.perPacket[0]!.frames[0]!.pcm,
    ])
  })

  it('an adjacent segment threads the previous segment exit state', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'tone-mono.opus')))
    const model = decodeOpus(bytes, 'tone.opus')
    const decode = startOpusStreamDecode(model.container)
    decodeOpusSegment(decode, bytes, model.container, 0, 20)
    const stateAfterFirst = decode.state.clone()
    const silkAfterFirst = decode.silkState.clone()

    const next = decodeOpusSegment(decode, bytes, model.container, 1, 20)!
    expect(next.approximate).toBe(false)
    expect([...next.entryState.decodeMem[0]!]).toEqual([...stateAfterFirst.decodeMem[0]!])
    expect([...next.entryState.oldBandE]).toEqual([...stateAfterFirst.oldBandE])
    expect([...next.silkEntryState.channels[0]!.sLPCQ14Buf]).toEqual([
      ...silkAfterFirst.channels[0]!.sLPCQ14Buf,
    ])
  })
})