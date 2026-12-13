import { readFileSync } from 'node:fs'
import { describe, it } from 'vitest'
import { decodeOpus } from '@/lib/opus/opus-model'
import { startOpusStreamDecode, decodeOpusSegment, decodeOpusSegmentSteps } from '@/lib/opus/decode-pcm'

describe('amber drift', () => {
  it('tracks byte-packet vs cursor-packet while walking', () => {
    const bytes = new Uint8Array(readFileSync('/tmp/opencode/small-packets.opus'))
    const model = decodeOpus(bytes, 'm')
    const decode = startOpusStreamDecode(model.container)
    decodeOpusSegment(decode, bytes, model.container, 0, 20)
    const scope = decodeOpusSegmentSteps(decode, bytes, model.container, 0)!
    const packets = model.container.audioPackets
    // Walk every step; compute both mappings.
    let diverge = 0
    let maxAhead = 0
    for (let i = 0; i < scope.steps.length; i++) {
      const step = scope.steps[i]!
      const byte = step.bitStart / 8
      // The byte-derived packet (what currentPacket computes).
      let bytePacket = -1
      for (let p = packets.length - 1; p >= 0; p--) {
        if (byte >= packets[p]!.start) { bytePacket = p; break }
      }
      // The cursor packet (what paintedSamples uses).
      let cursorLocal = 0
      for (let k = scope.packetStepIndex.length - 1; k >= 0; k--) {
        if (i >= scope.packetStepIndex[k]!) { cursorLocal = k; break }
      }
      const cursorPacket = scope.segment.packetStart + cursorLocal
      const ahead = bytePacket - cursorPacket
      if (ahead > 0) { diverge++; maxAhead = Math.max(maxAhead, ahead) }
      if (i % 53 === 0 || (ahead > 0 && i < 700)) {
        console.log(`step ${i}: bytePacket=${bytePacket} cursorPacket=${cursorPacket} ahead=${ahead} type=${step.type} byte=${byte.toFixed(0)} pkt${cursorPacket}=[${packets[cursorPacket]?.start}-${packets[cursorPacket]?.end}]`)
      }
    }
    console.log(`TOTAL: ${scope.steps.length} steps, ${diverge} ahead, max ahead ${maxAhead}`)
  })
})
