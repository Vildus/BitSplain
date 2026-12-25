/**
 * Built-in samples: the registry (metadata) plus on-demand fetching.
 *
 * The sample files live in `public/samples/` — real files with real
 * extensions, publicly visible, committed to the repo and served as
 * static assets. They are generated deterministically by
 * `scripts/generate-samples.mjs` (`npm run samples`) and fetched over
 * HTTP when a sample is selected — nothing is embedded in the bundle.
 */

export interface SampleInfo {
  id: string
  fileName: string
  title: string
  description: string
  tags: string[]
}

export const SAMPLES: SampleInfo[] = [
  {
    id: 'stored',
    fileName: 'sample-stored.txt.gz',
    title: 'Stored block',
    description:
      'Compressed with level 0: one BTYPE=00 (stored) block. See the raw bytes passed through verbatim.',
    tags: ['BTYPE=00', 'stored'],
  },
  {
    id: 'fixed',
    fileName: 'sample-fixed.txt.gz',
    title: 'Fixed Huffman codes',
    description:
      'Compressed with the Z_FIXED strategy: BTYPE=01, the pre-agreed RFC 1951 Huffman tables.',
    tags: ['BTYPE=01', 'fixed huffman'],
  },
  {
    id: 'dynamic',
    fileName: 'sample-dynamic.txt.gz',
    title: 'Dynamic Huffman codes',
    description:
      'The classic case: BTYPE=10 with code-length Huffman coding, repeat operators and LZ77 matches.',
    tags: ['BTYPE=10', 'dynamic huffman', 'LZ77'],
  },
  {
    id: 'multimember',
    fileName: 'sample-multimember.txt.gz',
    title: 'Multi-member gzip',
    description:
      'Two gzip members concatenated back to back, as produced by `cat a.gz b.gz > ab.gz`.',
    tags: ['multi-member'],
  },
  {
    id: 'headers',
    fileName: 'sample-headers.txt.gz',
    title: 'Full header (FNAME/FEXTRA/FCOMMENT/FHCRC)',
    description:
      'Hand-crafted header with every optional field set, including a header CRC16.',
    tags: ['FTEXT', 'FHCRC', 'FEXTRA', 'FNAME', 'FCOMMENT'],
  },
  {
    id: 'opus-tone',
    fileName: 'sample-tone.opus',
    title: 'Ogg Opus (CELT)',
    description:
      'A 3-second 440 Hz + 1320 Hz tone, encoded by ffmpeg\u2019s libopus (the reference) in restricted-lowdelay mode — pure CELT packets. Every Ogg page, the OpusHead/OpusTags fields and the packet index are scrubbable; the Audio tab decodes the whole stream in-browser — waveform plus the per-band energy map — and clicking either opens that packet\u2019s CELT decode.',
    tags: ['opus', 'CELT', 'Ogg'],
  },
  {
    id: 'mp3-tone',
    fileName: 'sample-tone.mp3',
    title: 'MP3 (Layer III)',
    description:
      'A 3-second 440 Hz + 1320 Hz tone, encoded by ffmpeg\u2019s libmp3lame (the reference) at 128 kbps. Frame headers, side info, scalefactors and every Huffman pair are scrubbable; the Spectrum tab shows each granule\u2019s 576 MDCT lines, the Bit Reservoir tab the borrow/spend ledger between frames, and the Audio tab the synthesized waveform.',
    tags: ['mp3', 'Layer III', 'Huffman'],
  },
  {
    id: 'mp3-chords',
    fileName: 'sample-chords.mp3',
    title: 'MP3: chords (joint stereo VBR)',
    description:
      'A stereo chord clip in joint-stereo VBR — the frames vary in size, the bit reservoir swings, and mid/side + intensity stereo unmatrix the channels. Watch the reservoir\u2019s main_data_begin walk backwards through earlier frames\u2019 leftovers.',
    tags: ['mp3', 'joint stereo', 'VBR'],
  },
  {
    id: 'aac-tone',
    fileName: 'sample-tone.aac',
    title: 'AAC-LC (ADTS)',
    description:
      'A 3-second AAC-LC stream in ADTS framing, encoded by ffmpeg’s native AAC encoder. Each ADTS header, raw_data_block element, ICS, section, scalefactor and spectral Huffman tuple is scrubbable; the Audio tab plays the synthesized waveform and the Spectrum tab shows the actual dequantized MDCT coefficient buffer.',
    tags: ['aac', 'AAC-LC', 'ADTS', 'Huffman'],
  },
  {
    id: 'mp4-aac',
    fileName: 'sample-aac.mp4',
    title: 'MP4: AAC-LC audio',
    description:
      'AAC-LC access units in an MP4 container: the esds descriptor carries the AudioSpecificConfig and the edit list trims encoder priming. Opening the audio track presents the same AAC scopes as the ADTS file — configuration, syntax steps, spectrum and waveform — over the sample table’s byte ranges.',
    tags: ['mp4', 'aac', 'AAC-LC', 'container'],
  },
  {
    id: 'mkv-aac',
    fileName: 'sample-aac.mkv',
    title: 'MKV: AAC-LC audio',
    description:
      'AAC-LC access units in Matroska: the CodecPrivate IS the AudioSpecificConfig, and the track’s blocks are the raw access units at their original file offsets. The AAC scope decodes them with the same timeline as ADTS.',
    tags: ['mkv', 'aac', 'AAC-LC', 'container'],
  },
  {
    id: 'opus-speech',
    fileName: 'sample-speech.opus',
    title: 'Ogg Opus (SILK)',
    description:
      'A 3-second speech-like tone, encoded by ffmpeg\u2019s libopus in voip mode at 16 kbps — pure SILK packets, the speech half of Opus. The VAD/LBRR flags of every payload are decoded as steps (the full SILK decode — gains, LSF, pitch, excitation — is coming); the Audio tab keeps it silent for now.',
    tags: ['opus', 'SILK', 'Ogg'],
  },
  {
    id: 'zip-mixed',
    fileName: 'sample-mixed.zip',
    title: 'ZIP archive (mixed)',
    description:
      'A real zip made with Python\u2019s zipfile: DEFLATE entries, a stored entry, a directory, a UTF-8 name, entry comments and an archive comment. Entries decode on demand when you click them.',
    tags: ['zip', 'stored', 'DEFLATE', 'UTF-8', 'comments'],
  },
  {
    id: 'zip-methods',
    fileName: 'sample-methods.zip',
    title: 'ZIP archive (six compression methods)',
    description:
      'One archive, six entries — one for every supported compression method: stored, DEFLATE, bzip2, LZMA, zstd and xz. Open each entry and the workbench becomes that codec: the BWT tab for bzip2, FSE tables for zstd, the probability model for LZMA.',
    tags: ['zip', 'bzip2', 'LZMA', 'zstd', 'xz', 'DEFLATE'],
  },
  {
    id: 'zstd-dynamic',
    fileName: 'sample-dynamic.txt.zst',
    title: 'Zstandard (FSE + Huffman)',
    description:
      'Made by the reference zstd CLI: Huffman-coded literals, three FSE sequence tables, repeat offsets and an XXH64 checksum. Watch the state machines decode sequence by sequence.',
    tags: ['zstd', 'FSE', 'Huffman', 'sequences'],
  },
  {
    id: 'zstd-rle',
    fileName: 'sample-runs.txt.zst',
    title: 'Zstandard (long runs)',
    description:
      'A 35,000-byte run of the same byte: the whole block is two sequences, one covering ~35,000 bytes with a distance-1 repeat offset — run-length via LZ mechanics.',
    tags: ['zstd', 'runs', 'repeat offsets'],
  },
  {
    id: 'png-photo',
    fileName: 'sample-photo.png',
    title: 'PNG (RGBA, all filters)',
    description:
      'A 64×48 RGBA gradient image using all five scanline filters — watch the image paint scanline by scanline as the DEFLATE stream decodes, with the zlib header and Adler-32 verified.',
    tags: ['png', 'RGBA', 'filters'],
  },
  {
    id: 'png-palette',
    fileName: 'sample-palette.png',
    title: 'PNG (palette + tRNS)',
    description:
      'Indexed colour with a 16-entry palette and per-index transparency (tRNS) — see PLTE swatches and palette lookups.',
    tags: ['png', 'palette', 'tRNS'],
  },
  {
    id: 'png-interlaced',
    fileName: 'sample-interlaced.png',
    title: 'PNG (Adam7 interlaced)',
    description:
      'Interlaced greyscale image: seven Adam7 passes fill in the picture progressively, pixels landing at their true positions.',
    tags: ['png', 'Adam7', 'interlaced'],
  },
  {
    id: 'lzma-text',
    fileName: 'sample-lzma.txt.lzma',
    title: 'LZMA stream (.lzma)',
    description:
      'One range-coded stream, end-marker terminated. Every binary decision — probability before → after — is a step.',
    tags: ['lzma', 'range coder'],
  },
  {
    id: 'xz-text',
    fileName: 'sample-lzma.txt.xz',
    title: 'XZ with CRC32',
    description:
      'The xz container around LZMA2: stream header, one block, index, footer — with a CRC32 check.',
    tags: ['xz', 'lzma2', 'crc32'],
  },
  {
    id: 'xz-crc64',
    fileName: 'sample-lzma-crc64.txt.xz',
    title: 'XZ with CRC64',
    description:
      "Same content compressed with xz's default check: CRC64 over each block's uncompressed data.",
    tags: ['xz', 'crc64'],
  },
  {
    id: 'xz-sha256',
    fileName: 'sample-lzma-sha256.txt.xz',
    title: 'XZ with SHA-256',
    description: 'The strongest check: a 32-byte SHA-256 digest per block.',
    tags: ['xz', 'sha256'],
  },
  {
    id: 'xz-multiblock',
    fileName: 'sample-lzma-multiblock.txt.xz',
    title: 'Multi-block XZ',
    description:
      'Compressed with --block-size: several independent LZMA2 blocks, each with its own dictionary and check.',
    tags: ['xz', 'multi-block'],
  },
  {
    id: 'flac-chords',
    fileName: 'sample-chords.flac',
    title: 'FLAC: a chord progression',
    description:
      'Stereo 44.1 kHz/16-bit music-like clip. LPC prediction + Rice-coded residuals; every decoded sample is a timeline step.',
    tags: ['flac', 'lpc', 'stereo'],
  },
  {
    id: 'flac-sweep',
    fileName: 'sample-sweep.flac',
    title: 'FLAC: a frequency sweep',
    description:
      'A mono sine sweep — smooth curves are what the fixed and linear predictors are built for.',
    tags: ['flac', 'prediction'],
  },
  {
    id: 'flac-silence',
    fileName: 'sample-silence.flac',
    title: 'FLAC: digital silence',
    description:
      'Constant subframes: one value codes a whole block of samples. See the Audio tab stay flat and the step count collapse.',
    tags: ['flac', 'constant'],
  },
  {
    id: 'flac-noise',
    fileName: 'sample-noise.flac',
    title: 'FLAC: noise',
    description:
      'Incompressible noise — verbatim subframes store the raw samples, and the Audio tab fills in fast.',
    tags: ['flac', 'verbatim'],
  },
  {
    id: 'bzip2-text',
    fileName: 'sample-bzip2.txt.bz2',
    title: 'bzip2 (BWT + MTF)',
    description:
      'Made by the reference bzip2 CLI: one block through all four stages — RLE1, Burrows-Wheeler, move-to-front, RUNA/RUNB runs and rotating Huffman tables.',
    tags: ['bzip2', 'bwt', 'mtf'],
  },
  {
    id: 'bzip2-runs',
    fileName: 'sample-bzip2-runs.txt.bz2',
    title: 'bzip2 (long runs)',
    description:
      'Runs of identical bytes: watch RLE1 collapse them to 4+count headers before the BWT, then RUNA/RUNB digits fold them again after move-to-front.',
    tags: ['bzip2', 'runs', 'rle'],
  },
  {
    id: 'bzip2-multiblock',
    fileName: 'sample-bzip2-multiblock.txt.bz2',
    title: 'Multi-block bzip2',
    description:
      'Compressed with -1: the 100 KB block limit splits the input into several independent blocks, each with its own BWT and tables.',
    tags: ['bzip2', 'multi-block'],
  },
  {
    id: 'gif-static',
    fileName: 'sample-static.gif',
    title: 'GIF: static image',
    description:
      'A PIL-encoded still GIF: global palette, one frame of LZW codes. Watch the Image tab paint as codes decode and the LZW tab build the dictionary.',
    tags: ['gif', 'lzw'],
  },
  {
    id: 'webp-photo',
    fileName: 'sample-photo.webp',
    title: 'WebP: lossless photo',
    description:
      'A cwebp-encoded lossless photo: predictor + cross-color transforms, spatially-variant prefix codes, a color cache and 2D LZ77 distances. The Image tab paints row by row and explains each pixel\u2019s prediction on hover; toggle the residual view to see what the entropy coder actually coded.',
    tags: ['webp', 'vp8l', 'predictor'],
  },
  {
    id: 'webp-lossy',
    fileName: 'sample-lossy.webp',
    title: 'WebP: lossy photo',
    description:
      'The same photo through cwebp -q 75: a VP8 keyframe — every field and mode decoded through the boolean arithmetic coder, DCT coefficient tokens, the Y2 Walsh\u2013Hadamard luma DCs, and the in-loop deblocking filter. The decode is bit-exact with dwebp.',
    tags: ['webp', 'vp8', 'lossy', 'dct'],
  },
  {
    id: 'webp-lossy-alpha',
    fileName: 'sample-lossy-alpha.webp',
    title: 'WebP: lossy photo with alpha',
    description:
      'The same photo, lossy, with a transparent cut-out: the color is a VP8 keyframe and the alpha plane rides in the ALPH chunk — a second, whole VP8L-coded image that decodes first (file order). Watch the alpha channel decode symbol by symbol, then paint row by row as grayscale, then composite onto the image.',
    tags: ['webp', 'vp8', 'lossy', 'vp8l', 'alpha'],
  },
  {
    id: 'webp-anim',
    fileName: 'sample-anim.webp',
    title: 'WebP: animation',
    description:
      'Three frames through the compositor\'s every rule: a lossy full-canvas keep, a lossy frame with an ALPH alpha channel (blended, then disposed to background), and a lossless partial frame offset on the canvas (no blending). Open frames from the sidebar or the scrubber; the canvas view shows the compositor\'s buffer with each frame\'s decode painting onto it row by row. Bit-exact with libwebp\'s anim_dump.',
    tags: ['webp', 'vp8', 'vp8l', 'animation', 'alpha'],
  },
  {
    id: 'mp4-baseline',
    fileName: 'sample-mp4.mp4',
    title: 'MP4: AVC video',
    description:
      'A four-frame baseline-profile video: the ISO-BMFF box tree walks box by box (moov, the tracks, the sample tables, the avcC record with the SPS and PPS), the sidebar\'s tree mirrors it and jumps anywhere, and the video track\'s samples — extracted byte-exactly, verified against ffmpeg\'s elementary stream — list with their I-frames marked. Every sample decodes: the I-frame\'s CAVLC intra walk and the P frames\' CAVLC inter walk (mb_skip_run runs, Exp-Golomb mvd reads, the Table 9-4 inter CBP) — byte-exact with ffmpeg\'s decode, and the P frames carry the Motion tab\'s vector map.',
    tags: ['mp4', 'avc', 'cavlc', 'container'],
  },
  {
    id: 'mp4-cabac',
    fileName: 'sample-mp4-cabac.mp4',
    title: 'MP4: CABAC video',
    description:
      'The same four-frame testsrc2 video as the baseline sample, but high profile: the macroblock layer is CABAC — context-adaptive binary arithmetic coding. Click the I-frame in the sidebar and the slice decodes with the arithmetic engine: every macroblock\'s bins (mb_type, the prediction modes, the coded-block flags, the significance map, the levels) walk in engine order, and the frame reconstructs byte-exactly with ffmpeg\'s decode — the Image tab paints it row by row, deblocked picture first.',
    tags: ['mp4', 'avc', 'cabac', 'container'],
  },
  {
    id: 'webm-vp9-opus',
    fileName: 'sample-webm.webm',
    title: 'WebM: VP9 video + Opus audio',
    description:
      'A Matroska/WebM file: the EBML element tree walks level by level (the header, the Segment, the Info and Tracks, one step per Cluster), the track-first sidebar lists every track with its codec capability chip — the VP9 video track honestly reads unsupported, the Opus audio track opens as a full Opus scope (its CodecPrivate IS an OpusHead and its blocks are the packets) on the Audio tab.',
    tags: ['webm', 'mkv', 'ebml', 'opus', 'container'],
  },
  {
    id: 'webm-vp8-opus',
    fileName: 'sample-vp8.webm',
    title: 'WebM: VP8 video + Opus audio',
    description:
      'A Matroska/WebM file with a decodable VP8 video track: keyframes and inter frames decode through the same frame decoder the WebP lossy image uses — the Image tab shows the frame strip, AVC-order pipeline views (final, pre-filter, prediction, residual, Y/Cb/Cr), reference-role views and the motion-vector overlay; the Macroblocks/DCT/EC tabs walk the boolean coder and the tokens, the Motion tab shows 1/8-pel vectors and reference anatomy, and the Playback tab decodes a window with shown-frame thumbnails.',
    tags: ['webm', 'mkv', 'vp8', 'opus', 'container'],
  },
  {
    id: 'mkv-avc-opus',
    fileName: 'sample-mkv-avc.mkv',
    title: 'MKV: AVC video + Opus audio',
    description:
      'A Matroska file with a decodable AVC track: the CodecPrivate IS an avcC record, so the whole AVC machinery — the CABAC/CABAC-or-CAVLC codes tab with the inline EC view, the Motion tab, the Image tab, the Playback player — serves the Matroska track exactly as it serves an MP4\'s. The ffprobe packet list pins the sample tables.',
    tags: ['mkv', 'avc', 'cabac', 'opus', 'container'],
  },
  {
    id: 'mkv-vp8-flac',
    fileName: 'sample-mkv-flac.mkv',
    title: 'MKV: VP8 video + FLAC audio',
    description:
      'A Matroska file with two decodable tracks: the VP8 keyframes open in the Image tab, and the FLAC audio track opens as a native FLAC scope — its CodecPrivate is the STREAMINFO metadata, and the frames reconstruct the stream the Audio tab decodes (byte-exact with ffmpeg). The two scopes are exclusive; the breadcrumb pops each.',
    tags: ['mkv', 'vp8', 'flac', 'audio', 'container'],
  },
  {
    id: 'mp4-flac',
    fileName: 'sample-mp4-flac.mp4',
    title: 'MP4: AVC video + FLAC audio',
    description:
      'An MP4 with a FLAC audio track: the fLaC sample entry carries the dfLa metadata box, and the Audio tab reconstructs the native FLAC stream (CodecPrivate gold) and decodes it — the same machinery the MKV track uses, byte-exact with ffmpeg.',
    tags: ['mp4', 'avc', 'flac', 'audio', 'container'],
  },
  {
    id: 'webp-palette',
    fileName: 'sample-palette.webp',
    title: 'WebP: palette image',
    description:
      'A 5-color image: the color-indexing transform bundles two pixels per green byte (2 bits each), then entropy-codes the indices. Compare the final and residual views on the Image tab.',
    tags: ['webp', 'vp8l', 'palette'],
  },
  {
    id: 'webp-tiny',
    fileName: 'sample-tiny.webp',
    title: 'WebP: tiny image',
    description:
      'A 2\u00d72 image: single-leaf prefix codes that read their symbols with ZERO bits — the whole pixel data is almost empty. The clearest possible view of how spatial coding degenerates for trivial images.',
    tags: ['webp', 'vp8l', 'simple codes'],
  },
  {
    id: 'webp-groups',
    fileName: 'sample-groups.webp',
    title: 'WebP: spatially variant codes',
    description:
      'Two very different halves: the entropy image carves the picture into blocks, each decoded through its own prefix code group. Scrub the pixels and watch the Blocks & Codes selection hop between groups; the Image tab\u2019s view chips switch to the entropy image itself.',
    tags: ['webp', 'vp8l', 'meta-huffman'],
  },
  {
    id: 'gif-interlaced',
    fileName: 'sample-interlaced.gif',
    title: 'GIF: interlaced',
    description:
      'Interlace: the LZW stream delivers rows in four passes (0,8,16… / 4,12… / 2,6… / 1,3,5…) — the Image tab shows the passes filling in.',
    tags: ['gif', 'interlace'],
  },
  {
    id: 'gif-animated',
    fileName: 'sample-animated.gif',
    title: 'GIF: animation',
    description:
      'Six frames with delays, transparency and disposal — a bouncing ball over banded background. ▶ plays it with the real frame delays.',
    tags: ['gif', 'animation', 'disposal'],
  },
  {
    id: '7z-solid',
    fileName: 'sample-solid.7z',
    title: '7z: solid LZMA archive',
    description:
      'A solid archive: all files concatenated into ONE folder compressed with LZMA, then sliced back into files by size. Watch the end header decode first — it is itself an LZMA stream.',
    tags: ['7z', 'lzma', 'solid'],
  },
  {
    id: '7z-nonsolid',
    fileName: 'sample-nonsolid.7z',
    title: '7z: non-solid LZMA2 archive',
    description:
      'Non-solid: one folder per file, LZMA2-coded. Open each file to decode its folder; the Model tab shows the probability grids adapting.',
    tags: ['7z', 'lzma2', 'folders'],
  },
  {
    id: 'jpeg-photo',
    fileName: 'sample-photo.jpg',
    title: 'JPEG: gradient photo',
    description:
      'A baseline JPEG at quality 85: DCT coefficients, Huffman tables, quantization — decoded byte-exact against libjpeg. The Image tab reconstructs it block by block with Y/Cb/Cr channel views.',
    tags: ['jpeg', 'dct', 'ycbcr'],
  },
  {
    id: 'jpeg-edges',
    fileName: 'sample-edges.jpg',
    title: 'JPEG: hard edges, 4:2:0',
    description:
      'Sharp color edges at 4:2:0 subsampling — watch the chroma smear in the Cb/Cr views and the ringing in the DCT coefficients.',
    tags: ['jpeg', 'subsampling'],
  },
  {
    id: 'jpeg-progressive',
    fileName: 'sample-progressive.jpg',
    title: 'JPEG: progressive (SOF2)',
    description:
      'The same photo re-sliced into up to a dozen scans: DC first, then AC bands of the zigzag, then bit-by-bit refinement passes. Scrub the scans to watch the image sharpen.',
    tags: ['jpeg', 'progressive', 'spectral selection', 'successive approximation'],
  },
  {
    id: 'jpeg-gray',
    fileName: 'sample-gray.jpg',
    title: 'JPEG: grayscale',
    description:
      'A single-component JPEG: one Y plane, one quantization table, the purest DCT pipeline.',
    tags: ['jpeg', 'grayscale'],
  },
  {
    id: 'zip-streamed',
    fileName: 'sample-streamed.zip',
    title: 'Streamed ZIP (data descriptor)',
    description:
      'Hand-crafted zip whose entry defers CRC and sizes to a data descriptor after the data (flag bit 3) — how streaming zippers write when they cannot seek back.',
    tags: ['zip', 'data descriptor', 'streaming'],
  },
  {
    id: 'brotli-text',
    fileName: 'sample-brotli.txt.br',
    title: 'Brotli (q11)',
    description:
      'Reference-implementation brotli at quality 11: complex Huffman codes read through the code-length meta-code, context-modeled literals and static-dictionary matches with word transforms.',
    tags: ['brotli', 'huffman', 'dictionary', 'context'],
  },
  {
    id: 'brotli-dictionary',
    fileName: 'sample-brotli-dict.txt.br',
    title: 'Brotli dictionary transforms',
    description:
      'Common dictionary words in four surface forms — UPPERCASE, Capitalized, punctuated and plain — so most copies resolve to static dictionary words through the 121 prefix/omit/case transforms.',
    tags: ['brotli', 'dictionary', 'transforms'],
  },
  {
    id: 'brotli-simple',
    fileName: 'sample-brotli-simple.txt.br',
    title: 'Brotli simple codes',
    description:
      'A tiny stream at quality 9 whose Huffman trees are simple codes: up to four symbols read verbatim instead of a code-length description.',
    tags: ['brotli', 'simple code'],
  },
  {
    id: 'brotli-blocks',
    fileName: 'sample-brotli-blocks.bin.br',
    title: 'Brotli block switching',
    description:
      '432 KB of alternating repetitive text, periodic bytes and constant runs: the encoder splits the literals into several block types, each with its own Huffman trees and context modes.',
    tags: ['brotli', 'block switch', 'meta-blocks'],
  },
  {
    id: '7z-bcj',
    fileName: 'sample-7z-bcj.7z',
    title: '7z: Delta + BCJ filter chain',
    description:
      'Real x86 machine code through a three-coder chain: LZMA2 decompresses, then the BCJ filter converts call/jump targets to absolute, then Delta smooths the residue. The folder header lists the coders in decode order.',
    tags: ['7z', 'bcj', 'delta filter'],
  },
  {
    id: 'xz-delta',
    fileName: 'sample-xz-delta.bin.xz',
    title: 'xz: delta filter',
    description:
      'A smooth wave table compressed with the delta filter (distance 4): each byte becomes the difference to the byte 4 back, turning the ramp into tiny residuals that LZMA2 compresses to almost nothing.',
    tags: ['xz', 'delta filter'],
  },
  {
    id: 'xz-x86',
    fileName: 'sample-xz-x86.bin.xz',
    title: 'xz: x86 BCJ filter',
    description:
      'Real x86 machine code through the x86 BCJ filter: every E8/E9 call and jump has its 32-bit relative target converted to absolute — hundreds of branch conversions, each one a step.',
    tags: ['xz', 'bcj', 'x86'],
  },
  {
    id: 'lz4-text',
    fileName: 'sample-lz4.txt.lz4',
    title: 'LZ4',
    description:
      'Reference-CLI LZ4: token bytes with literal-run and match nibbles, 255-terminated length extensions, 16-bit offsets and overlapping matches — the most literal compression format there is.',
    tags: ['lz4', 'lz77', 'token'],
  },
  {
    id: 'lz4-runs',
    fileName: 'sample-lz4-runs.bin.lz4',
    title: 'LZ4 runs',
    description:
      'A long run of one byte: the match copies with offset 1, overlapping itself — the copy source is inside the destination it is still writing.',
    tags: ['lz4', 'overlapping match'],
  },
  {
    id: 'lz4-stored',
    fileName: 'sample-lz4-stored.bin.lz4',
    title: 'LZ4 stored blocks',
    description:
      'Incompressible input: the frame stores it raw (the block size word sets bit 31) rather than paying the token overhead.',
    tags: ['lz4', 'stored block'],
  },
  {
    id: 'lz4-multiblock',
    fileName: 'sample-lz4-multiblock.txt.lz4',
    title: 'LZ4 multi-block',
    description:
      'Over 64 KB split into several blocks at the -B4 setting — pick one in the sidebar to jump to its commands.',
    tags: ['lz4', 'blocks'],
  },
  {
    id: 'brotli-multiblock',
    fileName: 'sample-brotli-multiblock.txt.br',
    title: 'Brotli multi meta-block',
    description:
      'Quality 1 splits the stream into several meta-blocks — each rebuilds its own Huffman trees from scratch. Pick one in the sidebar to inspect its tables.',
    tags: ['brotli', 'meta-blocks'],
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
