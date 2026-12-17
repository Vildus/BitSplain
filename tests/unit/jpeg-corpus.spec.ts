import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corpusPath } from '../helpers/corpus'

import { decodeJpeg, openJpegScan } from '@/lib/jpeg/jpeg-model'
import { stepFields } from '@/lib/step-fields'

/**
 * Oracle-verified corpus: JPEGs written by PIL (libjpeg-turbo) at
 * various qualities, subsampling modes and shapes — every one decoded
 * RGB-byte-exact against PIL's own decode (libjpeg-turbo's islow IDCT,
 * fancy upsampling and color conversion, ported bit-for-bit).
 */

const corpusDir = corpusPath('jpeg-corpus')

interface Fixture {
  name: string
  /** Python snippet writing the file. */
  make: string
}

const gradient = (w: number, h: number, mode: string) => `
img = Image.new('${mode}', (${w}, ${h}))
px = img.load()
for y in range(${h}):
    for x in range(${w}):
        if '${mode}' == 'L':
            px[x, y] = (x * 6 + y * 13) % 256
        else:
            px[x, y] = ((x * 4) % 256, (y * 5) % 256, ((x * y) // 8) % 256)
`

const fixtures: Fixture[] = [
  { name: 'q95', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=95)` },
  { name: 'q85', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=85)` },
  { name: 'q50', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=50)` },
  { name: 'q10', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=10)` },
  { name: 'q1', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=1)` },
  { name: 'q100', make: `${gradient(48, 32, 'RGB')}img.save(out, quality=100)` },
  { name: 'sub-420', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=85, subsampling=2)` },
  { name: 'sub-422', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=85, subsampling=1)` },
  { name: 'sub-444', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=85, subsampling=0)` },
  { name: 'gray', make: `${gradient(40, 30, 'L')}img.save(out, quality=85)` },
  { name: 'gray-q30', make: `${gradient(33, 17, 'L')}img.save(out, quality=30)` },
  { name: 'odd-33x21', make: `${gradient(33, 21, 'RGB')}img.save(out, quality=85, subsampling=2)` },
  { name: 'odd-17x9', make: `${gradient(17, 9, 'RGB')}img.save(out, quality=85, subsampling=0)` },
  { name: 'tiny-8x8', make: `${gradient(8, 8, 'RGB')}img.save(out, quality=85)` },
  { name: 'wide-129x3', make: `${gradient(129, 3, 'RGB')}img.save(out, quality=85, subsampling=2)` },
  { name: 'restart', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=85, restart_marker_blocks=2)` },
  { name: 'restart-gray', make: `${gradient(40, 30, 'L')}img.save(out, quality=85, restart_marker_blocks=1)` },
  { name: 'optimize', make: `${gradient(64, 48, 'RGB')}img.save(out, quality=85, optimize=True)` },
  {
    name: 'big',
    make: `${gradient(200, 150, 'RGB')}img.save(out, quality=75, subsampling=2)`,
  },
  { name: 'solid', make: `img = Image.new('RGB', (24, 18), (200, 50, 30)); img.save(out, quality=95)` },
  { name: 'noise', make: `
import random
random.seed(42)
img = Image.new('RGB', (48, 48))
px = img.load()
for y in range(48):
    for x in range(48):
        px[x, y] = (random.randrange(256), random.randrange(256), random.randrange(256))
img.save(out, quality=90, subsampling=0)` },
]

interface Loaded {
  name: string
  path: string
  bytes: Uint8Array
}

const loaded: Loaded[] = []

{
  mkdirSync(corpusDir, { recursive: true })
  for (const fixture of fixtures) {
    const path = join(corpusDir, `${fixture.name}.jpg`)
    execFileSync(
      'python3',
      [
        '-c',
        `from PIL import Image
out = '${path}'
${fixture.make}`,
      ],
      { stdio: 'pipe', maxBuffer: 1 << 26 },
    )
    loaded.push({ name: fixture.name, path, bytes: new Uint8Array(readFileSync(path)) })
  }
}

/** PIL's RGB bytes for a fixture. */
function pilRgb(path: string): Buffer {
  return execFileSync(
    'python3',
    ['-c', `from PIL import Image\nimport sys\nim = Image.open('${path}').convert('RGB')\nsys.stdout.buffer.write(im.tobytes())`],
    { maxBuffer: 1 << 28 },
  )
}

describe('JPEG PIL oracle', () => {
  it('has fixtures', () => {
    expect(loaded.length).toBeGreaterThanOrEqual(20)
  })

  for (const fixture of loaded) {
    it(`decodes ${fixture.name} RGB-byte-exact vs PIL`, () => {
      const model = decodeJpeg(fixture.bytes, `${fixture.name}.jpg`)
      expect(model.error, `${fixture.name} container`).toBeUndefined()
      const scan = openJpegScan(fixture.bytes, model, 0)
      expect(scan, `${fixture.name} scan`).not.toBeNull()
      expect(scan!.truncated, `${fixture.name} truncated`).toBe(false)
      expect(model.pixels, `${fixture.name} pixels`).not.toBeNull()

      const pil = pilRgb(fixture.path)
      const px = model.pixels!
      const pixelCount = pil.length / 3
      expect(px.length, `${fixture.name} size`).toBe(pixelCount * 4)
      for (let p = 0; p < pixelCount; p++) {
        for (let c = 0; c < 3; c++) {
          if (px[p * 4 + c] !== pil[p * 3 + c]) {
            throw new Error(
              `${fixture.name}: pixel ${p} channel ${c}: ours ${px[p * 4 + c]} != PIL ${pil[p * 3 + c]}`,
            )
          }
        }
      }
    })
  }

  it('a truncated file decodes the top portion (the classic half-image)', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'big.jpg')))
    // Cut the entropy stream roughly in half (after the SOS).
    let sos = -1
    for (let i = 0; i < bytes.length - 1; i++) {
      if (bytes[i] === 0xff && bytes[i + 1] === 0xda) {
        sos = i
        break
      }
    }
    const cut = Math.floor((sos + bytes.length) / 2)
    const truncated = bytes.subarray(0, cut)
    const model = decodeJpeg(truncated, 'truncated.jpg')
    expect(model.error).toBeUndefined()
    const scan = openJpegScan(truncated, model, 0)
    expect(scan).not.toBeNull()
    expect(scan!.truncated).toBe(true)
    // The top rows still decode close to PIL's full decode: compare the
    // first quarter's pixels within a small tolerance (zero-filled
    // coefficients approximate the real ones).
    const pil = pilRgb(join(corpusDir, 'big.jpg'))
    const px = model.pixels!
    const w = 200
    const rowsToCheck = Math.floor(scan!.mcuCount / 13 /* mcusPerRow */) * 16 - 16
    for (let y = 0; y < Math.max(1, rowsToCheck); y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x
        for (let c = 0; c < 3; c++) {
          if (Math.abs(px[p * 4 + c]! - pil[p * 3 + c]!) > 8) {
            throw new Error(`truncated: pixel ${p} channel ${c} differs by more than 8`)
          }
        }
      }
    }
  })

  it('decodes progressive JPEGs (SOF2)', () => {
    const path = join(corpusDir, 'progressive.jpg')
    execFileSync(
      'python3',
      [
        '-c',
        `from PIL import Image
img = Image.new('RGB', (32, 32))
px = img.load()
for y in range(32):
    for x in range(32):
        px[x, y] = (x * 8 % 256, y * 8 % 256, 128)
img.save('${path}', quality=85, progressive=True)`,
      ],
      { stdio: 'pipe' },
    )
    const bytes = new Uint8Array(readFileSync(path))
    const model = decodeJpeg(bytes, 'progressive.jpg')
    expect(model.error, model.error ?? '').toBeUndefined()
    expect(model.container.progressive).toBe(true)
    // Every scan opens, chains and produces pixels (checked more
    // thoroughly in the progressive corpus).
    for (let i = 0; i < model.container.scans.length; i++) {
      const scan = openJpegScan(bytes, model, i)
      expect(scan, `scan ${i}`).not.toBeNull()
    }
    expect(model.pixels).not.toBeNull()
  })

  it('reads 16-bit DQT values (Pq=1), pixel-exact with djpeg', () => {
    // T.81 A.1: the DQT precision is independent of the sample
    // precision. Craft a Pq=1 DQT carrying the same values, then let
    // djpeg be the oracle.
    const src = join(corpusDir, 'dqt16-src.ppm')
    execFileSync(
      'python3',
      [
        '-c',
        `from PIL import Image
img = Image.new('L', (32, 32))
px = img.load()
for y in range(32):
    for x in range(32):
        px[x, y] = (x * 8 + y * 4) % 256
img.save('${src}')`,
      ],
      { stdio: 'pipe' },
    )
    const base = join(corpusDir, 'dqt16-8bit.jpg')
    execFileSync('cjpeg', ['-quality', '60', '-outfile', base, src], { stdio: 'pipe' })
    const data = readFileSync(base)
    let at = 2
    while (at < data.length) {
      if (data[at] === 0xff && data[at + 1] === 0xdb) break
      at++
    }
    const segLen = (data[at + 2]! << 8) | data[at + 3]!
    const values = [...data.subarray(at + 5, at + 4 + segLen - 2)]
    // Re-encode the same table with Pq=1 (16-bit big-endian values).
    const payload = Buffer.alloc(1 + values.length * 2)
    payload[0] = 0x10 // Pq=1, Tq=0
    values.forEach((v, i) => {
      payload.writeUInt16BE(v, 1 + i * 2)
    })
    const seg = Buffer.concat([
      Buffer.from([0xff, 0xdb]),
      (() => {
        const len = Buffer.alloc(2)
        len.writeUInt16BE(payload.length + 2)
        return len
      })(),
      payload,
    ])
    const crafted = Buffer.concat([data.subarray(0, at), seg, data.subarray(at + 2 + segLen)])
    const path16 = join(corpusDir, 'dqt16.jpg')
    writeFileSync(path16, crafted)
    const oracle = join(corpusDir, 'dqt16.ppm')
    execFileSync('djpeg', ['-outfile', oracle, path16], { stdio: 'pipe' })
    const model = decodeJpeg(new Uint8Array(crafted), 'dqt16.jpg')
    expect(model.error).toBeUndefined()
    // The DQT values step reports the 16-bit encoding.
    const quant = model.steps.find((s) => s.type === 'jpeg:quant-table')
    expect(quant).toBeTruthy()
    openJpegScan(new Uint8Array(crafted), model, 0)
    // Compare against djpeg's grayscale PPM payload.
    const ppm = readFileSync(oracle)
    let nl = 0
    let dataStart = 0
    for (let i = 0; i < ppm.length; i++) {
      if (ppm[i] === 0x0a) {
        nl++
        if (nl === 3) {
          dataStart = i + 1
          break
        }
      }
    }
    const expected = ppm.subarray(dataStart)
    for (let i = 0; i < expected.length; i++) {
      expect(model.pixels![i * 4], `pixel ${i}`).toBe(expected[i])
    }
  })

  it('surfaces a missing restart marker as a desync step and keeps decoding', () => {
    // Take a DRI fixture and zero out one RST marker's 0xFF byte so the
    // decoder must resynchronize.
    const fixture = loaded.find((f) => f.name === 'restart')!
    const data = Buffer.from(fixture.bytes)
    // Find the first RST0 (FF D0) after the entropy data starts.
    const scan = decodeJpeg(new Uint8Array(data), 'rst.jpg').container.scans[0]!
    let at = scan.dataStart
    while (at < scan.endOffset - 1) {
      if (data[at] === 0xff && data[at + 1] === 0xd0) break
      at++
    }
    expect(at).toBeLessThan(scan.endOffset)
    data[at] = 0x00 // the marker becomes data; the reader resyncs
    const model = decodeJpeg(new Uint8Array(data), 'desync.jpg')
    expect(model.error).toBeUndefined()
    const scanModel = openJpegScan(new Uint8Array(data), model, 0)
    expect(scanModel).not.toBeNull()
    const missing = scanModel!.steps.filter((s) => s.type === 'jpeg:restart-missing')
    expect(missing.length).toBeGreaterThan(0)
    // The recovery steps explain themselves in the inspector.
    for (const step of missing) {
      expect(stepFields(step).some((r) => r.label === 'recovery')).toBe(true)
    }
    // The pixels still decode (the stream resynchronized).
    expect(model.pixels).not.toBeNull()
  })

  it('rejects non-JPEG data', () => {
    const model = decodeJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), 'x.jpg')
    // Truncated before any real content.
    expect(model.error).toBeTruthy()
  })

  it('the model rebuilds coefficients from the step log (single source of truth)', () => {
    const fixture = loaded.find((f) => f.name === 'sub-420')!
    const model = decodeJpeg(fixture.bytes, 'sub-420.jpg')
    openJpegScan(fixture.bytes, model, 0)
    // openJpegScan already verified the replay; here verify the DC
    // steps carry sane coefficient positions and values.
    const scan = model.scans.get(0)!
    const dcSteps = scan.steps.filter((s) => s.type === 'jpeg:dc')
    expect(dcSteps.length).toBeGreaterThan(30)
    for (const step of dcSteps) {
      if (step.type === 'jpeg:dc') {
        expect(step.coefficientAt).toBeGreaterThanOrEqual(0)
        expect(step.coefficientAt % 2).toBe(0)
      }
    }
  })
})
