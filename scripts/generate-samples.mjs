/**
 * Generates the built-in sample files into `public/samples/` — real
 * files with real extensions for every supported format family,
 * served as static assets and fetched over HTTP when a sample is
 * selected. The generators are the reference tools themselves: node
 * zlib, Python zipfile/PIL, the zstd/xz/bzip2/lz4/flac/7z CLIs,
 * cwebp/anim_dump, ffmpeg/libopus/libmp3lame, and hand-crafted
 * containers where the shape matters (streamed ZIP, full gzip header).
 *
 * `src/samples.ts` is the registry: id → file name plus the picker
 * metadata (group, title, description, tags). This script cross-checks
 * both sides — every generated id must be registered and every
 * registered id must be generated.
 *
 * Freeze policy: the committed bytes are CANONICAL. This script only
 * ever creates MISSING files (a new sample id, a fresh clone) — it
 * never overwrites an existing byte. The generators are the reference
 * implementations themselves, so their output tracks the local
 * node/zlib/7z/xz/ffmpeg versions; freezing keeps every machine
 * running the exact same fixtures regardless of toolchain. Re-pin
 * everything deliberately with `npm run samples -- --force`.
 *
 * (Per-machine determinism still holds when re-pinning: timestamps
 * are pinned, the Ogg serial is normalized, the x86-code input is a
 * committed fixture — two consecutive --force runs on one machine
 * produce identical bytes.)
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { crc32, deflateRawSync, gzipSync, constants as zlibConstants, brotliCompressSync } from 'node:zlib'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
/** Scratch space for the generators (gitignored, machine-local). */
const work = join(here, '..', '.corpus', 'samples-work')
mkdirSync(work, { recursive: true })

/** Re-pin committed files instead of only creating missing ones. */
const force = process.argv.includes('--force')
/** Produce a committed intermediate only when missing (or --force). */
const ensureTmp = (path, produce) => {
  if (force || !existsSync(path)) produce()
}

// Real x86-64 machine code for the BCJ samples: a committed snapshot of
// the first 40 000 bytes of an /usr/bin/xz build (a position-independent
// ELF whose call/jump density is what BCJ conversion needs). Reading the
// live binary instead made these samples churn on every system update
// of xz — a fixture keeps regeneration byte-stable.
const X86_CODE = readFileSync(join(here, 'fixtures', 'x86-code.bin'))

const STORED_TEXT = `DEFLATE: stored blocks (BTYPE=00) are the escape hatch of the format.
When data is incompressible, DEFLATE simply says "here are the next N bytes, verbatim".
LEN and NLEN guard against corruption: NLEN must be the one's complement of LEN.
`

const FIXED_TEXT = `This sample was compressed with zlib's Z_FIXED strategy, which forces the
compressor to emit BTYPE=01 blocks. The literal/length and distance Huffman
tables are the fixed, pre-agreed codes from RFC 1951 section 3.2.6 — no table
data appears in the compressed stream at all. aaa bbb ccc aaa bbb ccc aaa.
`

const DYNAMIC_TEXT = `Dynamic Huffman blocks (BTYPE=10) are where DEFLATE earns its keep.
The compressor measures the actual symbol frequencies of the data, then writes
a bespoke Huffman code for this very block. The code lengths themselves are
compressed with yet another Huffman code — the 19-symbol code-length alphabet —
using repeat operators 16, 17 and 18 to run-length-encode the lengths.
The lazy ocean softly sleeps, the lazy ocean softly sleeps, the lazy ocean
softly sleeps. Compression repeats, repeats, repeats, repeats, repeats.
`

const MEMBER_ONE = `The first member of this file says: hello from member one.
gzip files may contain any number of members, simply concatenated.
`
const MEMBER_TWO = `And this is the second member! Each member has its own header,
its own DEFLATE stream, and its own CRC-32 + ISIZE trailer.
`

function makeGz(data, options = {}) {
  return gzipSync(Buffer.from(data, 'utf8'), options)
}

/** Header with every optional field set, spliced onto a normal gzip body. */
function makeFullHeaderGz(data) {
  const standard = makeGz(data)
  const body = standard.subarray(10)

  const headerBytes = []
  const push = (...bs) => headerBytes.push(...bs)
  push(0x1f, 0x8b) // magic
  push(0x08) // CM = deflate
  push(0x1f) // FLG = FTEXT|FHCRC|FEXTRA|FNAME|FCOMMENT
  // MTIME: 2024-11-13T00:00:00Z
  const mtime = 1731456000
  push(mtime & 0xff, (mtime >> 8) & 0xff, (mtime >> 16) & 0xff, (mtime >> 24) & 0xff)
  push(0x00) // XFL
  push(0x03) // OS = Unix
  // FEXTRA: subfield "BC" (fake BCJ2-ish), 4 data bytes
  push(0x06, 0x00, 0x42, 0x43, 0x02, 0x00, 0x11, 0x00)
  // FNAME
  for (const ch of Buffer.from('original-filename.txt', 'utf8')) push(ch)
  push(0x00)
  // FCOMMENT
  for (const ch of Buffer.from('generated by scripts/generate-samples.mjs', 'utf8')) push(ch)
  push(0x00)
  // FHCRC: CRC-16 of everything so far
  const crc16 = crc32(Buffer.from(headerBytes)) & 0xffff
  push(crc16 & 0xff, (crc16 >> 8) & 0xff)

  return Buffer.concat([Buffer.from(headerBytes), body])
}

/**
 * Hand-crafted zip with one DEFLATE entry that defers its sizes/CRC to a
 * data descriptor (flag bit 3) — what streaming zippers emit when they
 * cannot seek back to patch the local header.
 */
function makeStreamedZip() {
  const content = Buffer.from(
    'This entry was streamed: the local header carries zero sizes and a zero\n' +
      'CRC, and the real values follow the compressed data as a data descriptor\n' +
      '(flag bit 3, signature 50 4B 07 08). Streaming zippers do this when they\n' +
      'cannot seek back to patch the header. streamed, streamed, streamed.\n',
    'utf8',
  )
  const deflated = deflateRawSync(content, { level: 9 })
  const name = Buffer.from('streamed.txt', 'utf8')
  const contentCrc = crc32(content)
  const headerSize = 30 + name.length

  const local = Buffer.alloc(headerSize)
  local.writeUInt32LE(0x04034b50, 0) // PK\x03\x04
  local.writeUInt16LE(20, 4) // version needed
  local.writeUInt16LE(0x0008, 6) // flags: data descriptor
  local.writeUInt16LE(8, 8) // method: deflate
  local.writeUInt32LE(0, 10) // mtime (not set)
  local.writeUInt32LE(0, 14) // crc placeholder
  local.writeUInt32LE(0, 18) // compressed size placeholder
  local.writeUInt32LE(0, 22) // uncompressed size placeholder
  local.writeUInt16LE(name.length, 26)
  local.writeUInt16LE(0, 28)
  name.copy(local, 30)

  const descriptor = Buffer.alloc(16)
  descriptor.writeUInt32LE(0x08074b50, 0) // PK\x07\x08
  descriptor.writeUInt32LE(contentCrc, 4)
  descriptor.writeUInt32LE(deflated.length, 8)
  descriptor.writeUInt32LE(content.length, 12)

  const cd = Buffer.alloc(46 + name.length)
  cd.writeUInt32LE(0x02014b50, 0) // PK\x01\x02
  cd.writeUInt16LE(20, 4) // version made by
  cd.writeUInt16LE(20, 6) // version needed
  cd.writeUInt16LE(0x0008, 8) // flags
  cd.writeUInt16LE(8, 10) // method
  cd.writeUInt32LE(0, 12) // mtime
  cd.writeUInt32LE(contentCrc, 16)
  cd.writeUInt32LE(deflated.length, 20)
  cd.writeUInt32LE(content.length, 24)
  cd.writeUInt16LE(name.length, 28)
  cd.writeUInt16LE(0, 30) // extra len
  cd.writeUInt16LE(0, 32) // comment len
  cd.writeUInt16LE(0, 34) // disk number
  cd.writeUInt16LE(0, 36) // internal attrs
  cd.writeUInt32LE(0, 38) // external attrs
  cd.writeUInt32LE(0, 42) // local header offset
  name.copy(cd, 46)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4) // disk
  eocd.writeUInt16LE(0, 6) // cd disk
  eocd.writeUInt16LE(1, 8) // entries on disk
  eocd.writeUInt16LE(1, 10) // total entries
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(headerSize + deflated.length + 16, 16) // cd offset
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([local, deflated, descriptor, cd, eocd])
}

// --- opus sample (ffmpeg's libopus — the reference implementation; a
// CELT-only stream via restricted-lowdelay) ---
const opusSamplePath = join(here, 'make-opus-sample.py.opus.tmp')
ensureTmp(opusSamplePath, () => {
  execFileSync(
    'ffmpeg',
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'aevalsrc=0.4*sin(2*PI*440*t)+0.2*sin(2*PI*1320*t):d=3:s=48000',
      '-c:a', 'libopus',
      '-application', 'lowdelay',
      '-b:a', '96k',
      '-f', 'opus',
      opusSamplePath,
    ],
    { stdio: 'pipe', maxBuffer: 1 << 24 },
  )
})

// ffmpeg picks a random Ogg serial number per run — normalize it to a
// fixed value (recomputing each page's CRC-32/MPEG-2, the Ogg checksum,
// with the CRC field zeroed) so the committed sample never churns
// between builds.
const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let k = 0; k < 8; k++) r = (r << 1) ^ (r & 0x80000000 ? 0x04c11db7 : 0)
    table[i] = r >>> 0
  }
  return table
})()

function oggCrc32(bytes) {
  let crc = 0
  for (const b of bytes) crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0
  return crc >>> 0
}

function normalizeOggSerial(buf, serial = 0x4f707573) {
  const out = Buffer.from(buf)
  let pos = 0
  while (pos < out.length) {
    if (out.readUInt32BE(pos) !== 0x4f676753 /* "OggS" */) break
    const segmentCount = out.readUInt8(pos + 26)
    let headerEnd = pos + 27 + segmentCount
    for (let s = 0; s < segmentCount; s++) headerEnd += out.readUInt8(pos + 27 + s)
    out.writeUInt32LE(serial, pos + 14)
    out.writeUInt32LE(0, pos + 22) // CRC field must be zero while hashing
    out.writeUInt32LE(oggCrc32(out.subarray(pos, headerEnd)), pos + 22)
    pos = headerEnd
  }
  return out
}
// --- opus speech sample (ffmpeg's libopus in voip mode at a speech
// bitrate — the encoder picks SILK for every packet here) ---
const opusSpeechPath = join(here, 'make-opus-sample.py.opus-speech.tmp')
ensureTmp(opusSpeechPath, () => {
  execFileSync(
    'ffmpeg',
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(2*PI*150*t)*(0.7+0.3*sin(2*PI*3.1*t)):d=3:s=16000',
      '-c:a', 'libopus',
      '-application', 'voip',
      '-b:a', '16k',
      '-f', 'opus',
      opusSpeechPath,
    ],
    { stdio: 'pipe', maxBuffer: 1 << 24 },
  )
})

const opusSamples = {
  'opus-tone': normalizeOggSerial(readFileSync(opusSamplePath)),
  'opus-speech': normalizeOggSerial(readFileSync(opusSpeechPath)),
}

// --- Vorbis sample (ffmpeg's libvorbis, the reference encoder) ---
const vorbisSamplePath = join(work, 'vorbis-tone.ogg')
ensureTmp(vorbisSamplePath, () => {
  execFileSync(
    'ffmpeg',
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'aevalsrc=0.4*sin(2*PI*440*t)+0.2*sin(2*PI*1320*t):d=3:s=44100',
      '-c:a', 'libvorbis',
      '-q:a', '5',
      '-f', 'ogg',
      vorbisSamplePath,
    ],
    { stdio: 'pipe', maxBuffer: 1 << 24 },
  )
})
const vorbisSamples = {
  'vorbis-tone': normalizeOggSerial(readFileSync(vorbisSamplePath), 0x566f7262 /* "Vorb" */),
}
if (force || !existsSync(vorbisSamplePath)) writeFileSync(vorbisSamplePath, vorbisSamples['vorbis-tone'])

// The intermediates are committed too — a freshly generated one is
// rewritten with the normalized serial (recomputing the page CRCs)
// before it lands, so a --force re-pin never churns them with fresh
// random serials on the next run.
if (force || !existsSync(opusSamplePath)) writeFileSync(opusSamplePath, opusSamples['opus-tone'])
if (force || !existsSync(opusSpeechPath)) writeFileSync(opusSpeechPath, opusSamples['opus-speech'])

// --- MP3 samples (ffmpeg's libmp3lame — the reference encoder; every
// frame chains through the bit reservoir, and the LAME tag carries the
// gapless info) ---
const mp3TonePath = join(here, 'make-mp3-sample.py.mp3.tmp')
ensureTmp(mp3TonePath, () => {
  execFileSync(
    'ffmpeg',
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'aevalsrc=0.4*sin(2*PI*440*t)+0.2*sin(2*PI*1320*t):d=3:s=44100',
      '-c:a', 'libmp3lame',
      '-b:a', '128k',
      '-f', 'mp3',
      mp3TonePath,
    ],
    { stdio: 'pipe', maxBuffer: 1 << 24 },
  )
})

// A joint-stereo VBR sample: LAME borrows the bit reservoir heavily and
// the frames visibly vary in size — the Bit Reservoir tab's story.
const mp3ChordsPath = join(here, 'make-mp3-sample.py.mp3-chords.tmp')
ensureTmp(mp3ChordsPath, () => {
  execFileSync(
    'ffmpeg',
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*261.6*t)+0.2*sin(2*PI*329.6*t)+0.15*sin(2*PI*392*t)|0.3*sin(2*PI*196*t)+0.25*sin(2*PI*293.7*t):d=3:s=44100',
      '-c:a', 'libmp3lame',
      '-q:a', '4',
      '-f', 'mp3',
      mp3ChordsPath,
    ],
    { stdio: 'pipe', maxBuffer: 1 << 24 },
  )
})

const mp3Samples = {
  'mp3-tone': readFileSync(mp3TonePath),
  'mp3-chords': readFileSync(mp3ChordsPath),
}

// --- AAC samples (ffmpeg's native AAC-LC encoder — the reference the
// corpus oracle uses). One ADTS .aac and the same access units in the
// two containers, so the container scopes are testable from the
// sample picker too. ---
const aacTonePath = join(work, 'aac-tone.aac')
ensureTmp(aacTonePath, () => {
  execFileSync(
    'ffmpeg',
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'aevalsrc=0.4*sin(2*PI*440*t)+0.2*sin(2*PI*1320*t)|0.4*sin(2*PI*660*t)+0.2*sin(2*PI*1980*t):d=3:s=44100:channel_layout=stereo',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-f', 'adts',
      aacTonePath,
    ],
    { stdio: 'pipe', maxBuffer: 1 << 24 },
  )
})
const aacMp4Path = join(work, 'aac-tone.mp4')
ensureTmp(aacMp4Path, () => {
  execFileSync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', aacTonePath, '-c', 'copy', '-f', 'mp4', aacMp4Path],
    { stdio: 'pipe', maxBuffer: 1 << 24 },
  )
})
const aacMkvPath = join(work, 'aac-tone.mkv')
ensureTmp(aacMkvPath, () => {
  execFileSync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', aacTonePath, '-c', 'copy', '-f', 'matroska', aacMkvPath],
    { stdio: 'pipe', maxBuffer: 1 << 24 },
  )
})
const aacSamples = {
  'aac-tone': readFileSync(aacTonePath),
  'mp4-aac': readFileSync(aacMp4Path),
  'mkv-aac': readFileSync(aacMkvPath),
}

// --- gzip samples ---
const samples = {
  stored: makeGz(STORED_TEXT, { level: 0 }),
  fixed: makeGz(FIXED_TEXT, { strategy: zlibConstants.Z_FIXED }),
  dynamic: makeGz(DYNAMIC_TEXT, { level: 9 }),
  multimember: Buffer.concat([makeGz(MEMBER_ONE), makeGz(MEMBER_TWO)]),
  headers: makeFullHeaderGz(STORED_TEXT + FIXED_TEXT + DYNAMIC_TEXT),
}

// --- zstd samples (generated by the reference zstd CLI) ---
function makeZst(text, level = 9) {
  return execFileSync('zstd', ['-q', '-f', `-${level}`, '-c', '-'], {
    input: Buffer.from(text, 'utf8'),
    maxBuffer: 1 << 24,
  })
}

const ZSTD_TEXT = `Zstandard (RFC 8878) combines two entropy coders: Huffman for the
literals, and FSE — Finite State Entropy, an ANS-based codec — for the
sequence symbols (literal lengths, offsets, match lengths). Each sequence
table can be predefined, RLE, FSE-compressed, or repeated from the previous
block. Offsets come from a 3-entry repeat-offset history, and the whole
frame can carry an XXH64 checksum.
The lazy ocean softly sleeps, the lazy ocean softly sleeps, the lazy ocean
softly sleeps. Compression repeats, repeats, repeats, repeats, repeats.
`

const ZSTD_RLE_TEXT = 'A'.repeat(30000) + 'B' + 'A'.repeat(5000)

const zstdSamples = {
  'zstd-dynamic': makeZst(ZSTD_TEXT, 9),
  'zstd-rle': makeZst(ZSTD_RLE_TEXT, 1),
}

// --- PNG samples (hand-crafted with full filter control) ---
function makePngSamples() {
  const tmp = join(work, 'png')
  execFileSync('python3', [join(here, 'make-png-samples.py'), join(tmp, 'png-samples.bin')], { stdio: 'pipe' })
  return {
    'png-photo': readFileSync(join(tmp, 'png-samples.bin')),
    'png-palette': readFileSync(join(tmp, 'png-samples.bin.2')),
    'png-interlaced': readFileSync(join(tmp, 'png-samples.bin.3')),
    'png-apng': readFileSync(join(tmp, 'png-samples.bin.4')),
  }
}

const pngSamples = makePngSamples()

// --- lzma / xz samples (produced by the reference xz CLI) ---
const LZMA_TEXT = `LZMA replaces Huffman coding with an adaptive binary arithmetic coder:
every decision is one probability cell, updated by a tiny step toward the
bit it just encoded. The input is consumed only when the arithmetic range
narrows below 2^24 and a renormalization shifts in the next byte.
The lazy ocean softly sleeps, the lazy ocean softly sleeps, the lazy ocean
softly sleeps. Matches repeat, repeats repeat, repeated repeats repeat.
`

function makeLzma(text, level = 9) {
  return execFileSync('xz', ['--format=lzma', `-${level}`, '-c'], {
    input: Buffer.from(text, 'utf8'),
    maxBuffer: 1 << 24,
  })
}

function makeXz(text, args = []) {
  return execFileSync('xz', [`-9`, ...args, '-c'], {
    input: Buffer.from(text, 'utf8'),
    maxBuffer: 1 << 24,
  })
}

const lzmaSamples = {
  'lzma-text': makeLzma(LZMA_TEXT),
  'xz-text': makeXz(LZMA_TEXT, ['--check=crc32']),
  'xz-crc64': makeXz(LZMA_TEXT, ['--check=crc64']),
  'xz-sha256': makeXz(LZMA_TEXT, ['--check=sha256']),
  'xz-multiblock': makeXz(LZMA_TEXT, ['--check=crc64', '--block-size=60']),
}

// --- FLAC samples (WAVs written by Python, encoded by the flac CLI) ---
function makeFlacSamples() {
  const tmp = join(work, 'flac')
  execFileSync('python3', [join(here, 'make-flac-samples.py'), tmp], { stdio: 'pipe' })
  return {
    'flac-chords': readFileSync(join(tmp, 'flac-chords.flac')),
    'flac-sweep': readFileSync(join(tmp, 'flac-sweep.flac')),
    'flac-silence': readFileSync(join(tmp, 'flac-silence.flac')),
    'flac-noise': readFileSync(join(tmp, 'flac-noise.flac')),
  }
}

const flacSamples = makeFlacSamples()

// --- GIF samples (written by PIL, the reference implementation) ---
function makeGifSamples() {
  const tmp = join(work, 'gif')
  execFileSync('python3', [join(here, 'make-gif-samples.py'), tmp], { stdio: 'pipe' })
  return {
    'gif-static': readFileSync(join(tmp, 'gif-static.gif')),
    'gif-interlaced': readFileSync(join(tmp, 'gif-interlaced.gif')),
    'gif-animated': readFileSync(join(tmp, 'gif-animated.gif')),
  }
}

const gifSamples = makeGifSamples()

// --- WebP samples (produced by the reference cwebp CLI, deterministic) ---
function makeWebpSamples() {
  const tmp = join(work, 'webp')
  execFileSync('python3', [join(here, 'make-webp-samples.py'), tmp], { stdio: 'pipe' })
  return {
    'webp-photo': readFileSync(join(tmp, 'webp-photo.webp')),
    'webp-lossy': readFileSync(join(tmp, 'webp-lossy.webp')),
    'webp-lossy-alpha': readFileSync(join(tmp, 'webp-lossy-alpha.webp')),
    'webp-anim': readFileSync(join(tmp, 'webp-anim.webp')),
    'webp-palette': readFileSync(join(tmp, 'webp-palette.webp')),
    'webp-tiny': readFileSync(join(tmp, 'webp-tiny.webp')),
    'webp-groups': readFileSync(join(tmp, 'webp-groups.webp')),
  }
}

const webpSamples = makeWebpSamples()

// --- AVIF samples (libavif's avifenc) ---
function makeAvifSamples() {
  const tmp = join(work, 'avif')
  execFileSync('python3', [join(here, 'make-avif-samples.py'), tmp], { stdio: 'pipe' })
  return {
    'avif-still': readFileSync(join(tmp, 'avif-still.avif')),
    'avif-grid': readFileSync(join(tmp, 'avif-grid.avif')),
    'avif-rotated': readFileSync(join(tmp, 'avif-rotated.avif')),
    'avif-metadata': readFileSync(join(tmp, 'avif-metadata.avif')),
    'avif-high444': readFileSync(join(tmp, 'avif-high444.avif')),
    'avif-sequence': readFileSync(join(tmp, 'avif-sequence.avif')),
    'avif-alpha': readFileSync(join(tmp, 'avif-alpha.avif')),
  }
}

const avifSamples = makeAvifSamples()

// --- MP4 sample (produced by the reference ffmpeg CLI, deterministic) ---
function makeMp4Samples() {
  const tmp = join(work, 'mp4')
  execFileSync('python3', [join(here, 'make-mp4-samples.py'), tmp], { stdio: 'pipe' })
  return {
    'mp4-baseline': readFileSync(join(tmp, 'mp4-sample.mp4')),
    'mp4-cabac': readFileSync(join(tmp, 'mp4-cabac-sample.mp4')),
    'mp4-flac': readFileSync(join(tmp, 'mp4-flac-sample.mp4')),
  }
}

const mp4Samples = makeMp4Samples()

// --- WebM sample (produced by the reference ffmpeg CLI, deterministic) ---
function makeMkvSamples() {
  const tmp = join(work, 'mkv')
  execFileSync('python3', [join(here, 'make-mkv-samples.py'), tmp], { stdio: 'pipe' })
  return {
    'webm-vp9-opus': readFileSync(join(tmp, 'webm-sample.webm')),
    'webm-vp8-opus': readFileSync(join(tmp, 'webm-vp8-sample.webm')),
    'mkv-avc-opus': readFileSync(join(tmp, 'mkv-avc-sample.mkv')),
    'mkv-vp8-flac': readFileSync(join(tmp, 'mkv-flac-sample.mkv')),
    'mkv-vp8-vorbis': readFileSync(join(tmp, 'mkv-vorbis-sample.mkv')),
  }
}

const mkvSamples = makeMkvSamples()

// --- 7z samples (created by the reference 7-Zip CLI) ---
function make7zSamples() {
  const tmp = join(work, '7z')
  mkdirSync(join(tmp, 'src'), { recursive: true })
  // The 7z CLI stores file modification times in the archive — pin them
  // to a fixed date so the generated samples are byte-stable. The
  // DIRECTORY's mtime is stored too (verified: two runs differ otherwise),
  // so pin it as well.
  const fixedTime = new Date('2024-01-01T00:00:00Z')
  utimesSync(join(tmp, 'src'), fixedTime, fixedTime)
  const write = (name, data) => {
    const path = join(tmp, 'src', name)
    writeFileSync(path, data)
    utimesSync(path, fixedTime, fixedTime)
  }
  write(
    'notes.txt',
    Buffer.from(
      '7z compresses folders, not files: entries are concatenated into one stream per\n' +
        'folder, compressed with a coder chain (here LZMA), then sliced back apart.\n' +
        'The lazy ocean softly sleeps, the lazy ocean softly sleeps.\n',
    ),
  )
  const random = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 1103515245 + 12345) & 0xff))
  write('blob.bin', random)
  write('runs.txt', Buffer.from('z'.repeat(4000)))

  const run = (name, args) =>
    execFileSync('7z', ['a', ...args, join(tmp, name), 'src'], {
      cwd: tmp,
      stdio: 'pipe',
      maxBuffer: 1 << 26,
    })
  run('solid.7z', ['-bd', '-ms=on', '-m0=lzma'])
  run('nonsolid.7z', ['-bd', '-ms=off', '-m0=lzma2'])
  return {
    '7z-solid': readFileSync(join(tmp, 'solid.7z')),
    '7z-nonsolid': readFileSync(join(tmp, 'nonsolid.7z')),
  }
}

const sevenzSamples = make7zSamples()

// --- JPEG samples (written by PIL / libjpeg-turbo) ---
function makeJpegSamples() {
  const tmp = join(work, 'jpeg')
  mkdirSync(tmp, { recursive: true })
  const script = `
from PIL import Image
import os
out = '${tmp}'

# A gradient photo with structure.
img = Image.new('RGB', (96, 72))
px = img.load()
for y in range(72):
    for x in range(96):
        px[x, y] = ((x * 3) % 256, (y * 4) % 256, ((x * y) // 6) % 256)
img.save(out + '/photo.jpg', quality=85)

# Hard edges at 4:2:0 — chroma compression visible.
img2 = Image.new('RGB', (80, 60))
px2 = img2.load()
for y in range(60):
    for x in range(80):
        px2[x, y] = (255, 0, 0) if (x // 8 + y // 8) % 2 == 0 else (0, 0, 255)
img2.save(out + '/edges.jpg', quality=90, subsampling=2)

# Grayscale.
g = Image.new('L', (64, 48))
gp = g.load()
for y in range(48):
    for x in range(64):
        gp[x, y] = (x * 4 + y * 2) % 256
g.save(out + '/gray.jpg', quality=85)

# Progressive: the same photo re-sliced into spectral-selection and
# successive-approximation scans (SOF2).
img.save(out + '/progressive.jpg', quality=85, progressive=True)
print('jpeg samples done')
`
  execFileSync('python3', ['-c', script], { stdio: 'pipe', maxBuffer: 1 << 26 })
  return {
    'jpeg-photo': readFileSync(join(tmp, 'photo.jpg')),
    'jpeg-edges': readFileSync(join(tmp, 'edges.jpg')),
    'jpeg-gray': readFileSync(join(tmp, 'gray.jpg')),
    'jpeg-progressive': readFileSync(join(tmp, 'progressive.jpg')),
  }
}

const jpegSamples = makeJpegSamples()

// --- bzip2 samples (produced by the reference bzip2 CLI) ---
const BZIP2_TEXT = `bzip2 stacks four transforms on top of each other. First an initial
run-length pass (RLE1) caps runs: four identical bytes plus a count byte
say "this many more follow". Then the Burrows-Wheeler Transform sorts all
rotations of the whole block, clustering equal bytes together. Move-to-front
coding turns those clusters into runs of small numbers, a second run-length
pass (RUNA/RUNB) folds them further, and finally 2-6 rotating Huffman
tables code the symbol stream.
The lazy ocean softly sleeps, the lazy ocean softly sleeps. Compression
repeats, repeats, repeats, repeats, repeats.
`

const BZIP2_RUNS = 'a'.repeat(2000) + 'b'.repeat(2000) + 'cab'.repeat(300)

function makeBz2(text, level = 9) {
  return execFileSync('bzip2', [`-${level}`, '-c'], {
    input: Buffer.from(text, 'utf8'),
    maxBuffer: 1 << 24,
  })
}

const BZIP2_BIG = BZIP2_TEXT.repeat(600) // ~300 KB → multiple blocks at -1

const bz2Samples = {
  'bzip2-text': makeBz2(BZIP2_TEXT),
  'bzip2-runs': makeBz2(BZIP2_RUNS),
  'bzip2-multiblock': makeBz2(BZIP2_BIG, 1),
}

// --- zip samples ---
// The mixed archive comes from Python's zipfile — a fully independent
// implementation — so the parser faces real-world output. The methods
// archive is hand-assembled around real codec streams (no writer emits
// all six methods — xz-95 has no mainstream writer at all).
const zipMixedPath = join(here, 'make-zip-sample.py.zip.tmp')
execFileSync('python3', [join(here, 'make-zip-sample.py'), zipMixedPath], { stdio: 'pipe' })
const zipMethodsPath = join(here, 'make-zip-methods-sample.py.zip.tmp')
execFileSync('python3', [join(here, 'make-zip-methods-sample.py'), zipMethodsPath], { stdio: 'pipe' })
const zipSamples = {
  'zip-mixed': readFileSync(zipMixedPath),
  'zip-methods': readFileSync(zipMethodsPath),
  'zip-streamed': makeStreamedZip(),
}

// --- xz filter samples (produced by the reference xz CLI) ---
function makeXzFilter(input, args) {
  return execFileSync('xz', ['-c', ...args], {
    input: Buffer.from(input),
    maxBuffer: 1 << 24,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
}

// A wave table: delta coding turns the smooth ramp into tiny residuals.
const xzDeltaInput = Buffer.from(
  Array.from({ length: 20000 }, (_, i) => 128 + Math.round(80 * Math.sin(i / 40))),
)
// A 7z BCJ chain: real x86 code through Delta+BCJ+LZMA2.
const sevenzFilterSamples = (() => {
  const tmp = join(work, '7z-filter')
  mkdirSync(join(tmp, 'src'), { recursive: true })
  // Pin the mtimes — file AND directory — or the archive changes with
  // every generation (7z stores both).
  const fixedTime = new Date('2024-01-01T00:00:00Z')
  utimesSync(join(tmp, 'src'), fixedTime, fixedTime)
  const codePath = join(tmp, 'src', 'code.bin')
  writeFileSync(codePath, X86_CODE.subarray(0, 30000))
  utimesSync(codePath, fixedTime, fixedTime)
  const out = join(tmp, 'filtered.7z')
  execFileSync('7z', ['a', '-bd', '-m0=Delta:4', '-m1=BCJ', '-m2=LZMA2', out, 'src'], {
    cwd: tmp,
    stdio: 'pipe',
    maxBuffer: 1 << 24,
  })
  return { '7z-bcj': readFileSync(out) }
})()

const xzFilterSamples = {
  'xz-delta': makeXzFilter(xzDeltaInput, ['--delta=dist=4', '--lzma2=preset=1']),
  // Real x86 machine code (the committed fixture): hundreds of
  // call/jump conversions.
  'xz-x86': makeXzFilter(X86_CODE, ['--x86', '--lzma2=preset=1']),
}

// --- lz4 samples (produced by the reference lz4 CLI) ---
function makeLz4(input, args = []) {
  return execFileSync('lz4', ['-c', ...args], {
    input: Buffer.from(input),
    maxBuffer: 1 << 24,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
}

const LZ4_TEXT = `LZ4 trades compression ratio for speed. Every command is a single token
byte: the high nibble counts the literals that follow, the low nibble the
match length (minus 4). Length 15 means "read extension bytes, each adding
255, until one is smaller". Then come the literals verbatim and a plain
16-bit little-endian offset. No Huffman tables, no bit packing — you can
read the commands straight off the bytes.
the quick brown fox jumps over the lazy dog. the quick brown fox jumps
over the lazy dog. the quick brown fox jumps over the lazy dog.
`

const lz4Samples = {
  'lz4-text': makeLz4(LZ4_TEXT),
  'lz4-runs': makeLz4('z'.repeat(20000) + 'ab'.repeat(3000)),
  // True pseudo-random (xorshift — a % 256 LCG would be periodic and
  // compress): forces a stored block.
  'lz4-stored': makeLz4(
    (() => {
      let s = 0x9e3779b9 | 0
      return Buffer.from(
        Array.from({ length: 5000 }, () => {
          s ^= (s << 13) | 0
          s ^= s >>> 17
          s ^= (s << 5) | 0
          return s & 0xff
        }),
      )
    })(),
  ),
  'lz4-multiblock': makeLz4(LZ4_TEXT.repeat(40) + 'x'.repeat(80000), ['-B4']),
}

// --- brotli samples (produced by node's zlib brotli — the reference
//     implementation; deterministic, no timestamps) ---
const BROTLI_TEXT = `Brotli is DEFLATE's modern sibling. The window starts with a static
dictionary of 122,784 bytes — common English words, URL fragments, HTML
and JSON syntax — so even the first bytes of a stream can be matches.
Every stream is cut into meta-blocks that each rebuild their Huffman
trees, and the literal trees are context-modeled: the previous two
output bytes choose which of up to 64 contexts decodes the next byte.
time down life left back code data show only site city open just like
free work text year over body love form book play live line help home
side more word long them view find page days full head term each area.
The lazy ocean softly sleeps, the lazy ocean softly sleeps.
Compression repeats, repeats, repeats, repeats, repeats.
`

const BROTLI_DICT_WORDS = Array.from({ length: 400 }, (_, i) => {
  const words = ['time', 'down', 'life', 'left', 'back', 'code', 'data', 'show', 'only', 'site']
  const w = words[i % words.length]
  const r = i % 4
  return r === 0 ? w.toUpperCase() : r === 1 ? w[0].toUpperCase() + w.slice(1) : r === 2 ? w + '.' : w
}).join(' ')

/** The block-switching shape: 12 × (repetitive text / pseudo-random /
 *  constant runs). The LCG's low bits cycle with period 256, which the
 *  encoder exploits — that periodicity is exactly what makes it pick
 *  several literal block types. */
function makeBrotliBlocksInput() {
  let seed = 4242
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed % n
  }
  const text =
    'the quick brown fox jumps over the lazy dog. time down life left back code data show only ' +
    'site city open just like free work text year over body love form book play live line help ' +
    'home side more word long them view find page days full head term each area from true mark ' +
    'able upon high date land '
  const segs = []
  for (let i = 0; i < 12; i++) {
    segs.push(Buffer.from(text.repeat(200).slice(0, 20000)))
    segs.push(Buffer.from(Array.from({ length: 8000 }, () => rnd(256))))
    segs.push(Buffer.alloc(8000, rnd(256)))
  }
  return Buffer.concat(segs)
}

function makeBr(data, quality, lgwin = 22) {
  return brotliCompressSync(Buffer.from(data), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality, [zlibConstants.BROTLI_PARAM_LGWIN]: lgwin },
  })
}

const brotliSamples = {
  'brotli-text': makeBr(BROTLI_TEXT, 11),
  'brotli-dictionary': makeBr(BROTLI_DICT_WORDS, 11),
  'brotli-simple': makeBr('abcabcabcabcabcabcabcabcabc', 9),
  'brotli-blocks': makeBr(makeBrotliBlocksInput(), 11),
  // Low quality splits the stream into several meta-blocks — each
  // rebuilds its own Huffman trees.
  'brotli-multiblock': makeBr(
    Buffer.concat([Buffer.from(BROTLI_TEXT.repeat(20)), Buffer.from('z'.repeat(20000)), Buffer.from(BROTLI_TEXT.repeat(20))]),
    1,
  ),
}

const allSamples = { ...samples, ...opusSamples, ...vorbisSamples, ...mp3Samples, ...aacSamples, ...zipSamples, ...zstdSamples, ...pngSamples, ...lzmaSamples, ...flacSamples, ...bz2Samples, ...gifSamples, ...webpSamples, ...avifSamples, ...mp4Samples, ...mkvSamples, ...sevenzSamples, ...jpegSamples, ...brotliSamples, ...lz4Samples, ...xzFilterSamples, ...sevenzFilterSamples }

// --- write the sample files ---
// The samples live as real files in public/samples/ (static assets,
// fetched on demand). The registry (src/samples.ts) is the single source
// of truth for id → fileName; parse it so a sample can never forget its
// file name, and verify the two sides agree exactly.
const samplesSrc = readFileSync(join(here, '..', 'src', 'samples.ts'), 'utf8')
const registry = new Map()
for (const match of samplesSrc.matchAll(/id:\s*'([^']+)',\s*\n\s*fileName:\s*'([^']+)'/g)) {
  if (registry.has(match[1])) throw new Error(`duplicate sample id ${match[1]} in src/samples.ts`)
  registry.set(match[1], match[2])
}
const fileNames = new Set(registry.values())
if (fileNames.size !== registry.size) {
  throw new Error('two samples share a fileName in src/samples.ts')
}

const outDir = join(here, '..', 'public', 'samples')
mkdirSync(outDir, { recursive: true })

const generated = Object.keys(allSamples)
for (const id of generated) {
  if (!registry.has(id)) throw new Error(`sample '${id}' has no entry in src/samples.ts`)
}
for (const id of registry.keys()) {
  if (!generated.includes(id)) throw new Error(`src/samples.ts declares '${id}' but the script does not generate it`)
}

// The freeze: committed bytes are canonical — only create MISSING
// files (a new sample id, a fresh clone). --force re-pins everything.
let written = 0
let kept = 0
for (const [id, bytes] of Object.entries(allSamples)) {
  const path = join(outDir, registry.get(id))
  if (!force && existsSync(path)) {
    kept++
    continue
  }
  writeFileSync(path, bytes)
  written++
}
console.log(
  `Samples: ${written} written, ${kept} kept as committed` +
    (force ? ' (--force re-pin)' : ' — committed bytes are canonical, --force re-pins'),
)
