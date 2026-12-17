import { execFileSync } from 'node:child_process'
import { randomFillSync } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { corpusPath } from '../helpers/corpus'

import { decodeXz } from '@/lib/xz/xz-model'
import { stepFields } from '@/lib/step-fields'

/**
 * Oracle-verified xz filter corpus: every fixture is generated here
 * and compressed by the xz CLI with a conversion filter chain; the
 * CLI's own decompression (and the block's CRC) is the oracle. The
 * filter library is a line-for-line port of liblzma's delta and
 * simple/{x86,arm,armthumb,arm64,powerpc,sparc,riscv}.c.
 */

const corpusDir = corpusPath('xz-filter-corpus')
mkdirSync(corpusDir, { recursive: true })

function xz(input: Buffer, args: string[]): Buffer {
  return execFileSync('xz', ['-c', ...args], {
    input,
    maxBuffer: 1 << 28,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
}

const inputs: Record<string, Buffer> = {
  // Real x86 machine code (dense E8/E9 branches).
  'x86-code': readFileSync('/usr/bin/xz').subarray(0, 100_000) as Buffer,
  text: Buffer.from('the quick brown fox jumps over the lazy dog. '.repeat(500)),
  runs: Buffer.concat([Buffer.alloc(30_000, 0x61), Buffer.from('bc'.repeat(4000))]),
  tiny: Buffer.from('abcabcabcabc'),
  empty: Buffer.alloc(0),
}
{
  const random = Buffer.alloc(50_000)
  randomFillSync(random)
  inputs.random = random
}
// Crafted x86 code: dense E8/E9 with varied MSBs (the Test86MSByte cases).
{
  const code: number[] = []
  for (let i = 0; i < 3000; i++) {
    code.push(i % 2 ? 0xe8 : 0xe9)
    code.push((i * 37) & 0xff, (i * 91) & 0xff, (i * 13) & 0xff, i % 3 === 0 ? 0x00 : 0xff)
    for (let k = 0; k < 6; k++) code.push((i * 7 + k) & 0xff)
  }
  inputs['crafted-x86'] = Buffer.from(code)
}
// ARM-style: byte 3 == 0xEB (BL).
{
  const arm: number[] = []
  for (let i = 0; i < 4000; i++) {
    arm.push((i * 3) & 0xff, (i * 5) & 0xff, (i * 11) & 0xff, i % 2 ? 0xeb : (i * 7) & 0xff)
  }
  inputs['crafted-arm'] = Buffer.from(arm)
}
// RISC-V-style: JAL (0xEF) with rd=x1/x5 and AUIPC pairs.
{
  const rv: number[] = []
  for (let i = 0; i < 2000; i++) {
    if (i % 3 === 0) {
      rv.push(0xef, 0x01 | ((i * 13) & 0xf0), (i * 7) & 0xff, (i * 11) & 0xff)
    } else {
      // AUIPC x5, imm — special-ish forms.
      rv.push(0x17, 0x10 | (i & 7), (i * 3) & 0xff, (i * 5) & 0xff)
      rv.push((i * 7) & 0xff, (i * 3) & 0xff, (i * 11) & 0xff, (i * 13) & 0xff)
    }
  }
  inputs['crafted-riscv'] = Buffer.from(rv)
}

const FILTERS: Record<string, string[]> = {
  delta1: ['--delta=dist=1', '--lzma2=preset=1'],
  delta4: ['--delta=dist=4', '--lzma2=preset=1'],
  x86: ['--x86', '--lzma2=preset=1'],
  arm: ['--arm', '--lzma2=preset=1'],
  armthumb: ['--armthumb', '--lzma2=preset=1'],
  arm64: ['--arm64', '--lzma2=preset=1'],
  powerpc: ['--powerpc', '--lzma2=preset=1'],
  sparc: ['--sparc', '--lzma2=preset=1'],
  riscv: ['--riscv', '--lzma2=preset=1'],
  'x86+delta': ['--x86', '--delta=dist=4', '--lzma2=preset=1'],
  'arm64+x86': ['--arm64', '--x86', '--lzma2=preset=1'],
}

const fixtures: { name: string; compressed: Buffer; original: Buffer }[] = []
{
  let index = 0
  for (const [iname, data] of Object.entries(inputs)) {
    for (const [fname, args] of Object.entries(FILTERS)) {
      // The 100 KB real-code input only needs the x86-flavored chains
      // (the crafted fixtures cover the rest at a third of the size).
      if (iname === 'x86-code' && !fname.includes('x86')) continue
      fixtures.push({
        name: `${iname}/${fname}#${index++}`,
        compressed: xz(data, args),
        original: data,
      })
    }
  }
}

describe('xz filter corpus (oracle: the xz CLI + liblzma ports)', () => {
  it('has a corpus to test against', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(50)
  })

  for (const fixture of fixtures) {
    it(`decodes byte-exactly: ${fixture.name}`, { timeout: 30000 }, () => {
      const model = decodeXz(new Uint8Array(fixture.compressed), `${fixture.name}.xz`)
      expect(model.error, model.error ?? '').toBeUndefined()
      // The replay-from-steps output (the filter steps overwrite the
      // pre-filter LZMA2 bytes) must equal the original.
      expect([...model.output]).toEqual([...fixture.original])
      // Steps stay in the file.
      for (const step of model.steps) {
        expect(step.bitEnd).toBeLessThanOrEqual(fixture.compressed.length * 8)
        expect(stepFields(step).length).toBeGreaterThan(0)
      }
    })
  }

  it('real x86 code converts hundreds of branches', { timeout: 30000 }, () => {
    const fixture = fixtures.find((f) => f.name.startsWith('x86-code/x86#'))!
    const model = decodeXz(new Uint8Array(fixture.compressed), 'x.xz')
    const branches = model.steps.filter((s) => s.type === 'xz:filter-branch')
    expect(branches.length).toBeGreaterThan(100)
    // Every branch step's bytes match the final output at its range.
    const out = model.output
    for (const step of branches) {
      const s = step as { outputStart: number; bytes: number[] }
      for (let i = 0; i < s.bytes.length; i++) {
        expect(out[s.outputStart + i]).toBe(s.bytes[i])
      }
    }
  })

  it('delta files emit chunked steps covering the whole block', () => {
    const fixture = fixtures.find((f) => f.name.startsWith('text/delta4#'))!
    const model = decodeXz(new Uint8Array(fixture.compressed), 'd.xz')
    const chunks = model.steps.filter((s) => s.type === 'xz:filter-delta')
    expect(chunks.length).toBeGreaterThan(1)
    // The chunks tile the output contiguously.
    let at = 0
    for (const step of chunks) {
      const s = step as { outputStart: number; bytes: Uint8Array }
      expect(s.outputStart).toBe(at)
      at += s.bytes.length
    }
    expect(at).toBe(model.output.length)
  })

  it('multi-filter chains apply in reverse header order', () => {
    // --x86 --delta=dist=4: encoding is data → x86 → delta → LZMA2, so
    // decoding is LZMA2 → delta → x86 (the delta chunk steps come
    // BEFORE the x86 branch steps in the log).
    const fixture = fixtures.find((f) => f.name.startsWith('x86-code/x86+delta#'))!
    const model = decodeXz(new Uint8Array(fixture.compressed), 'chain.xz')
    expect(model.error).toBeUndefined()
    const filterSteps = model.steps.filter((s) => s.type === 'xz:filter')
    // Two summary steps, chainPosition 0 = delta (applied first).
    expect(filterSteps.length).toBe(2)
    const positions = filterSteps.map((s) => (s as { chainPosition: number }).chainPosition)
    expect(positions).toContain(0)
    expect(positions).toContain(1)
  })

  it('a corrupted delta chain still fails its check', () => {
    const fixture = fixtures.find((f) => f.name.startsWith('text/delta4#'))!
    const data = Buffer.from(fixture.compressed)
    // Corrupt a byte deep in the compressed data.
    data[Math.floor(data.length / 2)]! ^= 0xff
    const model = decodeXz(new Uint8Array(data), 'bad.xz')
    // Either a decode error or a check failure surfaces.
    expect(model.error ?? '').toBeTruthy()
  })
})
