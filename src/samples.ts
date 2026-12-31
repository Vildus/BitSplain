/**
 * Built-in samples: the registry (metadata) plus on-demand fetching.
 *
 * The sample files live in `public/samples/` — real files with real
 * extensions, publicly visible, committed to the repo and served as
 * static assets. They are generated deterministically by
 * `scripts/generate-samples.mjs` (`npm run samples`) and fetched over
 * HTTP when a sample is selected — nothing is embedded in the bundle.
 *
 * Metadata conventions: ids and file names are stable (tests reference
 * them), every sample belongs to one broad group for the picker's chip
 * row, and descriptions stay short — what the sample is, then what to
 * inspect. The picker shows one group at a time or all of them.
 */

export type SampleGroup = 'deflate' | 'archives' | 'images' | 'audio' | 'video'

export interface SampleGroupInfo {
  id: SampleGroup
  /** Chip label in the picker's selector row. */
  label: string
}

/** Picker chip order (the "all" chip is rendered separately, leftmost). */
export const SAMPLE_GROUPS: readonly SampleGroupInfo[] = [
  { id: 'deflate', label: 'gzip & DEFLATE' },
  { id: 'archives', label: 'archives' },
  { id: 'images', label: 'images' },
  { id: 'audio', label: 'audio' },
  { id: 'video', label: 'video' },
]

export interface SampleInfo {
  id: string
  fileName: string
  group: SampleGroup
  title: string
  description: string
  tags: string[]
}

export const SAMPLES: SampleInfo[] = [
  // ---- gzip & DEFLATE ----
  {
    id: 'stored',
    fileName: 'sample-stored.txt.gz',
    group: 'deflate',
    title: 'gzip: stored block',
    description:
      'One stored (BTYPE=00) block: incompressible bytes pass through verbatim, guarded by LEN and its one’s-complement NLEN.',
    tags: ['BTYPE=00', 'stored'],
  },
  {
    id: 'fixed',
    fileName: 'sample-fixed.txt.gz',
    group: 'deflate',
    title: 'gzip: fixed Huffman codes',
    description:
      'Z_FIXED forces BTYPE=01: the pre-agreed RFC 1951 literal/length and distance tables, with no table data in the stream.',
    tags: ['BTYPE=01', 'fixed Huffman'],
  },
  {
    id: 'dynamic',
    fileName: 'sample-dynamic.txt.gz',
    group: 'deflate',
    title: 'gzip: dynamic Huffman codes',
    description:
      'BTYPE=10 builds per-block Huffman tables. Follow the 19-symbol code-length alphabet, repeat operators 16–18 and the LZ77 matches.',
    tags: ['BTYPE=10', 'dynamic Huffman', 'LZ77'],
  },
  {
    id: 'multimember',
    fileName: 'sample-multimember.txt.gz',
    group: 'deflate',
    title: 'gzip: multi-member',
    description:
      'Two gzip members concatenated like `cat a.gz b.gz > ab.gz`; each member has its own header, DEFLATE stream and trailer.',
    tags: ['multi-member'],
  },
  {
    id: 'headers',
    fileName: 'sample-headers.txt.gz',
    group: 'deflate',
    title: 'gzip: full optional header',
    description:
      'A hand-crafted header with FTEXT, FEXTRA, FNAME, FCOMMENT and FHCRC set — every optional field, including the header CRC-16.',
    tags: ['FTEXT', 'FHCRC', 'FEXTRA', 'FNAME', 'FCOMMENT'],
  },

  // ---- archives & compression ----
  {
    id: 'zip-mixed',
    fileName: 'sample-mixed.zip',
    group: 'archives',
    title: 'ZIP: mixed entries',
    description:
      'A Python-made ZIP with DEFLATE and stored entries, a directory, UTF-8 names, entry comments and an archive comment. Open entries on demand.',
    tags: ['zip', 'stored', 'DEFLATE', 'UTF-8'],
  },
  {
    id: 'zip-methods',
    fileName: 'sample-methods.zip',
    group: 'archives',
    title: 'ZIP: six compression methods',
    description:
      "Six entries covering stored, DEFLATE, bzip2, LZMA, zstd and xz. Opening one switches the workbench to that codec's own views.",
    tags: ['zip', 'bzip2', 'LZMA', 'zstd', 'xz'],
  },
  {
    id: 'zip-streamed',
    fileName: 'sample-streamed.zip',
    group: 'archives',
    title: 'ZIP: streamed data descriptor',
    description:
      'A hand-crafted entry that defers CRC and sizes to a data descriptor after the data (flag bit 3), as streaming zip writers do.',
    tags: ['zip', 'data descriptor', 'streaming'],
  },
  {
    id: 'zstd-dynamic',
    fileName: 'sample-dynamic.txt.zst',
    group: 'archives',
    title: 'Zstandard: FSE + Huffman',
    description:
      'Reference-CLI Zstandard: Huffman literals, three FSE sequence tables, repeat offsets and an XXH64 checksum. Watch the state machines decode.',
    tags: ['zstd', 'FSE', 'Huffman', 'sequences'],
  },
  {
    id: 'zstd-rle',
    fileName: 'sample-runs.txt.zst',
    group: 'archives',
    title: 'Zstandard: long runs',
    description:
      '35,001 bytes of long A runs around one B. A distance-1 repeat offset turns the runs into a couple of sequences.',
    tags: ['zstd', 'runs', 'repeat offsets'],
  },
  {
    id: 'lzma-text',
    fileName: 'sample-lzma.txt.lzma',
    group: 'archives',
    title: 'LZMA stream (.lzma)',
    description:
      'One range-coded LZMA stream with an end marker. Every binary decision is a step, with its probability before and after.',
    tags: ['lzma', 'range coder'],
  },
  {
    id: 'xz-text',
    fileName: 'sample-lzma.txt.xz',
    group: 'archives',
    title: 'XZ: CRC-32',
    description:
      'The XZ container around LZMA2: stream header, one block, index and footer, with a CRC-32 check.',
    tags: ['xz', 'lzma2', 'crc32'],
  },
  {
    id: 'xz-crc64',
    fileName: 'sample-lzma-crc64.txt.xz',
    group: 'archives',
    title: 'XZ: CRC-64',
    description:
      "The same LZMA2 content with XZ's default CRC-64 check over the block's uncompressed data.",
    tags: ['xz', 'crc64'],
  },
  {
    id: 'xz-sha256',
    fileName: 'sample-lzma-sha256.txt.xz',
    group: 'archives',
    title: 'XZ: SHA-256',
    description:
      'XZ with a 32-byte SHA-256 digest per block — the strongest integrity check in the container.',
    tags: ['xz', 'sha256'],
  },
  {
    id: 'xz-multiblock',
    fileName: 'sample-lzma-multiblock.txt.xz',
    group: 'archives',
    title: 'XZ: multiple blocks',
    description:
      'Several independent LZMA2 blocks made with --block-size, each with its own dictionary and check.',
    tags: ['xz', 'multi-block'],
  },
  {
    id: 'bzip2-text',
    fileName: 'sample-bzip2.txt.bz2',
    group: 'archives',
    title: 'bzip2: BWT + MTF',
    description:
      'Reference-CLI bzip2 through every stage: RLE1, Burrows–Wheeler, move-to-front, RUNA/RUNB runs and rotating Huffman tables.',
    tags: ['bzip2', 'bwt', 'mtf'],
  },
  {
    id: 'bzip2-runs',
    fileName: 'sample-bzip2-runs.txt.bz2',
    group: 'archives',
    title: 'bzip2: long runs',
    description:
      'Runs of identical bytes: RLE1 collapses them before the BWT, then RUNA/RUNB digits fold them again after move-to-front.',
    tags: ['bzip2', 'runs', 'rle'],
  },
  {
    id: 'bzip2-multiblock',
    fileName: 'sample-bzip2-multiblock.txt.bz2',
    group: 'archives',
    title: 'bzip2: multiple blocks',
    description:
      'Compressed with -1: the 100 KB block limit splits the input into independent blocks, each with its own BWT and tables.',
    tags: ['bzip2', 'multi-block'],
  },
  {
    id: '7z-solid',
    fileName: 'sample-solid.7z',
    group: 'archives',
    title: '7z: solid LZMA',
    description:
      'A solid archive: all files share one LZMA folder, then split back into files by size. The encoded header is itself an LZMA stream.',
    tags: ['7z', 'lzma', 'solid'],
  },
  {
    id: '7z-nonsolid',
    fileName: 'sample-nonsolid.7z',
    group: 'archives',
    title: '7z: non-solid LZMA2',
    description:
      "One LZMA2 folder per file. Open each file on demand and watch the Model tab's probability grids adapt.",
    tags: ['7z', 'lzma2', 'folders'],
  },
  {
    id: '7z-bcj',
    fileName: 'sample-7z-bcj.7z',
    group: 'archives',
    title: '7z: LZMA2 + BCJ + Delta',
    description:
      'Real x86 code in a three-coder folder: LZMA2 decompresses, BCJ converts call/jump targets, then Delta reconstructs the bytes. Every conversion is a step.',
    tags: ['7z', 'bcj', 'delta filter', 'lzma2'],
  },
  {
    id: 'brotli-text',
    fileName: 'sample-brotli.txt.br',
    group: 'archives',
    title: 'Brotli: quality 11',
    description:
      'Quality-11 Brotli: complex Huffman codes, context-modeled literals and static-dictionary matches with word transforms.',
    tags: ['brotli', 'huffman', 'dictionary', 'context'],
  },
  {
    id: 'brotli-dictionary',
    fileName: 'sample-brotli-dict.txt.br',
    group: 'archives',
    title: 'Brotli: dictionary transforms',
    description:
      'Four hundred common words in uppercase, capitalized, punctuated and plain forms — most copies resolve through the 121 dictionary transforms.',
    tags: ['brotli', 'dictionary', 'transforms'],
  },
  {
    id: 'brotli-simple',
    fileName: 'sample-brotli-simple.txt.br',
    group: 'archives',
    title: 'Brotli: simple codes',
    description:
      'A tiny quality-9 stream whose Huffman trees use simple codes: up to four symbols stored verbatim instead of a code-length description.',
    tags: ['brotli', 'simple code'],
  },
  {
    id: 'brotli-blocks',
    fileName: 'sample-brotli-blocks.bin.br',
    group: 'archives',
    title: 'Brotli: block switching',
    description:
      'About 50 KB of repetitive text, periodic bytes and constant runs, split into meta-blocks with their own Huffman trees and context modes.',
    tags: ['brotli', 'block switch', 'meta-blocks'],
  },
  {
    id: 'brotli-multiblock',
    fileName: 'sample-brotli-multiblock.txt.br',
    group: 'archives',
    title: 'Brotli: multiple meta-blocks',
    description:
      'Quality 1 splits the stream into several meta-blocks; each rebuilds its own Huffman trees from scratch.',
    tags: ['brotli', 'meta-blocks'],
  },
  {
    id: 'lz4-text',
    fileName: 'sample-lz4.txt.lz4',
    group: 'archives',
    title: 'LZ4: literals + matches',
    description:
      'Reference-CLI LZ4: token nibbles, 255-terminated length extensions, 16-bit offsets and overlapping matches — no entropy coder.',
    tags: ['lz4', 'lz77', 'token'],
  },
  {
    id: 'lz4-runs',
    fileName: 'sample-lz4-runs.bin.lz4',
    group: 'archives',
    title: 'LZ4: overlapping run',
    description:
      'A long run copied at offset 1: the match source lies inside the destination range it is still writing.',
    tags: ['lz4', 'overlapping match'],
  },
  {
    id: 'lz4-stored',
    fileName: 'sample-lz4-stored.bin.lz4',
    group: 'archives',
    title: 'LZ4: stored block',
    description:
      'Incompressible input stored raw: the block-size word sets bit 31 instead of paying token overhead.',
    tags: ['lz4', 'stored block'],
  },
  {
    id: 'lz4-multiblock',
    fileName: 'sample-lz4-multiblock.txt.lz4',
    group: 'archives',
    title: 'LZ4: multiple blocks',
    description:
      'More than 64 KB split into blocks at -B4; pick a block in the sidebar to jump to its commands.',
    tags: ['lz4', 'blocks'],
  },
  {
    id: 'xz-delta',
    fileName: 'sample-xz-delta.bin.xz',
    group: 'archives',
    title: 'XZ: delta filter',
    description:
      'A smooth wave table through the distance-4 delta filter: each byte becomes a difference to the byte four back, then LZMA2 compresses the tiny residuals.',
    tags: ['xz', 'delta filter'],
  },
  {
    id: 'xz-x86',
    fileName: 'sample-xz-x86.bin.xz',
    group: 'archives',
    title: 'XZ: x86 BCJ filter',
    description:
      'Real x86 machine code through the BCJ filter: every E8/E9 call and jump target converts between relative and absolute — each conversion is a step.',
    tags: ['xz', 'bcj', 'x86'],
  },

  // ---- images ----
  {
    id: 'png-photo',
    fileName: 'sample-photo.png',
    group: 'images',
    title: 'PNG: RGBA, all filters',
    description:
      'A 64×48 RGBA gradient using all five scanline filters. Watch rows paint as DEFLATE decodes, with the zlib header and Adler-32 verified.',
    tags: ['png', 'RGBA', 'filters'],
  },
  {
    id: 'png-palette',
    fileName: 'sample-palette.png',
    group: 'images',
    title: 'PNG: palette + tRNS',
    description:
      'Indexed color with a 16-entry palette and per-index tRNS transparency; see PLTE swatches and palette lookups.',
    tags: ['png', 'palette', 'tRNS'],
  },
  {
    id: 'png-interlaced',
    fileName: 'sample-interlaced.png',
    group: 'images',
    title: 'PNG: Adam7 interlaced',
    description:
      'A 33×25 grayscale image in seven Adam7 passes, each landing pixels at their true positions.',
    tags: ['png', 'Adam7', 'interlaced'],
  },
  {
    id: 'png-apng',
    fileName: 'sample-animated.png',
    group: 'images',
    title: 'APNG: animation + default image',
    description:
      'Four lazy frames with subrectangles, alpha-over blending, background/previous disposal and a separate IDAT default image. Play the real delays or scrub each frame’s DEFLATE/scanline decode.',
    tags: ['png', 'apng', 'animation', 'disposal'],
  },
  {
    id: 'gif-static',
    fileName: 'sample-static.gif',
    group: 'images',
    title: 'GIF: static image',
    description:
      'A 48×32 still GIF with a global palette and one LZW frame; the Image tab paints as codes decode and the LZW tab builds the dictionary.',
    tags: ['gif', 'lzw'],
  },
  {
    id: 'gif-interlaced',
    fileName: 'sample-interlaced.gif',
    group: 'images',
    title: 'GIF: interlaced',
    description:
      'The LZW stream delivers rows in four passes (0, 8, 16… / 4, 12… / 2, 6… / 1, 3, 5…); watch the passes fill in.',
    tags: ['gif', 'interlace'],
  },
  {
    id: 'gif-animated',
    fileName: 'sample-animated.gif',
    group: 'images',
    title: 'GIF: animation',
    description:
      'Six frames with delays, transparency and disposal — a bouncing ball over bands. Play it with the real frame delays.',
    tags: ['gif', 'animation', 'disposal'],
  },
  {
    id: 'avif-still',
    fileName: 'sample-still.avif',
    group: 'images',
    title: 'AVIF: AV1 still image',
    description:
      'An AV1 image item in the AVIF item container: sequence header, frame header and tile decode, with the item properties that describe it.',
    tags: ['avif', 'av1', 'still'],
  },
  {
    id: 'avif-grid',
    fileName: 'sample-grid.avif',
    group: 'images',
    title: 'AVIF: 2×2 grid image',
    description:
      'Four independently coded AV1 tiles composed into one cropped 130×90 image. Open a tile to inspect its own AV1 decode.',
    tags: ['avif', 'av1', 'grid'],
  },
  {
    id: 'avif-rotated',
    fileName: 'sample-rotated.avif',
    group: 'images',
    title: 'AVIF: rotation property',
    description:
      'The same AV1 still image with an irot transformative property. The coded planes stay in bitstream orientation; the final view rotates for display.',
    tags: ['avif', 'av1', 'irot'],
  },
  {
    id: 'avif-metadata',
    fileName: 'sample-metadata.avif',
    group: 'images',
    title: 'AVIF: Exif + XMP metadata',
    description:
      'An AV1 image item with Exif and XMP metadata items linked by cdsc references. The item graph and decoded metadata sit beside the picture.',
    tags: ['avif', 'exif', 'xmp'],
  },
  {
    id: 'avif-high444',
    fileName: 'sample-high444.avif',
    group: 'images',
    title: 'AVIF: High profile 4:4:4',
    description:
      'An 8-bit AV1 High-profile still with full-resolution chroma. Inspect the 4:4:4 planes and the AV1 High-profile sequence header.',
    tags: ['avif', 'av1', '4:4:4', 'high profile'],
  },
  {
    id: 'avif-sequence',
    fileName: 'sample-sequence.avif',
    group: 'video',
    title: 'AVIF: avis image sequence',
    description:
      'A three-frame 4:4:4 image sequence in a pict track. Open the sequence track, scrub its frames, or decode a playback window.',
    tags: ['avif', 'avis', 'av1', '4:4:4', 'sequence'],
  },
  {
    id: 'avif-alpha',
    fileName: 'sample-alpha.avif',
    group: 'images',
    title: 'AVIF: alpha auxiliary image',
    description:
      'A color AV1 item with a separate monochrome alpha auxiliary item. The matte decodes as AV1 and composites over the checkerboard.',
    tags: ['avif', 'av1', 'alpha', 'auxiliary'],
  },
  {
    id: 'webp-photo',
    fileName: 'sample-photo.webp',
    group: 'images',
    title: 'WebP: lossless photo',
    description:
      'A cwebp lossless photo: predictor and cross-color transforms, spatial prefix-code groups, a color cache and 2D LZ77 distances. Hover for the prediction math.',
    tags: ['webp', 'vp8l', 'predictor'],
  },
  {
    id: 'webp-lossy',
    fileName: 'sample-lossy.webp',
    group: 'images',
    title: 'WebP: lossy photo',
    description:
      'The same photo at cwebp -q 75: a VP8 keyframe with boolean-coded modes, DCT tokens, Y2 Walsh–Hadamard DCs and the in-loop deblocker.',
    tags: ['webp', 'vp8', 'lossy', 'dct'],
  },
  {
    id: 'webp-lossy-alpha',
    fileName: 'sample-lossy-alpha.webp',
    group: 'images',
    title: 'WebP: lossy + alpha',
    description:
      'Lossy VP8 color plus a transparent cut-out in the ALPH chunk. Watch alpha decode first as grayscale, then composite over the image.',
    tags: ['webp', 'vp8', 'alpha'],
  },
  {
    id: 'webp-anim',
    fileName: 'sample-anim.webp',
    group: 'images',
    title: 'WebP: animation',
    description:
      'Three frames exercising the compositor: a lossy full-canvas keep, a lossy ALPH frame blended then disposed, and a lossless offset partial frame.',
    tags: ['webp', 'vp8', 'vp8l', 'animation'],
  },
  {
    id: 'webp-palette',
    fileName: 'sample-palette.webp',
    group: 'images',
    title: 'WebP: palette image',
    description:
      'A five-color image: the color-indexing transform packs two palette indices per green byte before entropy coding.',
    tags: ['webp', 'vp8l', 'palette'],
  },
  {
    id: 'webp-tiny',
    fileName: 'sample-tiny.webp',
    group: 'images',
    title: 'WebP: tiny image',
    description:
      'A 2×2 image with single-leaf prefix codes that read zero bits — almost all pixel data vanishes into the code description.',
    tags: ['webp', 'vp8l', 'simple codes'],
  },
  {
    id: 'webp-groups',
    fileName: 'sample-groups.webp',
    group: 'images',
    title: 'WebP: spatial code groups',
    description:
      'Two different halves: the entropy image splits the picture into blocks with their own prefix-code groups; scrub pixels and watch the selection hop.',
    tags: ['webp', 'vp8l', 'meta-huffman'],
  },
  {
    id: 'jpeg-photo',
    fileName: 'sample-photo.jpg',
    group: 'images',
    title: 'JPEG: gradient photo',
    description:
      'A 96×72 baseline JPEG at quality 85: DCT coefficients, Huffman tables and quantization, with Y/Cb/Cr channel views.',
    tags: ['jpeg', 'dct', 'ycbcr'],
  },
  {
    id: 'jpeg-edges',
    fileName: 'sample-edges.jpg',
    group: 'images',
    title: 'JPEG: hard edges, 4:2:0',
    description:
      'Sharp color edges at 4:2:0: compare the smeared Cb/Cr planes with the luma and watch ringing appear in the DCT coefficients.',
    tags: ['jpeg', 'subsampling'],
  },
  {
    id: 'jpeg-progressive',
    fileName: 'sample-progressive.jpg',
    group: 'images',
    title: 'JPEG: progressive (SOF2)',
    description:
      'The same photo in up to a dozen scans: DC first, then AC bands, then refinement passes; scrub the scans as the image sharpens.',
    tags: ['jpeg', 'progressive', 'successive approximation'],
  },
  {
    id: 'jpeg-gray',
    fileName: 'sample-gray.jpg',
    group: 'images',
    title: 'JPEG: grayscale',
    description:
      'A single-component JPEG: one Y plane, one quantization table and the purest DCT pipeline.',
    tags: ['jpeg', 'grayscale'],
  },

  // ---- audio ----
  {
    id: 'vorbis-tone',
    fileName: 'sample-tone.ogg',
    group: 'audio',
    title: 'Ogg Vorbis: floor/residue tone',
    description:
      'A 3-second 440 + 1320 Hz tone encoded by libvorbis. Open a packet for its floor posts, residue partitions, VQ codebooks and IMDCT synthesis.',
    tags: ['vorbis', 'floor', 'residue', 'Ogg'],
  },
  {
    id: 'opus-tone',
    fileName: 'sample-tone.opus',
    group: 'audio',
    title: 'Ogg Opus: CELT tone',
    description:
      'A 3-second 440 + 1320 Hz tone encoded by libopus in low-delay mode — pure CELT. Open a packet for its range coder, band energies, PVQ and synthesis.',
    tags: ['opus', 'CELT', 'Ogg'],
  },
  {
    id: 'opus-speech',
    fileName: 'sample-speech.opus',
    group: 'audio',
    title: 'Ogg Opus: SILK speech model',
    description:
      'A synthetic 150 Hz tone with a slow amplitude wobble, encoded as 16 kbps VoIP Opus; libopus chooses SILK. Inspect VAD/LBRR, gains, LSF, pitch and excitation.',
    tags: ['opus', 'SILK', 'Ogg'],
  },
  {
    id: 'mp3-tone',
    fileName: 'sample-tone.mp3',
    group: 'audio',
    title: 'MP3: Layer III tone',
    description:
      'A 3-second 440 + 1320 Hz tone at 128 kbps. Follow side info, scalefactors and Huffman pairs; see the MDCT lines and the bit-reservoir ledger.',
    tags: ['mp3', 'Layer III', 'Huffman'],
  },
  {
    id: 'mp3-chords',
    fileName: 'sample-chords.mp3',
    group: 'audio',
    title: 'MP3: joint-stereo VBR',
    description:
      'A stereo joint-stereo VBR clip: frame sizes and reservoir use swing, while mid/side and intensity stereo unmatrix the channels.',
    tags: ['mp3', 'joint stereo', 'VBR'],
  },
  {
    id: 'aac-tone',
    fileName: 'sample-tone.aac',
    group: 'audio',
    title: 'AAC-LC: ADTS',
    description:
      'A 3-second stereo AAC-LC stream in ADTS. Follow ICS/window groups, sections, scalefactors and spectral tuples; the Spectrum tab shows the MDCT buffer.',
    tags: ['aac', 'AAC-LC', 'ADTS', 'Huffman'],
  },
  {
    id: 'flac-chords',
    fileName: 'sample-chords.flac',
    group: 'audio',
    title: 'FLAC: chord progression',
    description:
      'Stereo 44.1 kHz/16-bit music-like audio: LPC prediction and Rice-coded residuals, with every decoded sample on the timeline.',
    tags: ['flac', 'lpc', 'stereo'],
  },
  {
    id: 'flac-sweep',
    fileName: 'sample-sweep.flac',
    group: 'audio',
    title: 'FLAC: frequency sweep',
    description:
      'A mono sine sweep — smooth curves are exactly what the fixed and linear predictors are built for.',
    tags: ['flac', 'prediction'],
  },
  {
    id: 'flac-silence',
    fileName: 'sample-silence.flac',
    group: 'audio',
    title: 'FLAC: digital silence',
    description:
      'Digital silence codes as constant subframes: one value covers a whole block, so the step count collapses.',
    tags: ['flac', 'constant'],
  },
  {
    id: 'flac-noise',
    fileName: 'sample-noise.flac',
    group: 'audio',
    title: 'FLAC: noise',
    description:
      'Incompressible noise falls back to verbatim subframes that store the raw samples.',
    tags: ['flac', 'verbatim'],
  },

  // ---- video & containers ----
  {
    id: 'mp4-aac',
    fileName: 'sample-aac.mp4',
    group: 'video',
    title: 'MP4: AAC-LC audio',
    description:
      'AAC-LC in MP4: esds carries the AudioSpecificConfig and the edit list trims encoder priming. Open the track for the same AAC scopes as ADTS.',
    tags: ['mp4', 'aac', 'AAC-LC', 'container'],
  },
  {
    id: 'mkv-aac',
    fileName: 'sample-aac.mkv',
    group: 'video',
    title: 'MKV: AAC-LC audio',
    description:
      'AAC-LC in Matroska: CodecPrivate is the AudioSpecificConfig and the track blocks are raw access units at their original offsets.',
    tags: ['mkv', 'aac', 'AAC-LC', 'container'],
  },
  {
    id: 'mp4-baseline',
    fileName: 'sample-mp4.mp4',
    group: 'video',
    title: 'MP4: AVC video (CAVLC)',
    description:
      'A four-frame 96×64 Constrained Baseline video. Walk the box tree and sample tables, then decode CAVLC intra and inter macroblocks; P-frame vectors appear in Motion.',
    tags: ['mp4', 'avc', 'cavlc', 'container'],
  },
  {
    id: 'mp4-cabac',
    fileName: 'sample-mp4-cabac.mp4',
    group: 'video',
    title: 'MP4: AVC video (CABAC)',
    description:
      'The same four-frame video in High profile: CABAC contexts drive mb_type, prediction modes, significance maps and levels; the Image tab paints the deblocked picture.',
    tags: ['mp4', 'avc', 'cabac', 'container'],
  },
  {
    id: 'mp4-flac',
    fileName: 'sample-mp4-flac.mp4',
    group: 'video',
    title: 'MP4: AVC + FLAC',
    description:
      'MP4 with AVC video and FLAC audio: the fLaC sample entry carries dfLa metadata, and the audio track reconstructs a native FLAC stream.',
    tags: ['mp4', 'avc', 'flac', 'container'],
  },
  {
    id: 'webm-vp9-opus',
    fileName: 'sample-webm.webm',
    group: 'video',
    title: 'WebM: VP9 + Opus',
    description:
      'A two-track WebM: profile-0 VP9 decodes with Image, Macroblocks, DCT, EC, Motion and Playback; Opus opens its own packet scopes.',
    tags: ['webm', 'mkv', 'vp9', 'opus', 'container'],
  },
  {
    id: 'webm-vp8-opus',
    fileName: 'sample-vp8.webm',
    group: 'video',
    title: 'WebM: VP8 + Opus',
    description:
      'A WebM with decodable VP8 and Opus. VP8 keyframes and inter frames open in Image, Motion and Playback; Opus opens its own packet scopes.',
    tags: ['webm', 'mkv', 'vp8', 'opus', 'container'],
  },
  {
    id: 'mkv-avc-opus',
    fileName: 'sample-mkv-avc.mkv',
    group: 'video',
    title: 'MKV: AVC + Opus',
    description:
      'Matroska with AVC and Opus: CodecPrivate carries avcC, so the CAVLC/CABAC codes tab, inline EC view, Motion and Playback serve the track as they do in MP4.',
    tags: ['mkv', 'avc', 'cabac', 'opus', 'container'],
  },
  {
    id: 'mkv-vp8-flac',
    fileName: 'sample-mkv-flac.mkv',
    group: 'video',
    title: 'MKV: VP8 + FLAC',
    description:
      'Matroska with VP8 video and FLAC audio. VP8 opens in Image/Motion/Playback; the FLAC track reconstructs a native stream from CodecPrivate.',
    tags: ['mkv', 'vp8', 'flac', 'container'],
  },
  {
    id: 'mkv-vp8-vorbis',
    fileName: 'sample-mkv-vorbis.mkv',
    group: 'video',
    title: 'MKV: VP8 + Vorbis',
    description:
      'Matroska with VP8 video and Vorbis audio. The Vorbis track opens its own floor/residue/codebook scopes from the Xiph-laced CodecPrivate headers.',
    tags: ['mkv', 'vp8', 'vorbis', 'container'],
  },
]

export function getSample(id: string): SampleInfo | undefined {
  return SAMPLES.find((s) => s.id === id)
}

/**
 * The sample's compressed bytes, fetched from `public/samples/` (a static
 * asset — same origin, nothing leaves the machine). Returns null for an
 * unknown id; rejects on a network failure.
 */
export async function fetchSampleBytes(id: string): Promise<Uint8Array | null> {
  const sample = getSample(id)
  if (!sample) return null
  const response = await fetch(`${import.meta.env.BASE_URL}samples/${sample.fileName}`)
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching samples/${sample.fileName}`)
  }
  return new Uint8Array(await response.arrayBuffer())
}