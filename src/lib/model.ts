/**
 * Structural model of a decoded file, aggregated from the flat step log.
 *
 * `decodeAll` drains the step generator, replays the output bytes from the
 * steps themselves (single source of truth), and builds the member/block
 * tree that the UI navigates.
 */
import type { HuffmanTableInfo } from './huffman'
import type { DecodeOptions } from './gzip/decode-gzip'
import { decodeGzipSteps } from './gzip/decode-gzip'
import type { BlockStats, DecodeStep } from './steps'
import { stepOutputRange } from './steps'
import { BYTE_INDEX_MAX_OUTPUT } from './limits'
import { interlaceDest } from './gif/interlace'
import { brotliDictionary, transformDictionaryWord } from './brotli/dictionary'

export interface BlockTables {
  hlit?: number
  hdist?: number
  hclen?: number
  cl?: HuffmanTableInfo
  litlen?: HuffmanTableInfo
  dist?: HuffmanTableInfo
}

export interface BlockModel {
  memberIndex: number
  index: number
  type: 'stored' | 'fixed' | 'dynamic'
  final: boolean
  bitStart: number
  bitEnd: number
  outputStart: number
  outputEnd: number
  /** Step log range [stepStart, stepEnd) — inclusive start, exclusive end. */
  stepStart: number
  stepEnd: number
  stats: BlockStats
  tables: BlockTables
}

export interface GzipHeaderInfo {
  magic: [number, number]
  cm: number
  flg: number
  flags: { ftext: boolean; fhcrc: boolean; fextra: boolean; fname: boolean; fcomment: boolean }
  mtime: number
  xfl: number
  os: number
  extra?: { xlen: number; data: number[] }
  fileName?: string
  comment?: string
  fhcrc?: number
}

export interface GzipTrailerInfo {
  byteStart: number
  crcExpected: number
  crcActual: number
  crcOk: boolean
  isizeExpected: number
  isizeActual: number
  isizeOk: boolean
}

export interface MemberModel {
  index: number
  byteStart: number
  byteEnd: number
  headerEndByte: number
  header?: GzipHeaderInfo
  trailer?: GzipTrailerInfo
  blocks: BlockModel[]
  outputStart: number
  outputEnd: number
  /** Step log range [stepStart, stepEnd). */
  stepStart: number
  stepEnd: number
  error?: string
}

export interface FileModel {
  kind: 'gzip'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  members: MemberModel[]
  /** Full decoded output of all members concatenated. */
  output: Uint8Array
  /** Global (non-member) error, e.g. trailing garbage. */
  error?: string
}

/** Any decoded file, regardless of container format. */
export type LoadedFileModel =
  | FileModel
  | import('./zip/zip-model').ZipFileModel
  | import('./zstd/zstd-model').ZstdFileModel
  | import('./png/png-model').PngFileModel
  | import('./lzma/lzma-model').LzmaFileModel
  | import('./xz/xz-model').XzFileModel
  | import('./flac/flac-model').FlacFileModel
  | import('./bzip2/bzip2-model').BzFileModel
  | import('./gif/gif-model').GifFileModel
  | import('./7z/7z-model').SevenzFileModel
  | import('./jpeg/jpeg-model').JpegFileModel
  | import('./brotli/brotli-model').BrotliFileModel
  | import('./lz4/lz4-model').Lz4FileModel
  | import('./opus/opus-model').OpusFileModel
  | import('./vorbis/vorbis-model').VorbisFileModel
  | import('./webp/webp-model').WebpFileModel
  | import('./mp3/mp3-model').Mp3FileModel
  | import('./aac/aac-model').AacFileModel
  | import('./mp4/mp4-model').Mp4FileModel
  | import('./avif/avif-model').AvifFileModel
  | import('./mkv/mkv-model').MkvFileModel

export interface OutputMeta {
  /** Index of the step that produced each output byte. */
  byteStepIndex: Uint32Array
  /** 1 if the byte came from a back-reference match (vs a literal/stored copy). */
  byteIsMatch: Uint8Array
}

/** Rebuild the decoded output purely from the step log (validates the log too). */
export function replayOutput(bytes: Uint8Array, steps: DecodeStep[]): Uint8Array {
  let out = new Uint8Array(estimateOutputLength(steps))
  let len = 0
  let currentLiterals: Uint8Array | null = null
  /**
   * zstd Huffman literals: the aggregate literals-section step only
   * exists for raw/RLE blocks — Huffman blocks decode symbol by symbol,
   * so the literals buffer is reassembled from the per-literal steps
   * (each carries its absolute position in the buffer, across the
   * interleaved streams) and materialized when a sequence reads it.
   */
  let assembledLiterals: number[] | null = null
  let assembledDirty = false
  const materializeLiterals = () => {
    if (assembledDirty && assembledLiterals) {
      currentLiterals = new Uint8Array(assembledLiterals)
      assembledDirty = false
    }
  }
  /** GIF: interlace map of the frame whose code steps are being replayed. */
  let gifInterlace: Int32Array | null = null
  const pushByte = (b: number) => {
    if (len >= out.length) grow(1)
    out[len++] = b
  }
  const grow = (extra: number) => {
    if (len + extra <= out.length) return
    let capacity = out.length
    while (capacity < len + extra) capacity = Math.max(capacity * 2, 64)
    const grown = new Uint8Array(capacity)
    grown.set(out.subarray(0, len))
    out = grown
  }

  for (const step of steps) {
    switch (step.type) {
      case 'deflate:token:literal':
        // The symbol IS the byte for literals (0-255).
        pushByte(step.symbol)
        break
      case 'deflate:token:match': {
        if (len + step.length > out.length) grow(step.length)
        const src = len - step.distance
        for (let i = 0; i < step.length; i++) out[len + i] = out[src + i]!
        len += step.length
        break
      }
      case 'deflate:stored-copy': {
        const src = bytes.subarray(step.byteOffset, step.byteOffset + step.length)
        grow(src.length)
        out.set(src, len)
        len += src.length
        break
      }
      case 'zstd:literals-section':
        currentLiterals = step.literals ?? null
        break
      case 'zstd:block-header':
        // A new block's literals buffer starts fresh.
        assembledLiterals = null
        assembledDirty = false
        break
      case 'zstd:literal':
        assembledLiterals ??= []
        assembledLiterals[step.position] = step.symbol
        assembledDirty = true
        break
      case 'zstd:raw-block': {
        const src = bytes.subarray(step.byteOffset, step.byteOffset + step.length)
        grow(src.length)
        out.set(src, len)
        len += src.length
        break
      }
      case 'zstd:rle-block': {
        grow(step.count)
        out.fill(step.byte, len, len + step.count)
        len += step.count
        break
      }
      case 'zstd:sequence': {
        materializeLiterals()
        if (currentLiterals) {
          const lit = currentLiterals.subarray(
            step.literalStart,
            step.literalStart + step.literalsLength,
          )
          grow(lit.length)
          out.set(lit, len)
          len += lit.length
        } else if (step.literalsLength > 0) {
          throw new Error('replay: sequence before its literals section')
        }
        const extra = step.matchLength - (out.length - len)
        if (extra > 0) grow(extra)
        const src = len - step.offset
        for (let i = 0; i < step.matchLength; i++) out[len + i] = out[src + i]!
        len += step.matchLength
        break
      }
      case 'zstd:trailing-literals': {
        materializeLiterals()
        if (currentLiterals) {
          const lit = currentLiterals.subarray(step.literalStart, step.literalStart + step.length)
          grow(lit.length)
          out.set(lit, len)
          len += lit.length
        }
        break
      }
      case 'lzma:literal':
        pushByte(step.byte)
        break
      case 'xz:filter-branch':
      case 'xz:filter-delta': {
        // Overwrite the pre-filter bytes the LZMA2 steps wrote —
        // later writes win, so the log stays the single source of
        // truth for the post-filter output.
        grow(step.bytes.length)
        out.set(step.bytes, step.outputStart)
        len = Math.max(len, step.outputStart + step.bytes.length)
        break
      }
      case 'lzma:match': {
        if (len + step.length > out.length) grow(step.length)
        const src = len - (step.distance + 1)
        for (let i = 0; i < step.length; i++) out[len + i] = out[src + i]!
        len += step.length
        break
      }
      case 'lz4:literals':
      case 'lz4:raw-block': {
        const src = bytes.subarray(step.byteOffset, step.byteOffset + step.length)
        grow(src.length)
        out.set(src, len)
        len += src.length
        break
      }
      case 'lz4:match': {
        const extra = step.length - (out.length - len)
        if (extra > 0) grow(extra)
        const src = len - step.offset
        for (let i = 0; i < step.length; i++) out[len + i] = out[src + i]!
        len += step.length
        break
      }
      case 'br:literal':
        pushByte(step.byte)
        break
      case 'br:copy': {
        const extra = step.length - (out.length - len)
        if (extra > 0) grow(extra)
        const src = len - step.distance
        for (let i = 0; i < step.length; i++) out[len + i] = out[src + i]!
        len += step.length
        break
      }
      case 'br:uncompressed': {
        const src = bytes.subarray(step.bitStart / 8, step.bitEnd / 8)
        grow(src.length)
        out.set(src, len)
        len += src.length
        break
      }
      case 'br:dictionary': {
        const dict = brotliDictionary()
        const word = dict.subarray(step.wordOffset, step.wordOffset + step.wordLength)
        const produced =
          step.transformIndex === 0 ? word : transformDictionaryWord(word, step.transformIndex)
        grow(produced.length)
        out.set(produced, len)
        len += produced.length
        break
      }
      case 'jpeg:dc':
      case 'jpeg:ac':
      case 'jpeg:refine-dc':
      case 'jpeg:refine-bit':
        if (step.coefficientAt >= 0) {
          grow(step.coefficientAt + 2)
          out[step.coefficientAt] = step.value & 0xff
          out[step.coefficientAt + 1] = (step.value >> 8) & 0xff
          len = Math.max(len, step.coefficientAt + 2)
        }
        break
      case '7z:copy-chunk':
        grow(step.outputStart + step.bytes.length)
        out.set(step.bytes, step.outputStart)
        len = Math.max(len, step.outputStart + step.bytes.length)
        break
      case 'lzma2:uncompressed-chunk': {        const src = bytes.subarray(step.byteOffset, step.byteOffset + step.length)
        grow(src.length)
        out.set(src, len)
        len += src.length
        break
      }
      case 'flac:sample': {
        const bpsBytes = step.outputEnd - step.outputStart
        const value = step.outputValue
        grow(bpsBytes)
        for (let b = 0; b < bpsBytes; b++) out[step.outputStart + b] = (value >> (8 * b)) & 0xff
        len = Math.max(len, step.outputEnd)
        break
      }
      case 'flac:constant': {
        const bpsBytes = step.bytesPerSample
        const stride = step.stride
        const value = step.outputValue ?? step.value
        grow(step.outputEnd - step.outputStart + bpsBytes)
        for (let i = 0; i < step.count; i++) {
          const at = step.outputStart + i * stride
          for (let b = 0; b < bpsBytes; b++) out[at + b] = (value >> (8 * b)) & 0xff
        }
        len = Math.max(len, step.outputEnd)
        break
      }
      case 'mp3:synthesis':
      case 'vorbis:synthesis':
      case 'aac:synthesis': {
        // The step's Int16 PCM payload, as little-endian bytes (the
        // platform is little-endian; write explicitly to be safe).
        const src = step.pcm
        grow(step.outputStart + src.byteLength)
        for (let i = 0; i < src.length; i++) {
          const v = src[i]!
          out[step.outputStart + 2 * i] = v & 0xff
          out[step.outputStart + 2 * i + 1] = (v >> 8) & 0xff
        }
        len = Math.max(len, step.outputStart + src.byteLength)
        break
      }
      case 'gif:frame-start':
        // Track the interlace mapping for the frame's code steps.
        gifInterlace = step.interlaced ? interlaceDest(step.width, step.height) : null
        break
      case 'gif:code': {
        const extra = step.pixels.length
        grow(extra)
        if (gifInterlace) {
          for (let i = 0; i < step.pixels.length; i++) {
            const raster = gifInterlace[step.decodeStart + i]!
            out[raster] = step.pixels[i]!
          }
        } else {
          out.set(step.pixels, step.decodeStart)
        }
        len = Math.max(len, step.decodeStart + step.pixels.length)
        break
      }
      case 'bz:rle-run':
        grow(step.outputEnd)
        out.fill(step.byte, step.outputStart, step.outputEnd)
        len = Math.max(len, step.outputEnd)
        break
      case 'bz:rle-copy': {
        grow(step.outputEnd)
        out.set(step.bytes, step.outputStart)
        len = Math.max(len, step.outputEnd)
        break
      }
      case 'webp:pixel:literal':
      case 'webp:pixel:cache': {
        // Main image only — sub-image pixels live on the model, not in
        // the output stream. Each pixel is 4 bytes, BGRA (LE of ARGB).
        if (step.image !== 'main' || step.outputStart === undefined) break
        const argb =
          step.type === 'webp:pixel:literal'
            ? (step.alpha << 24) | (step.red << 16) | (step.green << 8) | step.blue
            : step.argb
        grow(4)
        out[len++] = argb & 0xff
        out[len++] = (argb >>> 8) & 0xff
        out[len++] = (argb >>> 16) & 0xff
        out[len++] = (argb >>> 24) & 0xff
        break
      }
      case 'webp:pixel:copy': {
        if (step.image !== 'main' || step.outputStart === undefined) break
        const n = 4 * step.length
        const extra = n - (out.length - len)
        if (extra > 0) grow(extra)
        const src = len - step.distance * 4
        for (let i = 0; i < n; i++) out[len + i] = out[src + i]!
        len += n
        break
      }
    }
  }
  return out.subarray(0, len)
}

function estimateOutputLength(steps: DecodeStep[]): number {
  let total = 0
  for (const step of steps) {
    const range = stepOutputRange(step)
    if (range) total = Math.max(total, range[1])
  }
  return Math.max(total, 64)
}

/** Aggregate a structural FileModel from the flat step log. */
export function buildModel(
  bytes: Uint8Array,
  steps: DecodeStep[],
  fileName: string,
): FileModel {
  const members: MemberModel[] = []
  let currentMember: MemberModel | null = null
  let currentBlock: BlockModel | null = null
  let outputLen = 0
  let lastBitEnd = 0
  let globalError: string | undefined

  const openMember = (index: number, byteStart: number, stepIndex: number): MemberModel => {
    const member: MemberModel = {
      index,
      byteStart,
      byteEnd: byteStart,
      headerEndByte: byteStart,
      blocks: [],
      outputStart: outputLen,
      outputEnd: outputLen,
      stepStart: stepIndex,
      stepEnd: stepIndex,
    }
    members.push(member)
    return member
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    lastBitEnd = Math.max(lastBitEnd, step.bitEnd)

    switch (step.type) {
      case 'gzip:member-start': {
        currentMember = openMember(step.memberIndex, step.byteOffset, i)
        break
      }
      case 'gzip:header-field': {
        const member = currentMember
        if (!member) break
        const header: GzipHeaderInfo = (member.header ??= {
          magic: [0x1f, 0x8b],
          cm: 8,
          flg: 0,
          flags: { ftext: false, fhcrc: false, fextra: false, fname: false, fcomment: false },
          mtime: 0,
          xfl: 0,
          os: 255,
        })
        switch (step.field) {
          case 'magic':
            header.magic = [step.raw[0]!, step.raw[1]!]
            break
          case 'cm':
            header.cm = step.value as number
            break
          case 'flg': {
            const flg = step.value as number
            header.flg = flg
            header.flags = {
              ftext: !!(flg & 0x01),
              fhcrc: !!(flg & 0x02),
              fextra: !!(flg & 0x04),
              fname: !!(flg & 0x08),
              fcomment: !!(flg & 0x10),
            }
            break
          }
          case 'mtime':
            header.mtime = step.value as number
            break
          case 'xfl':
            header.xfl = step.value as number
            break
          case 'os':
            header.os = step.value as number
            break
          case 'fextra':
            if (typeof step.value === 'number') {
              header.extra = { xlen: step.value, data: step.raw.slice(2) }
            }
            break
          case 'fname':
            header.fileName = step.value as string
            break
          case 'fcomment':
            header.comment = step.value as string
            break
          case 'fhcrc':
            header.fhcrc = step.value as number
            break
        }
        member.headerEndByte = Math.ceil(step.bitEnd / 8)
        member.stepEnd = i + 1
        break
      }
      case 'deflate:block-start': {
        const member = currentMember
        if (!member) break
        currentBlock = {
          memberIndex: step.memberIndex,
          index: step.blockIndex,
          type:
            step.blockType === 0 ? 'stored' : step.blockType === 1 ? 'fixed' : 'dynamic',
          final: step.final,
          bitStart: step.bitStart,
          bitEnd: step.bitEnd,
          outputStart: outputLen,
          outputEnd: outputLen,
          stepStart: i,
          stepEnd: i + 1,
          stats: { literals: 0, matches: 0, matchBytes: 0, outputBytes: 0 },
          tables: {},
        }
        member.blocks.push(currentBlock)
        break
      }
      case 'deflate:dynamic:counts': {
        const block = currentBlock
        if (!block) break
        block.tables.hlit = step.hlit
        block.tables.hdist = step.hdist
        block.tables.hclen = step.hclen
        break
      }
      case 'deflate:dynamic:cl-table': {
        if (currentBlock) currentBlock.tables.cl = step.table
        break
      }
      case 'deflate:table': {
        if (currentBlock) currentBlock.tables[step.which] = step.table
        break
      }
      case 'deflate:token:literal':
      case 'deflate:token:match':
      case 'deflate:stored-copy': {
        const range = stepOutputRange(step)!
        outputLen = Math.max(outputLen, range[1])
        if (currentBlock) currentBlock.stepEnd = i + 1
        if (currentMember) currentMember.stepEnd = i + 1
        break
      }
      case 'deflate:block-end': {
        const block = currentBlock
        const member = currentMember
        if (block) {
          block.stats = step.stats
          block.outputEnd = block.outputStart + step.stats.outputBytes
          block.bitEnd = step.bitEnd
          block.stepEnd = i + 1
        }
        if (member) member.stepEnd = i + 1
        currentBlock = null
        break
      }
      case 'gzip:trailer': {
        const member = currentMember
        if (member) {
          member.trailer = {
            byteStart: step.bitStart / 8,
            crcExpected: step.crcExpected,
            crcActual: step.crcActual,
            crcOk: step.crcOk,
            isizeExpected: step.isizeExpected,
            isizeActual: step.isizeActual,
            isizeOk: step.isizeOk,
          }
          member.stepEnd = i + 1
        }
        break
      }
      case 'gzip:member-end': {
        const member = currentMember
        if (member) {
          member.byteEnd = step.bitEnd / 8
          member.outputEnd = step.outputEnd
          member.stepEnd = i + 1
        }
        currentMember = null
        outputLen = Math.max(outputLen, step.outputEnd)
        break
      }
      case 'decode:error': {
        if (currentMember && step.stage === 'member decode') {
          currentMember.error = step.message
          currentMember.stepEnd = i + 1
          currentMember.outputEnd = outputLen
          currentMember.byteEnd = Math.ceil(step.bitEnd / 8)
          if (currentBlock) {
            currentBlock.stepEnd = i + 1
            currentBlock.outputEnd = outputLen
            currentBlock.bitEnd = step.bitEnd
          }
        } else {
          globalError = step.message
        }
        break
      }
    }
    // Every step inside an open structure extends its log range.
    if (currentMember) currentMember.stepEnd = i + 1
    if (currentBlock) currentBlock.stepEnd = i + 1
  }

  const output = replayOutput(bytes, steps)

  return {
    kind: 'gzip',
    fileName,
    fileSize: bytes.length,
    steps,
    members,
    output,
    error: globalError,
  }
}

/** Decode a whole file: drain the generator, aggregate the model. */
export function decodeAll(
  bytes: Uint8Array,
  fileName: string,
  options: DecodeOptions = {},
): FileModel {
  const steps: DecodeStep[] = []
  let globalError: string | undefined
  try {
    for (const step of decodeGzipSteps(bytes, options)) {
      steps.push(step)
    }
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'decoder',
      message: globalError,
      description: `Decoder crashed: ${globalError}`,
    })
  }
  const model = buildModel(bytes, steps, fileName)
  if (globalError && !model.error) model.error = globalError
  return model
}

/**
 * Aggregate BlockModels from a bare step log (used by zip entry decodes,
 * which have no member framing). Block `memberIndex` carries the owning
 * stream index (the zip entry).
 */
export function buildBlocksFromSteps(steps: DecodeStep[]): BlockModel[] {
  const blocks: BlockModel[] = []
  let current: BlockModel | null = null
  let outputLen = 0
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    switch (step.type) {
      case 'deflate:block-start': {
        current = {
          memberIndex: step.memberIndex,
          index: step.blockIndex,
          type: step.blockType === 0 ? 'stored' : step.blockType === 1 ? 'fixed' : 'dynamic',
          final: step.final,
          bitStart: step.bitStart,
          bitEnd: step.bitEnd,
          outputStart: outputLen,
          outputEnd: outputLen,
          stepStart: i,
          stepEnd: i + 1,
          stats: { literals: 0, matches: 0, matchBytes: 0, outputBytes: 0 },
          tables: {},
        }
        blocks.push(current)
        break
      }
      case 'deflate:dynamic:counts':
        if (current) {
          current.tables.hlit = step.hlit
          current.tables.hdist = step.hdist
          current.tables.hclen = step.hclen
        }
        break
      case 'deflate:dynamic:cl-table':
        if (current) current.tables.cl = step.table
        break
      case 'deflate:table':
        if (current) current.tables[step.which] = step.table
        break
      case 'deflate:token:literal':
        outputLen = Math.max(outputLen, step.outputStart + 1)
        if (current) current.stepEnd = i + 1
        break
      case 'deflate:token:match':
        outputLen = Math.max(outputLen, step.outputStart + step.length)
        if (current) current.stepEnd = i + 1
        break
      case 'deflate:stored-copy':
        outputLen = Math.max(outputLen, step.outputStart + step.length)
        if (current) current.stepEnd = i + 1
        break
      case 'zip:stored-entry':
        outputLen = Math.max(outputLen, step.outputStart + step.length)
        if (current) current.stepEnd = i + 1
        break
      case 'deflate:block-end':
        if (current) {
          current.stats = step.stats
          current.outputEnd = current.outputStart + step.stats.outputBytes
          current.bitEnd = step.bitEnd
          current.stepEnd = i + 1
        }
        current = null
        break
    }
    if (current) current.stepEnd = i + 1
  }
  return blocks
}

/**
 * Build the output-byte metadata used for highlighting and
 * "click a byte → jump to its step". Only for reasonably sized outputs.
 */
export function buildOutputMeta(
  steps: DecodeStep[],
  outputLength: number,
): OutputMeta | null {
  if (outputLength > BYTE_INDEX_MAX_OUTPUT) return null
  const byteStepIndex = new Uint32Array(outputLength)
  const byteIsMatch = new Uint8Array(outputLength)
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    const range = stepOutputRange(step)
    if (!range) continue
    if (step.type === 'zstd:sequence') {
      // A sequence's output = literals copied (fresh) + match bytes (LZ77):
      // the first literalsLength bytes come from the literals buffer.
      const literalEnd = Math.min(range[0] + step.literalsLength, range[1])
      for (let byte = range[0]; byte < range[1]; byte++) {
        byteStepIndex[byte] = i
        byteIsMatch[byte] = byte >= literalEnd ? 1 : 0
      }
      continue
    }
    for (let byte = range[0]; byte < range[1]; byte++) {
      byteStepIndex[byte] = i
      if (step.type === 'deflate:token:match') byteIsMatch[byte] = 1
      // Brotli copies: LZ77 back-references and static-dictionary
      // words are both match-written (not decoded as literals).
      if (step.type === 'br:copy' || step.type === 'br:dictionary') byteIsMatch[byte] = 1
      if (step.type === 'lz4:match') byteIsMatch[byte] = 1
      // LZMA matches (shared by .lzma, xz and 7z scopes).
      if (step.type === 'lzma:match') byteIsMatch[byte] = 1
      // WebP back-references (the residual pixel stream).
      if (step.type === 'webp:pixel:copy') byteIsMatch[byte] = 1
    }
  }
  return { byteStepIndex, byteIsMatch }
}
