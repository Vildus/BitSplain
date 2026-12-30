/**
 * Lazy step descriptions — the memory diet's other half.
 *
 * Hot per-symbol steps (millions per file) no longer materialize their
 * `description` string: a unique 60–120-byte template string per step
 * dominated the step log's size (measured: ~322 B/step on a photo PNG,
 * of which ~64–90 B was the description). Instead, the ONE description
 * the UI ever shows — the current step's — is derived here, on demand,
 * exactly like the bit-field layouts (src/lib/bit-fields.ts).
 *
 * Cold structural steps (block headers, tables, chunks) keep their
 * materialized descriptions: they are per-block (cheap) and may embed
 * decode-time context that is not on the step.
 */
import { runDigits } from './bzip2/mtf'
import { av1SymbolFieldName } from './av1/field-names'
import { DISTANCE_MAP } from './webp/constants'
import { K_ZIGZAG } from './webp/vp8/tokens'
import type { DecodeStep } from './steps'
import {
  BLOCK_NAMES as VP9_BLOCK_NAMES,
  INTRA_MODE_NAMES as VP9_INTRA_MODE_NAMES,
  PARTITION_NAMES as VP9_PARTITION_NAMES,
  TX_SIZE_NAMES as VP9_TX_SIZE_NAMES,
  TX_TYPE_NAMES as VP9_TX_TYPE_NAMES,
} from './vp9/names'

const DISTANCE_MAP_X = DISTANCE_MAP.map((d) => d[0])
const DISTANCE_MAP_Y = DISTANCE_MAP.map((d) => d[1])

/** A code value + length → the display binary, MSB first. */
function binary(code: number, len: number): string {
  return len === 0 ? '' : (code >>> 0).toString(2).padStart(len, '0')
}

/** DEFLATE/zstd printable byte: `"e"` or `0xNN`. */
function printableByte(symbol: number): string {
  return symbol >= 0x20 && symbol < 0x7f
    ? `"${String.fromCharCode(symbol)}"`
    : `0x${symbol.toString(16).padStart(2, '0')}`
}

function hex2(value: number): string {
  return `0x${value.toString(16).padStart(2, '0')}`
}

/** The description of any step: materialized when present, derived
 *  otherwise. Falls back to a type label for steps this module does not
 *  (yet) derive. */
export function stepDescription(step: DecodeStep): string {
  if (step.description !== undefined) return step.description
  switch (step.type) {
    // ---- DEFLATE (gzip / PNG / zlib / zip entries) ----
    case 'deflate:token:literal':
      return `Literal ${printableByte(step.symbol)} — Huffman code "${binary(step.code, step.codeLen)}" → output byte ${step.outputStart}`
    case 'deflate:token:match':
      return `Match: copy ${step.length} bytes from ${step.distance} back (len sym ${step.lengthSymbol}+${step.lengthExtraCount} extra bits, dist sym ${step.distSymbol}+${step.distExtraCount} extra bits)`

    // ---- Zstandard ----
    case 'zstd:literal':
      return `Literal ${printableByte(step.symbol)} — Huffman code "${binary(step.code, step.codeLen)}"${step.streamIndex > 0 ? ` (stream ${step.streamIndex + 1})` : ''} → literals buffer position ${step.position}`
    case 'zstd:sequence':
      return `Sequence #${step.sequenceIndex}: LL state ${step.stateLL} → code ${step.llCode} (+${step.llExtra} extra = ${step.literalsLength} literals), OF state ${step.stateOF} → code ${step.ofCode} (+${step.ofExtra} = offset ${step.offsetValue}), ML state ${step.stateML} → code ${step.mlCode} (+${step.mlExtra} = ${step.matchLength}-byte match${step.offsetValue <= 3 ? `, repeat code ${step.offsetValue}` : ''})`

    // ---- LZMA (.lzma / xz / 7z) ----
    case 'lzma:literal':
      return step.matchByteMode
        ? `Literal ${hex2(step.byte)} in match-byte mode against ${hex2(step.matchByte ?? 0)} — ${step.rcBits.length} range-coder bits (the EC tab walks them)`
        : `Literal ${hex2(step.byte)} — ${step.rcBits.length} range-coder bits (the EC tab walks them)`
    case 'lzma:match':
      return step.short
        ? `Short rep: 1 byte from distance ${step.distance + 1} (rep0) — ${step.rcBits.length} range-coder bits`
        : `${step.repIndex >= 0 ? `Long rep[${step.repIndex}]` : 'Match'}: length ${step.length}, distance ${step.distance + 1}${step.repIndex >= 0 ? ` (rep${step.repIndex})` : ''} — ${step.rcBits.length} range-coder bits (the EC tab walks them)`

    // ---- Brotli ----
    case 'br:literal':
      return `Literal ${hex2(step.byte)} (context ${step.context} → tree ${step.htreeIndex})`
    case 'br:distance':
      return `Distance code ${step.code} + extra → ${step.distance}`
    case 'br:copy':
      return `Copy ${step.length} B from distance ${step.distance}`

    // ---- JPEG ----
    case 'jpeg:dc':
      return `DC: category ${step.magnitudeCategory}${step.magnitudeCategory ? `, bits ${binary(step.bits, step.magnitudeCategory)}` : ''} → diff ${step.diff} → level ${step.value}`
    case 'jpeg:ac':
      return step.size === 0
        ? 'ZRL: a run of zero coefficients'
        : `AC: ${step.run} zero${step.run === 1 ? '' : 's'}, category ${step.size}, bits ${binary(step.bits, step.size)} → ${step.value} (zigzag ${step.natural})`
    case 'jpeg:eob':
      return `EOB: the remaining coefficients are zero`

    // ---- AVC (CAVLC residual codes) ----
    case 'avc:cabac': {
      const where = `${step.plane === 0 ? 'luma' : step.plane === 1 ? 'Cb' : 'Cr'} block ${step.block}${step.isDc ? ' DC' : ''} of MB (${step.mbRow},${step.mbCol})`
      if (step.kind === 'cbf') {
        return `${where}: coded_block_flag = ${step.value} — ${step.value === 1 ? 'the block carries coefficients' : 'the block is empty (no significance map follows)'}`
      }
      if (step.kind === 'sig') {
        return `${where}: significant_coeff_flag[${step.position}] = ${step.value} — ${step.value === 1 ? 'a coefficient exists at scan position ' + step.position : 'no coefficient here, the scan moves on'}`
      }
      if (step.kind === 'last') {
        return `${where}: last_significant_coeff_flag[${step.position}] = ${step.value} — ${step.value === 1 ? `position ${step.position} is the LAST coefficient` : 'more significant positions follow'}`
      }
      return `${where}: coefficient at scan position ${step.position} = ${step.value} (${step.bins.length} bins — the magnitude's context bins and the bypass sign)`
    }
    case 'avc:cavlc': {
      const where = `${step.plane === 0 ? 'luma' : step.plane === 1 ? 'Cb' : 'Cr'} block ${step.block}${step.isDc ? ' DC' : ''} of MB (${step.mbRow},${step.mbCol})`
      if (step.kind === 'coeff-token') {
        return `${where}: ${step.totalCoeff} coefficient${step.totalCoeff === 1 ? '' : 's'}, ${step.trailingOnes} trailing one${step.trailingOnes === 1 ? '' : 's'} — coeff_token, nC ${step.nC}`
      }
      if (step.kind === 't1') {
        return `${where}: trailing one ${step.value} (sign bit)`
      }
      if (step.kind === 'level') {
        return `${where}: coefficient ${step.value} (level_prefix ${step.levelPrefix}, suffix length ${step.suffixLength})`
      }
      if (step.kind === 'total-zeros') {
        return `${where}: ${step.totalZeros} zeros between the coefficients`
      }
      return `${where}: run of ${step.run} zero${step.run === 1 ? '' : 's'} — the coefficient lands at zigzag position ${step.zigzag} (${step.zerosLeft} zeros were left)`
    }
    case 'vp8:token': {
      // The plane names: Y2 is the Walsh–Hadamard luma-DC block, Y the
      // sixteen luma blocks, U/V the chroma.
      const blockName =
        step.plane === 0 ? 'Y2' : `${['', 'Y', 'U', 'V'][step.plane]} block ${step.block}`
      if (step.kind === 'eob') {
        return `${blockName}: end of block — the coefficients from position ${step.position} on are zero`
      }
      if (step.kind === 'zero') {
        return `${blockName}: run of ${step.value} zero coefficient${step.value === 1 ? '' : 's'} (positions ${step.position}–${step.position + step.value - 1})`
      }
      const dequant = step.dequant ?? 1
      return `${blockName}, position ${step.position}: token ${step.value} × dequant ${dequant} = ${step.value * dequant} (natural position ${K_ZIGZAG[step.position]})`
    }
    case 'vp9:uncompressed':
      return step.description ?? 'VP9 frame header'
    case 'vp9:field':
      return step.description ?? 'VP9 compressed-header field'
    case 'vp9:partition':
      return `Partition ${VP9_PARTITION_NAMES[step.partition] ?? step.partition} at MI (${step.miRow},${step.miCol}) of a ${VP9_BLOCK_NAMES[step.bsize] ?? step.bsize} block (context ${step.context})`
    case 'vp9:block': {
      const where = `MI (${step.miRow},${step.miCol}) ${VP9_BLOCK_NAMES[step.bsize] ?? step.bsize}`
      if (step.isInter) {
        const refs = step.refFrame2 && step.refFrame2 > 0 ? `${step.refFrame}+${step.refFrame2}` : `${step.refFrame}`
        return `${where}: inter refs ${refs}, mode ${step.mode}, MV (${step.mv?.row ?? 0},${step.mv?.col ?? 0})${step.skip ? ', no residual' : ''}`
      }
      return `${where}: ${VP9_INTRA_MODE_NAMES[step.mode] ?? step.mode} luma, UV ${VP9_INTRA_MODE_NAMES[step.uvMode ?? 0] ?? step.uvMode}, tx ${VP9_TX_SIZE_NAMES[step.txSize] ?? step.txSize} ${VP9_TX_TYPE_NAMES[step.txType] ?? step.txType}${step.skip ? ', no residual' : ''}`
    }
    case 'vp9:token': {
      const plane = step.plane === 0 ? 'Y' : step.plane === 1 ? 'U' : 'V'
      if (step.kind === 'eob') {
        return `${plane} TU ${step.tuIndex}: end of block — scan positions ${step.position} onward are zero`
      }
      if (step.kind === 'zero') {
        return `${plane} TU ${step.tuIndex}: run of ${step.value} zero coefficient${step.value === 1 ? '' : 's'} (scan ${step.position}–${step.position + step.value - 1})`
      }
      const dequant = step.dequant ?? 1
      const shift = step.txSize === 3 ? 1 : 0
      const value = (step.value * dequant) >> shift
      return `${plane} TU ${step.tuIndex}, scan ${step.position}: token ${step.value} × dequant ${dequant}${shift ? ' ÷ 2' : ''} = ${value}`
    }
    case 'vp9:tile':
      return step.description ?? `VP9 tile ${step.tileRow},${step.tileCol}`
    case 'vp9:row':
      return step.description ?? `VP9 superblock row ${step.miRow >> 3} reconstructed`
    case 'av1:config':
      return step.description ?? `${step.field}: ${step.value}`
    case 'av1:sequence':
      return step.description ?? `${step.field}: ${step.value}`
    case 'av1:obu':
      return step.description ?? `AV1 ${step.obuName} OBU (${step.payloadSize} payload bytes)`
    case 'av1:frame-header':
      return step.description ?? `${step.field}: ${step.value}`
    case 'av1:symbol':
      return `AV1 ${av1SymbolFieldName(step.field)} = ${step.value} (context ${step.context}, probability ${step.cdf}, range ${step.range})`
    case 'av1:partition':
      return `AV1 partition ${step.partition} at MI (${step.miRow},${step.miCol}) of bsize ${step.bsize} (context ${step.context})`
    case 'av1:block': {
      const where = `MI (${step.miRow},${step.miCol}) bsize ${step.bsize}, segment ${step.segmentId}`
      if (step.useIntrabc) {
        return `${where}: intra block copy, DV (${step.mv?.row ?? 0},${step.mv?.col ?? 0})${step.skip ? ', no residual' : ''}`
      }
      if (step.paletteY || step.paletteUv) {
        const parts = [
          step.paletteY ? `Y ${step.paletteY}` : '',
          step.paletteUv ? `UV ${step.paletteUv}` : '',
        ].filter(Boolean).join(' / ')
        return `${where}: palette ${parts} colors${step.skip ? ', no residual' : ''}`
      }
      if (step.isInter) {
        const refs = step.refFrame2 !== undefined && step.refFrame2 > 0 ? `${step.refFrame}+${step.refFrame2}` : `${step.refFrame}`
        return `${where}: inter refs ${refs}, mode ${step.mode}, MV (${step.mv?.row ?? 0},${step.mv?.col ?? 0})${step.skip ? ', no residual' : ''}`
      }
      return `${where}: intra luma ${step.mode}, UV ${step.uvMode ?? 0}, tx ${step.txSize}/${step.txType}${step.skip ? ', no residual' : ''}`
    }
    case 'av1:token': {
      const plane = step.plane === 0 ? 'Y' : step.plane === 1 ? 'U' : 'V'
      if (step.kind === 'eob') {
        return `${plane} TU ${step.tuIndex}: end of block — scan positions ${step.position} onward are zero`
      }
      if (step.kind === 'zero') {
        return `${plane} TU ${step.tuIndex}: zero coefficient at scan position ${step.position}`
      }
      const dequant = step.dequant ?? 1
      const shift = step.dequantShift ?? 0
      const magnitude = (Math.abs(step.value) * dequant) >> shift
      const value = step.value < 0 ? -magnitude : magnitude
      return `${plane} TU ${step.tuIndex}, scan ${step.position}: token ${step.value} × dequant ${dequant}${shift ? ` >> ${shift}` : ''} = ${value}`
    }
    case 'av1:tile':
      return step.description ?? `AV1 tile (${step.tileRow},${step.tileCol}) MI rows ${step.miRowStart}–${step.miRowEnd}, columns ${step.miColStart}–${step.miColEnd}`
    case 'av1:row':
      return step.description ?? `AV1 superblock row ${step.miRow >> (step.sbSize === 128 ? 5 : 4)} reconstructed`
    case 'av1:show-existing':
      return step.description ?? `AV1 show-existing-frame: display reference slot ${step.slot}`
    case 'jpeg:eob-run':
      return `EOB${step.r}: run of ${step.runLength} block${step.runLength === 1 ? '' : 's'} with an all-zero band (2^${step.r}${step.r ? ` + ${step.extraBits}` : ''})`
    case 'jpeg:refine-dc':
      return `DC refinement: raw bit ${step.bit ? 1 : 0} → ${step.bit ? `sets bit ${step.al} → level ${step.value}` : 'unchanged'}`
    case 'jpeg:refine-bit':
      return `Correction bit ${step.bit ? 1 : 0} for coefficient ${step.natural}: ${step.value}`

    // ---- FLAC ----
    case 'flac:sample':
      switch (step.kind) {
        case 'constant':
          return `Constant subframe (value ${step.value}) × stereo reconstruction → output ${step.outputValue}`
        case 'verbatim':
        case 'warmup': {
          const label = step.kind === 'warmup' ? 'Warmup sample' : 'Sample'
          const raw = (step as { raw?: number }).raw
          const wasted = (step as { wastedBits?: number }).wastedBits ?? 0
          if (raw !== undefined) {
            return `${label} ${step.index}: verbatim ${raw}${wasted ? ` << ${wasted} = ${step.value}` : ''}`
          }
          return `${label} ${step.index}: verbatim ${step.value}`
        }
        case 'residual':
          if (step.riceParameter !== undefined && step.quotient !== undefined) {
            const wasted = (step as { wastedBits?: number }).wastedBits ?? 0
            return `Sample ${step.index}: Rice ${step.quotient}·2^${step.riceParameter}+${step.remainder ?? 0}=${step.folded ?? 0} → residual ${step.residual} + prediction ${step.predicted} = ${step.value}${wasted ? ` (<< ${wasted})` : ''}`
          }
          return `Sample ${step.index}: raw residual ${step.residual} + prediction ${step.predicted} = ${step.value}`
      }
      break
    // ---- Vorbis (hot floor/residue reads derive their descriptions) ----
    case 'vorbis:floor-read':
      return step.master
        ? `Floor partition ${step.partition} master class (book ${step.book}): entry ${step.entry} → class ${step.y}`
        : step.book < 0
          ? `Floor post ${step.x}: raw ${step.codeLen}-bit Y = ${step.y}`
          : `Floor partition ${step.partition} (book ${step.book}): entry ${step.entry} → Y ${step.y} at X ${step.x}`
    case 'vorbis:residue':
      return step.stage === 'class'
        ? `Residue class word (book ${step.book}): entry ${step.entry} → partitions ${step.partition}–${(step.partition ?? 0) + (step.valueCount ?? 1) - 1}`
        : `Residue partition ${step.partition} pass ${step.pass} (book ${step.book}): entry ${step.entry} → ${step.valueCount} values at offset ${step.offset}`
    case 'vorbis:synthesis':
      return `Packet ${step.packetIndex} synthesis: ${step.samplesPerChannel} samples/channel at ${step.sampleRate} Hz (${step.blockSize}-sample block)`

    // ---- MP3 ----
    case 'mp3:huffman': {
      const esc = (v: number, e: number | undefined) =>
        v === 15 && e !== undefined ? `15+${e}` : `${v}`
      return `Huffman pair (table ${step.table}, region ${step.region}): x=${esc(step.x, step.xEscape)}, y=${esc(step.y, step.yEscape)} — ${step.codeLen}-bit code → requantized spectrum lines`
    }
    case 'mp3:count1':
      return `Count1 quad (table ${step.table ? 'B' : 'A'}): v=${step.v}, w=${step.w}, x=${step.x}, y=${step.y} — ${step.codeLen} bits → four ±1 lines`
    // ---- AAC (spectral tuples are hot, so their descriptions are
    // derived here rather than materialized per tuple) ----
    case 'aac:spectral': {
      const shape = step.lineCount === 4 ? 'quad' : 'pair'
      return `Spectral ${shape}: group ${step.group}, window ${step.windowInGroup}, band ${step.sfb}, lines ${step.lineStart}–${step.lineStart + step.lineCount - 1} → [${step.quantized.join(', ')}] (codebook ${step.codebook}${step.escape ? ', escape' : ''})`
    }
    case 'aac:scalefactor':
      return step.codebook === 13
        ? `Noise scalefactor: group ${step.group}, band ${step.sfb} → ${step.value}${step.noisePreamble ? ' (9-bit preamble)' : ''}`
        : step.codebook === 14 || step.codebook === 15
          ? `Intensity position: group ${step.group}, band ${step.sfb} → ${step.value} (symbol ${step.symbol})`
          : `Scalefactor: group ${step.group}, band ${step.sfb} → ${step.value} (Δ ${step.delta >= 0 ? '+' : ''}${step.delta})`

    // ---- LZ4 ----
    case 'lz4:literals':
      return step.length === 0
        ? `No literals (the token's literal nibble was 0)`
        : `Literals: ${step.length.toLocaleString()} B copied verbatim`
    case 'lz4:match':
      return `Match: ${step.length.toLocaleString()} B from offset ${step.offset}${step.offset < step.length ? ` (overlapping — the pattern repeats every ${step.offset} B)` : ''}`

    // ---- WebP lossless ----
    case 'webp:pixel:literal':
      return `Literal pixel (${step.x}, ${step.y}): g ${step.green}, r ${step.red}, b ${step.blue}, a ${step.alpha} → #${(((step.alpha << 24) | (step.red << 16) | (step.green << 8) | step.blue) >>> 0).toString(16).padStart(8, '0')}`
    case 'webp:pixel:cache':
      return `Color cache hit (${step.x}, ${step.y}): slot ${step.cacheIndex} → #${step.argb.toString(16).padStart(8, '0')}`
    case 'webp:pixel:copy': {
      const source =
        step.distCode <= 120
          ? `(${step.x - planeX(step.distCode)}, ${step.y - planeY(step.distCode)}) — distance code ${step.distCode} = 2D offset (${planeX(step.distCode)}, ${planeY(step.distCode)})`
          : `${step.distance} pixels back (raw distance code ${step.distCode})`
      return `Copy ${step.length} pixel${step.length === 1 ? '' : 's'} from ${source}${step.distance < step.length ? ` (overlapping — repeats every ${step.distance} pixels)` : ''}`
    }
    case 'webp:code-length':
      return `symbol ${step.position}: code length ${step.symbol}${step.symbol === 0 ? ' (unused)' : ''}`
    case 'webp:code-length-repeat':
      return step.op === 16
        ? `Repeat previous length ${step.value} ×${step.repeat}`
        : `Repeat zero length ×${step.repeat}`
    case 'webp:scanline':
      return `Row ${step.rowIndex} complete: ${(step.residualEnd - step.residualStart) / 4} residual pixels — the inverse transforms can now build its final pixels`

    // ---- xz / 7z conversion filters ----
    case 'xz:filter-branch':
      return `${step.filterName} BCJ: branch at +${step.offset} — relative target 0x${(step.before >>> 0).toString(16)} → absolute 0x${(step.after >>> 0).toString(16)}`
    case 'xz:filter-delta':
      return `Delta filter (distance ${step.dist}): chunk ${step.chunkIndex} — ${step.bytes.length.toLocaleString()} B, each byte + the byte ${step.dist} back`

    // ---- bzip2 ----
    case 'bz:run':
      return `Run: ${runDigits(step.runCount).map((d) => (d === 1 ? 'RUNA' : 'RUNB')).join('+')} = ${step.runCount.toLocaleString()} × byte ${hex2(step.byte)} (the MTF front)`

    default:
      return step.type
  }
}

/** The 2D plane-code offsets of distance codes 1..120 (WebP). */
function planeX(distCode: number): number {
  if (distCode > 120) return 0
  return DISTANCE_MAP_X[distCode - 1] ?? 0
}

function planeY(distCode: number): number {
  if (distCode > 120) return 0
  return DISTANCE_MAP_Y[distCode - 1] ?? 0
}
