import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { adler32 } from '@/lib/adler32'
import { decodeZlibSteps } from '@/lib/zlib/decode-zlib'
import { replayOutput } from '@/lib/model'

const enc = new TextEncoder()

function zlibRoundTrip(data: Uint8Array, level = 6): Uint8Array {
  return deflateSync(Buffer.from(data), { level })
}

describe('Adler-32', () => {
  it('matches known vectors', () => {
    expect(adler32(new Uint8Array(0))).toBe(0x00000001)
    expect(adler32(enc.encode('a')).toString(16).padStart(8, '0')).toBe('00620062')
    expect(adler32(enc.encode('abc')).toString(16).padStart(8, '0')).toBe('024d0127')
    expect(adler32(enc.encode('message digest')).toString(16).padStart(8, '0')).toBe('29750586')
    expect(adler32(enc.encode('abcdefghijklmnopqrstuvwxyz')).toString(16).padStart(8, '0')).toBe('90860b20')
  })

  it('handles inputs beyond the 5552-byte block boundary', () => {
    const data = new Uint8Array(20000).fill(0x61)
    // Cross-check against node's zlib: the last 4 bytes of a zlib stream
    // are the Adler-32 of its content.
    const z = zlibRoundTrip(data)
    const stored =
      ((z[z.length - 4]! << 24) | (z[z.length - 3]! << 16) | (z[z.length - 2]! << 8) | z[z.length - 1]!) >>> 0
    expect(adler32(data)).toBe(stored)
  })
})

describe('zlib stream decoding (node:zlib as oracle)', () => {
  it('round-trips and verifies the Adler-32', () => {
    const data = enc.encode('zlib is deflate plus a two-byte header and an Adler-32 trailer. '.repeat(20))
    const z = zlibRoundTrip(data, 9)
    const steps = [...decodeZlibSteps(z)]
    const output = replayOutput(z, steps)

    expect([...output]).toEqual([...data])
    expect(steps.some((s) => s.type === 'zlib:header-field')).toBe(true)
    const adler = steps.find((s) => s.type === 'zlib:adler-check')
    expect(adler && adler.type === 'zlib:adler-check' ? adler.ok : false).toBe(true)
    expect(steps.find((s) => s.type === 'decode:error')).toBeUndefined()
    // The DEFLATE machinery is intact underneath.
    expect(steps.some((s) => s.type === 'deflate:token:literal')).toBe(true)
  })

  it('round-trips empty input', () => {
    const z = zlibRoundTrip(new Uint8Array(0))
    const steps = [...decodeZlibSteps(z)]
    expect(replayOutput(z, steps).length).toBe(0)
  })

  it('rejects a corrupted Adler-32 but keeps the data', () => {
    const data = enc.encode('corrupt the checksum')
    const z = Uint8Array.from(zlibRoundTrip(data))
    z[z.length - 1]! ^= 0xff
    const steps = [...decodeZlibSteps(z)]
    const adler = steps.find((s) => s.type === 'zlib:adler-check')
    expect(adler && adler.type === 'zlib:adler-check' ? adler.ok : true).toBe(false)
    expect([...replayOutput(z, steps)]).toEqual([...data])
  })

  it('rejects a bad FCHECK', () => {
    const z = Uint8Array.from(zlibRoundTrip(enc.encode('x')))
    z[1]! ^= 0x01 // break the header check bits
    const steps = [...decodeZlibSteps(z)]
    expect(steps.find((s) => s.type === 'decode:error')?.type === 'decode:error').toBe(true)
  })

  it('rejects FDICT streams', () => {
    // Hand-set FDICT bit (and fix FCHECK: (CMF*256+FLG) % 31 == 0).
    const cmf = 0x78
    for (let flg = 0; flg < 256; flg++) {
      if ((flg & 0x20) && (cmf * 256 + flg) % 31 === 0) {
        const z = Uint8Array.from([cmf, flg, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06])
        const steps = [...decodeZlibSteps(z)]
        const error = steps.find((s) => s.type === 'decode:error')
        expect(error && error.type === 'decode:error' ? error.message : '').toMatch(/FDICT/)
        return
      }
    }
    throw new Error('no valid FDICT header found')
  })

  it('fuzz: randomized inputs across levels round-trip', () => {
    let seed = 4242
    for (let round = 0; round < 20; round++) {
      seed = (seed * 48271) % 2147483647
      const length = seed % 5000
      const data = new Uint8Array(length)
      const kind = seed % 3
      for (let i = 0; i < length; i++) {
        data[i] =
          kind === 0 ? (seed + i * 31) & 0xff : kind === 1 ? 65 + ((seed + i) % 26) : i % 8 === 0 ? 0 : 0xff
      }
      const level = [1, 6, 9][round % 3]!
      const z = zlibRoundTrip(data, level)
      const steps = [...decodeZlibSteps(z)]
      expect([...replayOutput(z, steps)], `round ${round}`).toEqual([...data])
      expect(steps.find((s) => s.type === 'decode:error'), `round ${round}`).toBeUndefined()
    }
  })
})
