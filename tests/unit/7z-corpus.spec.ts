import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corpusPath } from '../helpers/corpus'

import { decodeSevenz, openSevenzFolder } from '@/lib/7z/7z-model'
import { replayOutput } from '@/lib/model'

/**
 * Oracle-verified corpus: archives created by the reference 7-Zip CLI,
 * contents verified byte-exactly through py7zr (a fully independent
 * implementation), plus rejection cases.
 */

const corpusDir = corpusPath('7z-corpus')

interface Fixture {
  name: string
  /** CLI arguments used to create it. */
  args: string[]
  /** Source files added (name → bytes). */
  sources: Record<string, Buffer>
}

const textFile = Buffer.from(
  'Hello 7z world, hello 7z world, hello.\nThe quick brown fox jumps over the lazy dog.\n',
)
const randomFile = Buffer.from(
  Array.from({ length: 2000 }, (_, i) => (i * 1103515245 + 12345) & 0xff),
)
const runsFile = Buffer.from('x'.repeat(3000))
const bigText = Buffer.from(
  Array.from({ length: 60000 }, (_, i) => `line ${i} of the big text file\n`).join(''),
)
const emptyFile = Buffer.alloc(0)

/** Real x86 machine code — dense call/jump targets for the BCJ filters. */
const x86CodeFile = Buffer.from(readFileSync('/usr/bin/xz').subarray(0, 30_000))

const fixtures: Fixture[] = [
  {
    name: 'lzma-solid',
    args: ['-bd', '-ms=on', '-m0=lzma'],
    sources: { 'src/a.txt': textFile, 'src/b.bin': randomFile, 'src/c.txt': runsFile },
  },
  {
    name: 'lzma-nonsolid',
    args: ['-bd', '-ms=off', '-m0=lzma'],
    sources: { 'src/a.txt': textFile, 'src/b.bin': randomFile, 'src/c.txt': runsFile },
  },
  {
    name: 'lzma2-solid',
    args: ['-bd', '-ms=on', '-m0=lzma2'],
    sources: { 'src/a.txt': textFile, 'src/b.bin': randomFile, 'src/c.txt': runsFile },
  },
  {
    name: 'lzma2-nonsolid',
    args: ['-bd', '-ms=off', '-m0=lzma2'],
    sources: { 'src/a.txt': textFile, 'src/b.bin': randomFile, 'src/c.txt': runsFile },
  },
  {
    name: 'copy',
    args: ['-bd', '-mx=0'],
    sources: { 'src/a.txt': textFile, 'src/b.bin': randomFile },
  },
  {
    name: 'lzma2-big',
    args: ['-bd', '-m0=lzma2'],
    sources: { 'src/big.txt': bigText, 'src/b.bin': randomFile },
  },
  {
    name: 'empty-file',
    args: ['-bd', '-m0=lzma'],
    sources: { 'src/empty.txt': emptyFile, 'src/a.txt': textFile },
  },
  {
    name: 'default-settings',
    args: ['-bd'],
    sources: { 'src/a.txt': textFile, 'src/b.bin': randomFile, 'src/c.txt': runsFile },
  },
  // ---- conversion filter chains (the liblzma Bra/Delta ports) ----
  {
    name: 'delta4-lzma2',
    args: ['-bd', '-m0=Delta:4', '-m1=LZMA2'],
    sources: { 'src/a.txt': textFile, 'src/b.bin': randomFile },
  },
  {
    name: 'delta1-lzma2',
    args: ['-bd', '-m0=Delta:1', '-m1=LZMA2'],
    sources: { 'src/a.txt': textFile },
  },
  {
    name: 'bcj-lzma2',
    args: ['-bd', '-m0=BCJ', '-m1=LZMA2'],
    sources: { 'src/code.bin': x86CodeFile, 'src/a.txt': textFile },
  },
  {
    name: 'bcj-lzma',
    args: ['-bd', '-m0=BCJ', '-m1=LZMA'],
    sources: { 'src/code.bin': x86CodeFile },
  },
  {
    name: 'delta-bcj-lzma2',
    args: ['-bd', '-m0=Delta:4', '-m1=BCJ', '-m2=LZMA2'],
    sources: { 'src/code.bin': x86CodeFile },
  },
  {
    name: 'bcj-arm64',
    args: ['-bd', '-m0=ARM64', '-m1=LZMA2'],
    sources: { 'src/code.bin': x86CodeFile },
  },
  {
    name: 'bcj-arm',
    args: ['-bd', '-m0=ARM', '-m1=LZMA2'],
    sources: { 'src/code.bin': x86CodeFile },
  },
  {
    name: 'bcj-armthumb',
    args: ['-bd', '-m0=ARMT', '-m1=LZMA2'],
    sources: { 'src/code.bin': x86CodeFile },
  },
  {
    name: 'bcj-ppc',
    args: ['-bd', '-m0=PPC', '-m1=LZMA2'],
    sources: { 'src/code.bin': x86CodeFile },
  },
  {
    name: 'bcj-sparc',
    args: ['-bd', '-m0=SPARC', '-m1=LZMA2'],
    sources: { 'src/code.bin': x86CodeFile },
  },
  {
    name: 'bcj-riscv',
    args: ['-bd', '-m0=RISCV', '-m1=LZMA2'],
    sources: { 'src/code.bin': x86CodeFile },
  },
]

interface Loaded {
  name: string
  bytes: Uint8Array
  sources: Record<string, Buffer>
}

const loaded: Loaded[] = []

{
  mkdirSync(join(corpusDir, 'src'), { recursive: true })
  for (const fixture of fixtures) {
    // Fresh source tree per fixture.
    for (const [name, data] of Object.entries(fixture.sources)) {
      const path = join(corpusDir, name)
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, data)
    }
    execFileSync('7z', ['a', ...fixture.args, join(corpusDir, `${fixture.name}.7z`), 'src'], {
      cwd: corpusDir,
      stdio: 'pipe',
      maxBuffer: 1 << 26,
    })
    loaded.push({
      name: fixture.name,
      bytes: new Uint8Array(readFileSync(join(corpusDir, `${fixture.name}.7z`))),
      sources: fixture.sources,
    })
  }
}

/** Read every file out of an archive with the 7z CLI → JSON. */
function cliContents(archivePath: string): Record<string, string> {
  // The corpus packs under src/ — list and extract each.
  const listed = execFileSync('7z', ['l', '-slt', archivePath], { stdio: 'pipe', maxBuffer: 1 << 26 })
    .toString()
  const out: Record<string, string> = {}
  const re = /Path = (.+)/g
  const paths: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(listed))) {
    if (!m[1]!.endsWith('.7z')) paths.push(m[1]!)
  }
  for (const p of paths.slice(1)) {
    // Skip the archive's own path line (first Path = the archive).
    const data = execFileSync('7z', ['e', '-so', archivePath, p], { stdio: 'pipe', maxBuffer: 1 << 26 })
    out[p] = data.toString('base64')
  }
  return out
}

/** Read every file out of an archive with py7zr → JSON. */
function py7zrContents(archivePath: string): Record<string, string> {
  const script = `
import py7zr, json, base64, tempfile, os
out = {}
with py7zr.SevenZipFile('${archivePath}') as z:
    names = z.getnames()
    with tempfile.TemporaryDirectory() as tmp:
        z.extractall(path=tmp)
        for root, _, files in os.walk(tmp):
            for f in files:
                full = os.path.join(root, f)
                rel = os.path.relpath(full, tmp).replace(os.sep, '/')
                with open(full, 'rb') as fh:
                    out[rel] = base64.b64encode(fh.read()).decode()
    void = names
print(json.dumps(out))
`
  return JSON.parse(execFileSync('python3', ['-c', script], { maxBuffer: 1 << 26 }).toString())
}

describe('7z CLI + py7zr oracle', () => {
  it('has fixtures', () => {
    expect(loaded.length).toBeGreaterThanOrEqual(8)
  })

  for (const fixture of loaded) {
    it(`decodes ${fixture.name} byte-exactly with every CRC verified`, () => {
      const archivePath = join(corpusDir, `${fixture.name}.7z`)
      // py7zr (the second oracle) doesn't know the short ARM64 (0x0a)
      // and RISCV (0x0b) method IDs this 7-Zip writes — the CLI extract
      // + folder CRCs remain the oracle for those two.
      const py = fixture.name === 'bcj-arm64' || fixture.name === 'bcj-riscv'
        ? cliContents(archivePath)
        : py7zrContents(archivePath)

      const model = decodeSevenz(fixture.bytes, `${fixture.name}.7z`)
      expect(model.error, `${fixture.name} container`).toBeUndefined()

      // Every non-empty file must come out byte-exact. Decode ALL folders.
      const streams = model.info.streams!
      const outputs = new Map<number, Uint8Array>()
      for (let f = 0; f < streams.folders.length; f++) {
        const folder = openSevenzFolder(fixture.bytes, model, f)
        expect(folder, `${fixture.name} folder ${f}`).not.toBeNull()
        if (!folder) continue
        expect(folder.crcOk, `${fixture.name} folder ${f} CRC`).toBe(true)
        // The output rebuilds from the folder's own step log.
        const replayed = replayOutput(fixture.bytes, folder.steps)
        expect([...replayed], `${fixture.name} folder ${f} replay`).toEqual([...folder.output])
        outputs.set(f, folder.output)
      }

      for (const [name, b64] of Object.entries(py)) {
        const expected = Buffer.from(b64, 'base64')
        const entry = model.info.files.find((file) => file.name === name)
        expect(entry, `${fixture.name}: ${name} in the file table`).toBeDefined()
        if (!entry || entry.folderIndex === null) continue
        const output = outputs.get(entry.folderIndex)!
        const actual = output.subarray(entry.outputStart!, entry.outputStart! + entry.size!)
        expect([...actual], `${fixture.name}: ${name} content`).toEqual([...expected])
        if (entry.crc !== null) {
          expect(entry.crc, `${fixture.name}: ${name} CRC stored`).toBe(
            expected.length > 0 ? require_crc32(expected) : 0,
          )
        }
      }
    })
  }

  it('the file table matches the archive (names, dirs, empty files)', () => {
    const model = decodeSevenz(
      new Uint8Array(readFileSync(join(corpusDir, 'empty-file.7z'))),
      'e.7z',
    )
    expect(model.error).toBeUndefined()
    const names = model.info.files.map((f) => ({ name: f.name, empty: f.isEmptyStream }))
    expect(names).toContainEqual({ name: 'src', empty: true })
    expect(names).toContainEqual({ name: 'src/empty.txt', empty: true })
    expect(names).toContainEqual({ name: 'src/a.txt', empty: false })
  })

  it('decodes a hand-crafted BCJ blob (dense E8 branches)', () => {
    // Compress an x86-ish blob with BCJ + LZMA — dense false-positive
    // candidates exercise the prev-mask state.
    const srcPath = join(corpusDir, 'bcj.bin')
    const blob = Buffer.from(
      Array.from({ length: 500 }, (_, i) => (i % 7 === 0 ? 0xe8 : i % 251)),
    )
    writeFileSync(srcPath, blob)
    execFileSync(
      '7z',
      ['a', '-bd', '-m0=BCJ', '-m1=lzma', join(corpusDir, 'bcj.7z'), srcPath],
      { stdio: 'pipe' },
    )
    const model = decodeSevenz(new Uint8Array(readFileSync(join(corpusDir, 'bcj.7z'))), 'bcj.7z')
    const folder = openSevenzFolder(new Uint8Array(readFileSync(join(corpusDir, 'bcj.7z'))), model, 0)
    expect(folder).not.toBeNull()
    // The decoded file matches what the CLI extracts.
    const cli = execFileSync('7z', ['e', '-so', join(corpusDir, 'bcj.7z')], {
      stdio: 'pipe',
      maxBuffer: 1 << 24,
    })
    expect(Buffer.from(folder!.output).equals(cli)).toBe(true)
  })

  it('rejects an encrypted archive', () => {
    const srcPath = join(corpusDir, 'src/a.txt')
    writeFileSync(srcPath, textFile)
    execFileSync(
      '7z',
      ['a', '-bd', '-psecret', join(corpusDir, 'encrypted.7z'), srcPath],
      { stdio: 'pipe' },
    )
    const model = decodeSevenz(new Uint8Array(readFileSync(join(corpusDir, 'encrypted.7z'))), 'enc.7z')
    let failed = model.error ?? ''
    if (!failed) {
      try {
        openSevenzFolder(new Uint8Array(readFileSync(join(corpusDir, 'encrypted.7z'))), model, 0)
      } catch (error) {
        failed = error instanceof Error ? error.message : String(error)
      }
    }
    expect(failed).toMatch(/AES|encrypted|not supported/i)
  })

  it('rejects a corrupted archive (bad folder CRC)', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'lzma-solid.7z')))
    // Corrupt a data byte (past the 32-byte signature header, before the
    // end header) — the folder CRC must catch it.
    const endHeader = bytes.length - 200
    const corrupt = new Uint8Array(bytes)
    corrupt[Math.floor((32 + endHeader) / 2)]! ^= 0xff
    const model = decodeSevenz(corrupt, 'corrupt.7z')
    let failed = model.error ?? ''
    if (!failed) {
      try {
        const folder = openSevenzFolder(corrupt, model, 0)
        failed = folder?.crcOk ? '' : 'crc mismatch'
      } catch (error) {
        failed = error instanceof Error ? error.message : String(error)
      }
    }
    expect(failed).toBeTruthy()
  })

  it('rejects truncation', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'lzma-solid.7z')))
    const truncated = bytes.subarray(0, Math.floor(bytes.length / 2))
    const model = decodeSevenz(truncated, 'truncated.7z')
    expect(model.error).toBeTruthy()
  })
})

/** CRC-32 of a buffer (the reflected gzip variant 7z also uses). */
function require_crc32(data: Buffer): number {
  // Local table-free implementation (the app's crc32 module is browser-
  // shaped; here we just need the value).
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    c ^= data[i]!
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  return (c ^ 0xffffffff) >>> 0
}
