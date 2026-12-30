/**
 * Structured field extraction for the step inspector: turns any DecodeStep
 * into label/value rows for display. Pure and unit-tested.
 */
import { runDigits } from '@/lib/bzip2/mtf'
import { planeOffsetOf } from '@/lib/webp/constants'
import { BMODE_NAMES, UV_MODE_NAMES, YMODE_NAMES } from '@/lib/webp/vp8/tables'
import { K_ZIGZAG } from '@/lib/webp/vp8/tokens'
import type { DecodeStep } from '@/lib/steps'
import { av1SymbolFieldName } from '@/lib/av1/field-names'

const INTRA_16x16 = ['DC', 'vertical', 'horizontal', 'plane'] as const
const INTRA_CHROMA = ['DC', 'horizontal', 'vertical', 'plane'] as const
/** VP8 inter MB prediction modes (libvpx MB_PREDICTION_MODE). */
const INTER_MODE_NAMES: Record<number, string> = {
  5: 'NEARESTMV',
  6: 'NEARMV',
  7: 'ZEROMV',
  8: 'NEWMV',
  9: 'SPLITMV',
}
/** The display binary of a VLC code (the module's `binary`). */
const INTRA_BINARY = binary

export interface StepField {
  label: string
  value: string
}

/** A code value + length → the display binary, MSB first. */
function binary(code: number, len: number): string {
  return len === 0 ? '' : (code >>> 0).toString(2).padStart(len, '0')
}

export function stepFields(step: DecodeStep): StepField[] {
  const rows: StepField[] = []
  const push = (label: string, value: string | number | boolean) =>
    rows.push({ label, value: String(value) })

  push('bit range', `${step.bitStart}–${step.bitEnd}`)
  push('byte range', `${Math.floor(step.bitStart / 8)}–${Math.ceil(step.bitEnd / 8)}`)

  switch (step.type) {
    case 'celt:ec':
    case 'silk:ec': {
      push('method', step.method)
      push('value', `${step.value}`)
      if (step.meaning) {
        push('meaning', step.meaning.label)
        if (step.meaning.destination) push('feeds', step.meaning.destination)
        if (step.meaning.alphabet)
          push('alphabet', `${step.meaning.alphabet.length} symbols — table on the EC tab`)
      }
      if (step.logp !== undefined) push('P(1)', `1/${1 << step.logp}`)
      if (step.fl !== undefined && step.fh !== undefined && step.ft !== undefined) {
        push('interval', `[${step.fl}, ${step.fh}) of ${step.ft}`)
      }
      push('rng after', `${step.rng.toLocaleString()}`)
      break
    }
    case 'gzip:member-start':
      push('member', `#${step.memberIndex}`)
      push('file offset', `${step.byteOffset} B`)
      break
    case 'gzip:header-field':
      push('member', `#${step.memberIndex}`)
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('value', String(step.value))
      break
    case 'gzip:trailer':
      push('member', `#${step.memberIndex}`)
      push('CRC-32 stored', `0x${step.crcExpected.toString(16).padStart(8, '0')}`)
      push('CRC-32 computed', `0x${step.crcActual.toString(16).padStart(8, '0')}`)
      push('CRC-32 status', step.crcOk ? 'OK' : 'MISMATCH')
      push('ISIZE stored', `${step.isizeExpected}`)
      push('ISIZE actual', `${step.isizeActual}`)
      push('ISIZE status', step.isizeOk ? 'OK' : 'MISMATCH')
      break
    case 'gzip:member-end':
      push('member', `#${step.memberIndex}`)
      push('output range', `${step.outputStart}–${step.outputEnd}`)
      break
    case 'deflate:block-start':
      push('member', `#${step.memberIndex}`)
      push('block', `#${step.blockIndex}`)
      push('BFINAL', step.final ? '1 (last block)' : '0 (more blocks follow)')
      push('BTYPE', `${step.blockType}`)
      break
    case 'deflate:stored-header':
      push('block', `#${step.blockIndex}`)
      push('LEN', step.len)
      push('NLEN', step.nlen)
      push('one’s complement', step.ok ? 'valid' : 'INVALID')
      break
    case 'deflate:stored-copy':
      push('block', `#${step.blockIndex}`)
      push('source', `byte ${step.byteOffset}–${step.byteOffset + step.length}`)
      push('length', step.length)
      push('output', `${step.outputStart}–${step.outputStart + step.length}`)
      break
    case 'deflate:fixed-tables':
      push('tables', 'RFC 1951 section 3.2.6')
      break
    case 'deflate:dynamic:counts':
      push('block', `#${step.blockIndex}`)
      push('HLIT', step.hlit)
      push('HDIST', step.hdist)
      push('HCLEN', step.hclen)
      break
    case 'deflate:dynamic:cl-length':
      push('block', `#${step.blockIndex}`)
      push('read', `${step.readIndex + 1} of the permuted order`)
      push('symbol', step.symbol)
      push('code length', `${step.value} bits`)
      break
    case 'deflate:dynamic:cl-lengths':
      push('block', `#${step.blockIndex}`)
      push('HCLEN', step.hclen)
      push('lengths (file order)', step.permutedLengths.join(' '))
      break
    case 'deflate:dynamic:cl-table':
      push('block', `#${step.blockIndex}`)
      push('codes', step.table.symbolCount)
      push('complete', step.table.complete)
      break
    case 'deflate:dynamic:code-length':
      push('block', `#${step.blockIndex}`)
      push('position', `${step.position}`)
      push('code', step.codeBinary)
      push('length written', `${step.length} bits`)
      break
    case 'deflate:dynamic:code-length-repeat':
      push('block', `#${step.blockIndex}`)
      push('operator', `${step.op}`)
      push('repeat count', step.repeat)
      push('extra bits', `${step.extraBitsRaw}`)
      break
    case 'deflate:dynamic:lengths-complete':
      push('block', `#${step.blockIndex}`)
      push('HLIT lengths', step.hlit)
      push('HDIST lengths', step.hdist)
      break
    case 'deflate:table':
      push('block', `#${step.blockIndex}`)
      push('alphabet', step.which === 'litlen' ? 'literal/length' : 'distance')
      push('codes', step.table.symbolCount)
      push('complete', step.table.complete)
      break
    case 'deflate:token:literal': {
      push('block', `#${step.blockIndex}`)
      push('symbol', `${step.symbol}`)
      push('Huffman code', binary(step.code, step.codeLen))
      const ch =
        step.symbol >= 0x20 && step.symbol < 0x7f ? `"${String.fromCharCode(step.symbol)}` : '(non-printable)'
      push('byte', `0x${step.symbol.toString(16).padStart(2, '0')} ${ch}`)
      push('output position', `${step.outputStart}`)
      break
    }
    case 'deflate:token:match':
      push('block', `#${step.blockIndex}`)
      push('length symbol', `${step.lengthSymbol}`)
      push('length code', binary(step.lengthCode, step.lengthCodeLen))
      push('length extra bits', `${step.lengthExtraRaw} (${step.lengthExtraCount} bits)`)
      push('length', `${step.length}`)
      push('distance symbol', `${step.distSymbol}`)
      push('distance code', binary(step.distCode, step.distCodeLen))
      push('distance extra bits', `${step.distExtraRaw} (${step.distExtraCount} bits)`)
      push('distance', `${step.distance}`)
      push('output range', `${step.outputStart}–${step.outputStart + step.length}`)
      break
    case 'deflate:eob':
      push('block', `#${step.blockIndex}`)
      push('code', step.codeBinary)
      push('symbol', '256')
      break
    case 'deflate:block-end':
      push('block', `#${step.blockIndex}`)
      push('literals', step.stats.literals)
      push('matches', step.stats.matches)
      push('match bytes', step.stats.matchBytes)
      push('output bytes', step.stats.outputBytes)
      break
    case 'zip:eocd-search':
      push('EOCD offset', step.foundOffset >= 0 ? String(step.foundOffset) : 'not found')
      push('scanned from', `byte ${step.scannedFrom}`)
      break
    case 'zip:eocd-field':
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('value', String(step.value))
      break
    case 'zip:cd-entry':
      push('entry', `#${step.entryIndex}`)
      push('name', step.name)
      push('method', `${step.method}`)
      push('flags', `0x${step.flags.toString(16).padStart(4, '0')}`)
      push('compressed size', step.compressedSize)
      push('uncompressed size', step.uncompressedSize)
      push('CRC-32', `0x${step.crc32.toString(16).padStart(8, '0')}`)
      push('local header', `byte ${step.localHeaderOffset}`)
      push('directory', step.isDirectory ? 'yes' : 'no')
      if (step.comment) push('comment', step.comment)
      break
    case 'zip:entry-start':
      push('entry', `#${step.entryIndex}`)
      push('name', step.name)
      break
    case 'zip:local-header-field':
      push('entry', `#${step.entryIndex}`)
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('local value', String(step.value))
      if (step.centralValue !== undefined) push('central directory', String(step.centralValue))
      break
    case 'zip:stored-entry':
      push('entry', `#${step.entryIndex}`)
      push('source', `byte ${step.byteOffset}–${step.byteOffset + step.length}`)
      push('length', step.length)
      break
    case 'zip:data-descriptor':
      push('entry', `#${step.entryIndex}`)
      push('signature', step.hasSignature ? '50 4B 07 08 present' : 'absent')
      push('CRC-32', `0x${step.crc32.toString(16).padStart(8, '0')}`)
      push('compressed size', step.compressedSize)
      push('uncompressed size', step.uncompressedSize)
      break
    case 'zip:entry-verify':
      push('entry', `#${step.entryIndex}`)
      push('CRC-32 stored', `0x${step.crcExpected.toString(16).padStart(8, '0')}`)
      push('CRC-32 computed', `0x${step.crcActual.toString(16).padStart(8, '0')}`)
      push('CRC-32 status', step.crcOk ? 'OK' : 'MISMATCH')
      push('size stored', `${step.sizeExpected}`)
      push('size actual', `${step.sizeActual}`)
      push('size status', step.sizeOk ? 'OK' : 'MISMATCH')
      break
    case 'zip:entry-end':
      push('entry', `#${step.entryIndex}`)
      push('name', step.name)
      push('status', step.ok ? 'decoded' : 'decoded with errors')
      break
    case 'zlib:header-field':
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('value', String(step.value))
      break
    case 'zlib:adler-check':
      push('Adler-32 stored', `0x${step.expected.toString(16).padStart(8, '0')}`)
      push('Adler-32 computed', `0x${step.actual.toString(16).padStart(8, '0')}`)
      push('status', step.ok ? 'OK' : 'MISMATCH')
      break
    case 'png:chunk':
      push('chunk type', step.chunkType)
      push('length', step.length)
      push('CRC-32', step.crcOk ? 'OK' : 'MISMATCH')
      push('critical', step.critical ? 'yes (must be understood)' : 'no (ancillary)')
      break
    case 'png:ihdr-field':
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      break
    case 'png:scanline':
      if (step.frameIndex !== undefined) push('APNG frame', `#${step.frameIndex}`)
      push('pass', step.pass === 0 ? '1 (or non-interlaced)' : `${step.pass + 1}/7`)
      push('row', `${step.rowIndex}`)
      push('filter type', `${step.filterType}`)
      push('filtered range', `${step.filteredStart}–${step.filteredEnd}`)
      break
    case 'png:actl':
      push('frames', step.numFrames)
      push('plays', step.numPlays === 0 ? 'forever' : step.numPlays)
      break
    case 'png:fctl':
      push('frame', `#${step.frameIndex}`)
      push('sequence', step.sequence)
      push('rect', `${step.width}×${step.height} at (${step.x},${step.y})`)
      push('delay', `${step.delayNum}/${step.delayDen === 0 ? 100 : step.delayDen} s`)
      push('dispose', ['none', 'background', 'previous'][step.disposeOp] ?? step.disposeOp)
      push('blend', step.blendOp === 0 ? 'source' : 'over')
      break
    case 'png:fdat':
      push('frame', `#${step.frameIndex}`)
      push('sequence', step.sequence)
      push('data bytes', step.length)
      break
    case 'png:frame-start':
      push('frame', `#${step.frameIndex}`)
      push('rect', `${step.width}×${step.height} at (${step.x},${step.y})`)
      push('delay', `${step.delayNum}/${step.delayDen === 0 ? 100 : step.delayDen} s`)
      push('dispose', ['none', 'background', 'previous'][step.disposeOp] ?? step.disposeOp)
      push('blend', step.blendOp === 0 ? 'source' : 'over')
      break
    case 'zstd:frame-start':
      push('frame', `#${step.frameIndex}`)
      push('file offset', `byte ${step.byteOffset}`)
      break
    case 'zstd:frame-header-field':
      push('frame', `#${step.frameIndex}`)
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('value', String(step.value))
      break
    case 'zstd:block-header':
      push('frame', `#${step.frameIndex}`)
      push('block', `#${step.blockIndex}`)
      push('type', `${step.blockType}`)
      push('Last_Block', step.last ? '1' : '0')
      push('Block_Size', step.size)
      break
    case 'zstd:raw-block':
      push('block', `#${step.blockIndex}`)
      push('source', `byte ${step.byteOffset}–${step.byteOffset + step.length}`)
      push('length', step.length)
      break
    case 'zstd:rle-block':
      push('block', `#${step.blockIndex}`)
      push('byte', `0x${step.byte.toString(16).padStart(2, '0')}`)
      push('count', step.count)
      break
    case 'zstd:literals-section':
      push('block', `#${step.blockIndex}`)
      push('type', `${step.literalsType}`)
      push('regenerated size', step.regeneratedSize)
      if (step.compressedSize !== undefined) push('compressed size', step.compressedSize)
      push('streams', step.streamCount)
      break
    case 'zstd:huffman-table':
      push('block', `#${step.blockIndex}`)
      push('weights encoding', step.weightsEncoding)
      push('max bits', step.table.maxBits)
      push('symbols', step.table.symbolCount)
      break
    case 'zstd:fse-table':
      push('block', `#${step.blockIndex}`)
      push('symbol type', step.which)
      push('mode', `${step.mode}`)
      if (step.table) {
        push('accuracy log', step.table.accuracyLog)
        push('states', step.table.states.length)
        push('symbols', step.table.maxSymbol + 1)
      }
      if (step.rleSymbol !== undefined) push('RLE symbol', step.rleSymbol)
      break
    case 'zstd:literal': {
      const ch =
        step.symbol >= 0x20 && step.symbol < 0x7f
          ? `"${String.fromCharCode(step.symbol)}"`
          : '(non-printable)'
      push('symbol', `${step.symbol} ${ch}`)
      push('Huffman code', binary(step.code, step.codeLen))
      push('stream', `${step.streamIndex + 1}`)
      push('buffer position', `${step.position}`)
      break
    }
    case 'zstd:huffman-weight':
      push('state', `state${step.stateIndex} = ${step.state}`)
      push('weight', step.symbol)
      push('bits read', `${step.nbBits} (extra ${step.extraBits})`)
      push('next state', step.nextState)
      break
    case 'zstd:fse-count':
      push('symbol type', step.which)
      if (step.kind === 'accuracy') {
        push('read', '4 bits (accuracy log − 5)')
      } else if (step.kind === 'zero-run') {
        push('run start', step.symbol ?? 0)
        push('run length', step.runLength ?? 0)
      } else {
        push('symbol', step.symbol ?? 0)
        push('probability', step.count === -1 ? '−1 (less than one)' : step.count ?? 0)
      }
      break
    case 'zstd:fse-init':
      push('LL state', step.stateLL)
      push('OF state', step.stateOF)
      push('ML state', step.stateML)
      break
    case 'zstd:sequence':
      push('block', `#${step.blockIndex}`)
      push('sequence', `#${step.sequenceIndex}`)
      push('literals length', step.literalsLength)
      push('match length', step.matchLength)
      push('offset value', step.offsetValue)
      push('resolved offset', step.offset)
      push('repeat offsets after', step.repeatOffsets.join(' / '))
      push('codes', `LL ${step.llCode} · ML ${step.mlCode} · OF ${step.ofCode}`)
      push('FSE states', `LL ${step.stateLL} · OF ${step.stateOF} · ML ${step.stateML}`)
      if (step.nextStateLL !== undefined) {
        push('states after update', `LL ${step.nextStateLL} · OF ${step.nextStateOF} · ML ${step.nextStateML}`)
      }
      push('extra bits', `LL +${step.llExtra} · ML +${step.mlExtra} · OF +${step.ofExtra}`)
      break
    case 'zstd:trailing-literals':
      push('block', `#${step.blockIndex}`)
      push('length', step.length)
      break
    case 'zstd:checksum':
      push('frame', `#${step.frameIndex}`)
      push('XXH64 stored', `0x${step.expected.toString(16).padStart(8, '0')}`)
      push('XXH64 computed', `0x${step.actual.toString(16).padStart(8, '0')}`)
      push('status', step.ok ? 'OK' : 'MISMATCH')
      break
    case 'zstd:frame-end':
      push('frame', `#${step.frameIndex}`)
      push('output range', `${step.outputStart}–${step.outputEnd}`)
      break
    case 'zstd:skippable-frame':
      push('frame size', step.frameSize)
      push('magic variant', `0x184D2A5${step.magicVariant.toString(16)}`)
      break
    case 'lzma:header-field':
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('value', String(step.value))
      break
    case 'lzma:literal': {
      const ch = step.byte >= 0x20 && step.byte < 0x7f ? `"${String.fromCharCode(step.byte)}"` : '(non-printable)'
      push('byte', `0x${step.byte.toString(16).padStart(2, '0')} ${ch}`)
      push('output position', `${step.outputStart}`)
      push('literal state', `${step.litState}`)
      push('mode', step.matchByteMode ? 'match-byte (after a match)' : 'normal bit tree')
      if (step.matchByte !== undefined) push('match byte', `0x${step.matchByte.toString(16).padStart(2, '0')}`)
      push('range-coder bits', `${step.rcBits.length} — walk them on the EC tab`)
      break
    }
    case 'lzma:match':
      push('length', step.length)
      push('distance', `${step.distance + 1} (stored ${step.distance})`)
      push('kind', step.short ? 'short rep' : step.repIndex >= 0 ? `long rep[${step.repIndex}]` : 'fresh match')
      push('reps after', step.repsAfter.map((r) => r + 1).join(' / '))
      push('state', `${step.stateBefore} → ${step.stateAfter}`)
      push('output range', `${step.outputStart}–${step.outputStart + step.length}`)
      push('range-coder bits', `${step.rcBits.length} — walk them on the EC tab`)
      break
    case 'lzma:eos':
      push('marker', 'fresh match with distance 0xFFFFFFFF')
      push('range-coder bits', `${step.rcBits.length}`)
      break
    case 'lzma2:chunk-header':
      push('chunk', `#${step.chunkIndex}`)
      push('control', `0x${step.control.toString(16).padStart(2, '0')}`)
      push('kind', step.kind)
      if (step.kind === 'lzma') {
        push('reset level', `${step.resetLevel} (${['nothing', 'state', 'state+props', 'state+props+dict'][step.resetLevel]})`)
        push('uncompressed size', step.uncompressedSize)
        push('compressed size', step.compressedSize)
      } else {
        push('uncompressed size', step.uncompressedSize)
      }
      break
    case 'lzma2:props':
      push('lc', step.lc)
      push('lp', step.lp)
      push('pb', step.pb)
      break
    case 'lzma2:uncompressed-chunk':
      push('chunk', `#${step.chunkIndex}`)
      push('source', `byte ${step.byteOffset}–${step.byteOffset + step.length}`)
      push('length', step.length)
      break
    case 'xz:field':
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('value', String(step.value))
      break
    case 'xz:block-start':
      push('block', `#${step.blockIndex}`)
      push('header size', step.headerSize)
      break
    case 'xz:check':
      push('block', `#${step.blockIndex}`)
      push('type', step.checkType)
      push('stored', typeof step.expected === 'number' ? `0x${step.expected.toString(16)}` : step.expected)
      push('computed', typeof step.actual === 'number' ? `0x${step.actual.toString(16)}` : step.actual)
      push('status', step.ok ? 'OK' : 'MISMATCH')
      break
    case 'xz:block-end':
      push('block', `#${step.blockIndex}`)
      push('unpadded size', step.unpaddedSize)
      push('output range', `${step.outputStart}–${step.outputEnd}`)
      break
    case 'xz:filter':
      push('block', `#${step.blockIndex}`)
      push('filter', step.filterName)
      push('filter ID', `0x${step.filterId.toString(16)}`)
      push('chain position', step.chainPosition === 0 ? 'applied first' : `${step.chainPosition}`)
      if (step.props.length) push('properties', step.props.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      push('bytes transformed', step.transformed.toLocaleString())
      if (step.filterId === 0x03) {
        push('chunks', step.conversions)
      } else {
        push('branches converted', step.conversions)
      }
      break
    case 'xz:filter-branch':
      push('block', `#${step.blockIndex}`)
      push('filter', `${step.filterName} BCJ`)
      push('instruction offset', `+${step.offset}`)
      push('relative target', `0x${(step.before >>> 0).toString(16)}`)
      push('absolute target', `0x${(step.after >>> 0).toString(16)}`)
      push('bytes written', step.bytes.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      push('output', `${step.outputStart}–${step.outputStart + step.bytes.length}`)
      break
    case 'xz:filter-delta':
      push('block', `#${step.blockIndex}`)
      push('distance', step.dist)
      push('chunk', `#${step.chunkIndex}`)
      push('length', step.bytes.length)
      push('output', `${step.outputStart}–${step.outputStart + step.bytes.length}`)
      break
    case 'xz:stream-start':
      push('stream', `#${step.streamIndex}`)
      break
    case 'xz:stream-end':
      push('stream', `#${step.streamIndex}`)
      push('file range', `byte ${step.byteEnd}`)
      push('output end', `${step.outputEnd}`)
      break
    case 'flac:metadata-block':
      push('type', `${step.blockName} (${step.blockType})`)
      push('length', `${step.length} bytes`)
      push('last block', step.isLast ? 'yes' : 'no')
      break
    case 'flac:streaminfo-field':
      push('field', step.field)
      if (step.raw.length) push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('value', String(step.value))
      break
    case 'flac:seekpoint':
      push('sample number', step.sampleNumber === null ? 'placeholder' : step.sampleNumber.toLocaleString())
      push('frame byte offset', step.byteOffset.toLocaleString())
      push('frame samples', step.frameSamples)
      break
    case 'flac:vorbis-comment':
      push(step.kind, step.name)
      push('value', step.value)
      break
    case 'flac:segment':
      push('segment', `#${step.segmentIndex + 1}`)
      push('frames', `${step.frameStart}–${step.frameStart + step.frameCount - 1}`)
      break
    case 'flac:frame-field':
      push('field', step.field)
      if (step.value !== undefined) push('value', String(step.value))
      push('meaning', step.meaning)
      break
    case 'flac:subframe-header':
      push('frame', `#${step.frameIndex}`)
      push('channel', `${step.channel}`)
      push('type', step.subframeType)
      push('order', step.order)
      push('wasted bits', step.wastedBits)
      break
    case 'flac:lpc-coefficient':
      push('frame', `#${step.frameIndex}`)
      push('channel', `${step.channel}`)
      push('coefficient', `${step.index}`)
      push('value', step.value)
      push('precision', `${step.precision} bits`)
      push('shift', step.shift)
      break
    case 'flac:sample': {
      push('frame', `#${step.frameIndex}`)
      push('channel', `${step.channel}`)
      push('sample', `${step.index}`)
      push('kind', step.kind)
      push('value', step.value)
      if (step.value !== step.outputValue) push('output value', step.outputValue)
      if (step.riceParameter !== undefined) {
        push('Rice parameter', `k=${step.riceParameter}`)
        push('quotient (unary)', step.quotient!)
        push('remainder', step.remainder!)
        push('folded residual', step.folded!)
        push('residual', step.residual!)
      }
      if (step.predicted !== undefined) push('prediction', step.predicted)
      if (step.partnerValue !== undefined) push('stereo partner', step.partnerValue)
      push('output bytes', `${step.outputStart}–${step.outputEnd}`)
      break
    }
    case 'flac:constant':
      push('frame', `#${step.frameIndex}`)
      push('channel', `${step.channel}`)
      push('value', step.value)
      push('samples', step.count)
      break
    case 'flac:rice-partition':
      push('frame', `#${step.frameIndex}`)
      push('channel', `${step.channel}`)
      push('partition', `${step.partitionIndex} of 2^${step.partitionOrder}`)
      if (step.parameter === null) push('mode', `escaped, ${step.escapedBits}-bit raw residuals`)
      else push('Rice parameter', `k=${step.parameter}`)
      push('samples', step.sampleCount)
      break
    case 'flac:crc':
      push('frame', `#${step.frameIndex}`)
      push('check', step.which === 'header-crc8' ? 'CRC-8 (header)' : 'CRC-16 (frame)')
      push('stored', `0x${step.expected.toString(16)}`)
      push('computed', `0x${step.actual.toString(16)}`)
      push('status', step.ok ? 'OK' : 'MISMATCH')
      break
    case 'flac:frame-end':
      push('frame', `#${step.frameIndex}`)
      push('block size', step.blockSize)
      push('channel mode', `${step.channelMode}`)
      push('file bytes', `to ${step.byteEnd}`)
      break
    // ---- MP3 ----
    case 'mp3:id3-header':
      push('version', `ID3v2.${step.version}`)
      push('size', `${step.size.toLocaleString()} B`)
      break
    case 'mp3:id3-frame':
      push('frame ID', step.frameId)
      push('size', `${step.size} B`)
      if (step.text !== undefined) push('text', step.text)
      break
    case 'mp3:xing':
      push('kind', step.isVbr ? 'Xing (VBR)' : 'Info (CBR)')
      if (step.frames !== undefined) push('frames', step.frames.toLocaleString())
      if (step.bytes !== undefined) push('stream bytes', step.bytes.toLocaleString())
      if (step.quality !== undefined) push('quality', step.quality)
      break
    case 'mp3:segment':
      push('segment', `#${step.segmentIndex + 1}`)
      push('frames', `${step.frameStart}–${step.frameStart + step.frameCount - 1}`)
      break
    case 'mp3:frame-header':
      push('frame', `#${step.frameIndex}`)
      push('version', step.version)
      push('layer', `III`)
      push('bitrate', `${step.bitrateKbps} kbps`)
      push('sample rate', `${step.sampleRateHz.toLocaleString()} Hz`)
      push('channel mode', step.channelMode)
      if (step.msStereo) push('mode extension', 'MS stereo')
      if (step.intensityStereo) push('mode extension', 'intensity stereo')
      push('padding', step.padding ? '1 (one byte more)' : '0')
      push('CRC', step.protectedByCrc ? '16-bit protected' : 'none')
      push('frame size', `${step.frameBytes} B`)
      break
    case 'mp3:crc':
      push('frame', `#${step.frameIndex}`)
      push('stored', `0x${step.stored.toString(16).padStart(4, '0')}`)
      push('computed', `0x${step.computed.toString(16).padStart(4, '0')}`)
      push('verdict', step.ok ? 'ok — the covered bytes check out' : 'MISMATCH — the frame is corrupt')
      break
    case 'mp3:side-info':
      push('frame', `#${step.frameIndex}`)
      push('granule', `${step.granule}`)
      push('channel', `${step.channel}`)
      push('part2_3_length', `${step.part23Length} bits`)
      push('big_values', `${step.bigValues} pairs`)
      push('global_gain', `${step.globalGain}`)
      push('scalefac_compress', `${step.scalefacCompress}`)
      if (step.windowSwitching) {
        push('block type', `${['?', 'start', '3 short', 'end'][step.blockType] ?? step.blockType}`)
        push('mixed block', step.mixedBlock ? 'yes' : 'no')
        push('subblock gain', step.subblockGain.join(', '))
      }
      push('tables', step.tableSelect.join(', '))
      push('region0/1 counts', `${step.region0Count}, ${step.region1Count}`)
      if (step.preflag) push('preflag', 'set')
      push('scalefac scale', step.scalefacScale ? '×4' : '×2')
      push('count1 table', step.count1Table ? 'B' : 'A')
      if (step.scfsi) push('scfsi', `0b${step.scfsi.toString(2).padStart(4, '0')}`)
      break
    case 'mp3:reservoir':
      push('frame', `#${step.frameIndex}`)
      push('main_data_begin', `${step.mainDataBegin} B back`)
      push('from reservoir', `${step.bytesFromReservoir} B`)
      push('stored after', `${step.bytesStoredAfter} B`)
      if (step.oldestReservoirFrame !== Number.MAX_SAFE_INTEGER) {
        push('earliest source frame', `#${step.oldestReservoirFrame}`)
      }
      break
    case 'mp3:scf':
      push('frame', `#${step.frameIndex}`)
      push('granule', `${step.granule}`)
      push('channel', `${step.channel}`)
      push('group', `${step.group}`)
      push('bands', `${step.bandStart}–${step.bandStart + step.values.length - 1}`)
      push('mode', step.reused ? 'reused via scfsi' : 'read from the stream')
      if (step.bits > 0) push('slen', `${step.bits} bits per value`)
      push('values', step.values.join(', '))
      break
    case 'mp3:huffman':
      push('frame', `#${step.frameIndex}`)
      push('granule', `${step.granule}`)
      push('channel', `${step.channel}`)
      push('region', `${step.region}`)
      push('table', `${step.table}`)
      push('x', step.x === 15 && step.xEscape !== undefined ? `15 + ${step.xEscape} (linbits)` : `${step.x}`)
      push('y', step.y === 15 && step.yEscape !== undefined ? `15 + ${step.yEscape} (linbits)` : `${step.y}`)
      push('code length', `${step.codeLen} bits`)
      break
    case 'mp3:count1':
      push('frame', `#${step.frameIndex}`)
      push('granule', `${step.granule}`)
      push('channel', `${step.channel}`)
      push('table', step.table ? 'B' : 'A')
      push('quad', `v=${step.v}, w=${step.w}, x=${step.x}, y=${step.y}`)
      push('code length', `${step.codeLen} bits`)
      break
    case 'mp3:granule':
      push('frame', `#${step.frameIndex}`)
      push('granule', `${step.granule}`)
      push('channel', `${step.channel}`)
      push('big-value pairs', step.bigValuePairs)
      push('count1 quads', step.count1Quads)
      push('rzero lines', step.rzero)
      push('spectrum', `#${step.spectrumIndex} (Spectrum tab)`)
      break
    case 'mp3:stereo':
      push('frame', `#${step.frameIndex}`)
      push('granule', `${step.granule}`)
      push('mode', step.mode)
      if (step.topBand !== undefined) push('top band', `${step.topBand}`)
      break
    case 'mp3:synthesis':
      push('frame', `#${step.frameIndex}`)
      push('samples', `${step.samplesPerChannel} per channel`)
      push('channels', step.channels)
      push('output bytes', `${step.outputStart}–${step.outputStart + step.pcm.byteLength}`)
      break
    case 'bz:signature':
      push('level', `${step.level} (blocks up to ${step.level * 100} KB)`)
      break
    case 'bz:field':
      push('block', `#${step.blockIndex}`)
      push('field', step.field)
      if (step.raw.length) push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('value', String(step.value))
      push('meaning', step.meaning)
      break
    case 'bz:selector':
      push('block', `#${step.blockIndex}`)
      push('selector', `#${step.selectorIndex}`)
      push('MTF position', step.mtfPosition)
      push('table', `#${step.tableIndex}`)
      break
    case 'bz:code-length':
      push('block', `#${step.blockIndex}`)
      push('table', `#${step.tableIndex}`)
      push('symbol', `#${step.symbolIndex}`)
      push('length', `${step.lengthBefore} → ${step.lengthAfter} bits`)
      break
    case 'bz:table':
      push('block', `#${step.blockIndex}`)
      push('table', `#${step.tableIndex}`)
      push('symbols', step.symbolCount)
      push('code lengths', `${step.minLen}–${step.maxLen} bits`)
      break
    case 'bz:run':
      push('block', `#${step.blockIndex}`)
      push('digits', runDigits(step.runCount).map((d) => (d === 1 ? 'RUNA' : 'RUNB')).join('+'))
      push('run count', step.runCount)
      push('byte', `0x${step.byte.toString(16).padStart(2, '0')} (the MTF front)`)
      push('BWT range', `${step.bwtStart}–${step.bwtEnd}`)
      break
    case 'bz:mtf':
      push('block', `#${step.blockIndex}`)
      push('position', step.position)
      push('byte', `0x${step.byte.toString(16).padStart(2, '0')}`)
      push('BWT position', `${step.bwtStart}`)
      break
    case 'bz:eob':
      push('block', `#${step.blockIndex}`)
      push('symbol reads', step.symbolReads)
      break
    case 'bz:bwt-row':
      push('block', `#${step.blockIndex}`)
      push('output row', `#${step.rowIndex}`)
      push('byte', `0x${step.byte.toString(16).padStart(2, '0')}`)
      push('from BWT row', `#${step.fromRow}`)
      push('RLE1 position', step.rleStart)
      break
    case 'bz:bwt-inverse':
      push('block', `#${step.blockIndex}`)
      push('rows', step.rowCount)
      break
    case 'bz:rle-run':
      push('block', `#${step.blockIndex}`)
      push('byte', `0x${step.byte.toString(16).padStart(2, '0')}`)
      push('count byte', `+${step.extra}`)
      push('copies', step.runCount)
      push('RLE1 position', step.rleStart)
      push('output range', `${step.outputStart}–${step.outputEnd}`)
      break
    case 'bz:rle-copy':
      push('block', `#${step.blockIndex}`)
      push('bytes', step.bytes.length)
      push('RLE1 range', `${step.rleStart}–${step.rleStart + step.bytes.length}`)
      push('output range', `${step.outputStart}–${step.outputEnd}`)
      break
    case 'bz:block-end':
      push('block', `#${step.blockIndex}`)
      push('CRC-32 stored', `0x${step.crcExpected.toString(16).padStart(8, '0')}`)
      push('CRC-32 computed', `0x${step.crcActual.toString(16).padStart(8, '0')}`)
      push('CRC-32 status', step.crcOk ? 'OK' : 'MISMATCH')
      push('output range', `${step.outputStart}–${step.outputEnd}`)
      break
    case 'bz:footer':
      push('stream', `#${step.streamIndex}`)
      push('combined CRC stored', `0x${step.crcExpected.toString(16).padStart(8, '0')}`)
      push('combined CRC computed', `0x${step.crcActual.toString(16).padStart(8, '0')}`)
      push('status', step.crcOk ? 'OK' : 'MISMATCH')
      break
    case 'gif:signature':
      push('version', `GIF${step.version}`)
      break
    case 'gif:screen-field':
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      push('value', String(step.value))
      push('meaning', step.meaning)
      break
    case 'gif:color-table':
      push('table', `${step.which} (frame ${step.frameIndex < 0 ? '—' : `#${step.frameIndex}`})`)
      push('colors', step.colorCount)
      break
    case 'gif:extension':
      push('extension', step.name)
      if (step.text !== null) push('text', step.text)
      break
    case 'gif:gce-field':
      push('frame', `#${step.frameIndex}`)
      push('field', step.field)
      push('value', String(step.value))
      push('meaning', step.meaning)
      break
    case 'gif:image-field':
      push('frame', `#${step.frameIndex}`)
      push('field', step.field)
      push('value', String(step.value))
      push('meaning', step.meaning)
      break
    case 'gif:sub-blocks':
      push('frame', `#${step.frameIndex}`)
      push('sub-blocks', step.count)
      push('LZW payload', `${step.byteCount.toLocaleString()} B`)
      break
    case 'gif:frame-start':
      push('frame', `#${step.frameIndex}`)
      push('size', `${step.width}×${step.height}`)
      push('pixel order', step.interlaced ? 'interlaced (4 passes)' : 'sequential')
      push('min code size', `${step.minCodeSize} bits`)
      break
    case 'gif:code-size':
      push('frame', `#${step.frameIndex}`)
      push('new width', `${step.width} bits`)
      push('reason', step.reason === 'grow' ? 'dictionary filled' : 'dictionary reset')
      break
    case 'gif:clear':
      push('frame', `#${step.frameIndex}`)
      push('next free code', step.nextCode)
      break
    case 'gif:code': {
      push('frame', `#${step.frameIndex}`)
      push('code', `${step.code} (${step.width} bits)`)
      push('pixels', step.pixels.length)
      push('decode position', `${step.decodeStart}–${step.decodeStart + step.pixels.length}`)
      if (step.entry) {
        push('new entry', `${step.entry.code} = ${step.entry.prefix} + 0x${step.entry.suffix.toString(16).padStart(2, '0')}`)
      }
      break
    }
    case 'gif:eod':
      push('frame', `#${step.frameIndex}`)
      push('codes', step.codeCount)
      push('pixels', step.pixelCount)
      break
    case '7z:signature':
      push('version', `${step.versionMajor}.${step.versionMinor}`)
      break
    case '7z:header-field':
      push('scope', step.scope)
      push('field', step.field)
      push('value', String(step.value))
      push('meaning', step.meaning)
      break
    case '7z:coder':
      push('folder', `#${step.folderIndex}`)
      push('method', step.methodId.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      push('streams', `${step.numInStreams} in / ${step.numOutStreams} out`)
      if (step.properties) push('properties', `${step.properties.length} B`)
      break
    case '7z:folder-start':
      push('folder', `#${step.folderIndex}`)
      push('pack stream', `${step.packStreamStart}–${step.packStreamStart + step.packStreamLength} (${step.packStreamLength} B)`)
      push('unpack size', `${step.unpackSize.toLocaleString()} B`)
      break
    case '7z:coder-props':
      push('folder', `#${step.folderIndex}`)
      push('method', step.method)
      push('lc / lp / pb', `${step.lc} / ${step.lp} / ${step.pb}`)
      push('dictionary', `${step.dictSize.toLocaleString()} B`)
      break
    case '7z:copy-chunk':
      push('folder', `#${step.folderIndex}`)
      push('bytes', step.bytes.length)
      push('output', `${step.outputStart}–${step.outputStart + step.bytes.length}`)
      break
    case '7z:folder-end':
      push('folder', `#${step.folderIndex}`)
      push('output', `${step.outputStart}–${step.outputEnd}`)
      if (step.crcExpected !== null) {
        push('CRC-32 stored', `0x${step.crcExpected.toString(16).padStart(8, '0')}`)
        push('CRC-32 computed', `0x${step.crcActual.toString(16).padStart(8, '0')}`)
        push('CRC-32 status', step.crcOk ? 'OK' : 'MISMATCH')
      }
      break
    case '7z:file':
      push('file', `#${step.fileIndex} (${step.name})`)
      push('output', `${step.outputStart}–${step.outputEnd}`)
      if (step.crcExpected !== null) {
        push('CRC-32 stored', `0x${step.crcExpected.toString(16).padStart(8, '0')}`)
        push('CRC-32 computed', `0x${step.crcActual.toString(16).padStart(8, '0')}`)
        push('CRC-32 status', step.crcOk ? 'OK' : 'MISMATCH')
      }
      break
    case 'jpeg:segment':
      push('marker', step.marker)
      push('payload', step.summary)
      break
    case 'jpeg:quant-table':
      push('table', `${step.tableId} (${step.precision8 ? '8' : '16'}-bit)`)
      push('values', 'natural order (see the DCT tab)')
      push('average', Math.round(step.values.reduce((n, v) => n + v, 0) / 64))
      break
    case 'jpeg:huffman-table':
      push('class', step.tc === 0 ? 'DC' : 'AC')
      push('table', `${step.th}`)
      push('symbols', step.symbols.length)
      break
    case 'jpeg:frame':
      push('size', `${step.width}×${step.height}`)
      push('precision', `${step.precision} bits`)
      push('components', step.components.map((c) => `#${c.id} ${c.h}×${c.v} (DQT ${c.tq})`).join(', '))
      break
    case 'jpeg:scan':
      push('scan', `#${step.scanIndex}`)
      push('kind', step.scanKind)
      if (step.scanKind !== 'baseline') {
        push('band', step.ss === 0 ? 'DC' : `zigzag ${step.ss}–${step.se}`)
        push('approximation', `Ah=${step.ah}, Al=${step.al}`)
      }
      push('components', step.componentCount)
      push('MCUs', step.mcuCount.toLocaleString())
      push('restart interval', step.restartInterval || 'none')
      break
    case 'jpeg:dc':
      push('scan', `#${step.scanIndex}`)
      push('component', `#${step.componentIndex}`)
      push('block', `${step.block}`)
      push('category', `${step.magnitudeCategory} bits`)
      push('bits', step.magnitudeCategory ? step.bits.toString(2).padStart(step.magnitudeCategory, '0') : '—')
      push('diff', `${step.diff} → level ${step.value}`)
      if (step.al > 0) push('shift', `value << ${step.al} (successive approximation)`)
      break
    case 'jpeg:ac':
      push('scan', `#${step.scanIndex}`)
      push('component', `#${step.componentIndex}`)
      push('block', `${step.block}`)
      push('run / size', `${step.run} / ${step.size}`)
      if (step.size) push('bits', step.bits.toString(2).padStart(step.size, '0'))
      push('value', `${step.value}`)
      if (step.al > 0) push('shift', `magnitude << ${step.al} (successive approximation)`)
      break
    case 'jpeg:refine-dc':
      push('scan', `#${step.scanIndex}`)
      push('component', `#${step.componentIndex}`)
      push('block', `${step.block}`)
      push('raw bit', `${step.bit}`)
      push('bit position', `Al=${step.al}`)
      push('level', `${step.value}`)
      break
    case 'jpeg:refine-bit':
      push('scan', `#${step.scanIndex}`)
      push('component', `#${step.componentIndex}`)
      push('block', `${step.block}`)
      push('coefficient', `${step.natural} (natural)`)
      push('correction bit', `${step.bit}`)
      push('delta', step.delta === 0 ? 'none (unchanged)' : `${step.delta > 0 ? '+' : '−'}${Math.abs(step.delta)}`)
      push('value', `${step.value}`)
      push('source', step.inEobTail ? 'EOB-run tail' : 'band walk')
      break
    case 'jpeg:eob-run':
      push('scan', `#${step.scanIndex}`)
      push('component', `#${step.componentIndex}`)
      push('block', `${step.block}`)
      push('EOBn exponent', `r=${step.r}`)
      push('extra bits', step.r ? step.extraBits.toString(2).padStart(step.r, '0') : '—')
      push('run length', `${step.runLength} blocks`)
      break
    case 'jpeg:eob':
      push('scan', `#${step.scanIndex}`)
      push('component', `#${step.componentIndex}`)
      push('block', `${step.block}`)
      push('coefficients', step.coefficientCount)
      break
    case 'jpeg:restart':
      push('scan', `#${step.scanIndex}`)
      push('RST number', step.number)
      push('after MCU', step.mcuIndex.toLocaleString())
      break
    case 'jpeg:restart-missing':
      push('scan', `#${step.scanIndex}`)
      push('expected', `RST${step.number}`)
      push('after MCU', step.mcuIndex.toLocaleString())
      push('recovery', 'decoding continues; the stream resynchronizes at the next marker')
      break
    case 'lz4:magic':
      push('frame', `#${step.frameIndex}`)
      break
    case 'lz4:descriptor':
      push('frame', `#${step.frameIndex}`)
      push('field', step.field)
      push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      push('value', step.value)
      push('meaning', step.meaning)
      break
    case 'lz4:block-header':
      push('frame', `#${step.frameIndex}`)
      push('block', `#${step.blockIndex}`)
      if (step.endMark) {
        push('type', 'EndMark')
      } else {
        push('type', step.stored ? 'stored (uncompressed)' : 'compressed')
        push('size', `${step.compressedSize.toLocaleString()} B`)
      }
      break
    case 'lz4:raw-block':
      push('frame', `#${step.frameIndex}`)
      push('block', `#${step.blockIndex}`)
      push('source', `byte ${step.byteOffset}–${step.byteOffset + step.length}`)
      push('length', step.length)
      push('output', `${step.outputStart}–${step.outputStart + step.length}`)
      break
    case 'lz4:token':
      push('frame', `#${step.frameIndex}`)
      push('block', `#${step.blockIndex}`)
      push('sequence', `#${step.sequenceIndex}`)
      push('token', `0x${step.token.toString(16).padStart(2, '0')}`)
      push('literal length', step.literalLength)
      push('match nibble', step.matchNibble)
      break
    case 'lz4:literals':
      push('frame', `#${step.frameIndex}`)
      push('block', `#${step.blockIndex}`)
      push('sequence', `#${step.sequenceIndex}`)
      push('source', `byte ${step.byteOffset}–${step.byteOffset + step.length}`)
      push('length', step.length)
      push('output', `${step.outputStart}–${step.outputStart + step.length}`)
      break
    case 'lz4:match':
      push('frame', `#${step.frameIndex}`)
      push('block', `#${step.blockIndex}`)
      push('sequence', `#${step.sequenceIndex}`)
      push('offset', step.offset)
      push('length', step.length)
      push('overlapping', step.offset < step.length ? 'yes — the copy source is inside the destination' : 'no')
      push('source', `${step.outputStart - step.offset}–${step.outputStart - step.offset + step.length}`)
      push('output', `${step.outputStart}–${step.outputStart + step.length}`)
      break
    case 'lz4:block-checksum':
      push('frame', `#${step.frameIndex}`)
      push('block', `#${step.blockIndex}`)
      push('xxh32 stored', `0x${step.expected.toString(16).padStart(8, '0')}`)
      push('xxh32 computed', `0x${step.actual.toString(16).padStart(8, '0')}`)
      push('status', step.ok ? 'OK' : 'MISMATCH')
      break
    case 'lz4:content-checksum':
      push('frame', `#${step.frameIndex}`)
      push('xxh32 stored', `0x${step.expected.toString(16).padStart(8, '0')}`)
      push('xxh32 computed', `0x${step.actual.toString(16).padStart(8, '0')}`)
      push('status', step.ok ? 'OK' : 'MISMATCH')
      break
    case 'lz4:skippable':
      push('size', `${step.size.toLocaleString()} B`)
      break
    case 'decode:error':
      push('stage', step.stage)
      push('message', step.message)
      break
    case 'br:wbits':
      push('window bits', step.windowBits)
      push('window size', `${(1 << step.windowBits).toLocaleString()} B`)
      push('max backward distance', `${((1 << step.windowBits) - 16).toLocaleString()} B`)
      break
    case 'br:metablock':
      push('meta-block', `#${step.blockIndex}`)
      push('ISLAST', step.isLast ? '1 (last)' : '0')
      if (step.isEmpty) push('ISLASTEMPTY', '1 (empty)')
      if (step.isMetadata) push('type', 'metadata')
      if (step.isUncompressed) push('type', 'uncompressed')
      push('MLEN', `${step.dataLength.toLocaleString()} B`)
      break
    case 'br:uncompressed':
      push('meta-block', `#${step.blockIndex}`)
      push('raw bytes', `${step.outputEnd - step.outputStart}`)
      push('output', `${step.outputStart}–${step.outputEnd}`)
      break
    case 'br:block-types':
      push('meta-block', `#${step.blockIndex}`)
      push('category', ['literal', 'insert-copy', 'distance'][step.blockCategory] ?? '?')
      push('NBLTYPES', step.count)
      break
    case 'br:context-map': {
      const mapKind = step.mapKind === 0 ? 'literal' : 'distance'
      push('meta-block', `#${step.blockIndex}`)
      push('map', mapKind)
      push('entries', step.size)
      push('trees', step.numTrees)
      if (step.imtf) push('inverse MTF', 'applied')
      break
    }
    case 'br:tree': {
      push('meta-block', `#${step.blockIndex}`)
      push('group', step.group)
      push('tree', `#${step.treeIndex}`)
      push('kind', step.kind)
      if (step.simpleSymbols) {
        push('symbols', step.simpleSymbols.join(', '))
        if (step.treeSelect !== undefined) push('tree select', `${step.treeSelect} → lengths ${step.treeSelect === 0 ? '2,2,2,2' : '1,2,3,3'}`)
      }
      if (step.hskip !== undefined) push('HSKIP', step.hskip)
      if (step.lengths) {
        let symbols = 0
        for (const l of step.lengths) if (l > 0) symbols++
        push('symbols', symbols)
        let minLen = 15
        let maxLen = 0
        for (const l of step.lengths) {
          if (l > 0) {
            minLen = Math.min(minLen, l)
            maxLen = Math.max(maxLen, l)
          }
        }
        if (symbols > 0) push('code lengths', `${minLen}–${maxLen} bits`)
      }
      if (step.metaLengths) {
        push('meta-code lengths', step.metaLengths.join(' '))
      }
      break
    }
    case 'br:meta-length':
      push('meta-block', `#${step.blockIndex}`)
      push('group', step.group)
      push('tree', `#${step.treeIndex}`)
      push('order position', `${step.orderIndex + 1} of 18`)
      push('defines length of', `symbol ${step.symbol}`)
      push('value', step.value === 0 ? '0 (absent)' : `${step.value} bits`)
      break
    case 'br:code-length':
      push('meta-block', `#${step.blockIndex}`)
      push('group', step.group)
      push('tree', `#${step.treeIndex}`)
      push('symbol', step.symbolIndex)
      push('code length', step.length === 0 ? '0 (absent)' : `${step.length} bits`)
      break
    case 'br:code-length-repeat': {
      push('meta-block', `#${step.blockIndex}`)
      push('group', step.group)
      push('tree', `#${step.treeIndex}`)
      push('operator', step.code === 16 ? '16 (repeat previous length)' : '17 (repeat zeros)')
      push('extra bits', `${step.repeatDelta} (${step.extraBits} bits read)`)
      push('repeat count', `${step.repeat}${step.repeat > 3 ? ' (exponential growth)' : ''}`)
      push('new symbols', `${step.delta}`)
      push('symbol range', `${step.firstSymbol}–${step.lastSymbol - 1}`)
      push('length applied', step.length === 0 ? '0' : `${step.length} bits`)
      break
    }
    case 'br:simple-symbol':
      push('meta-block', `#${step.blockIndex}`)
      push('group', step.group)
      push('tree', `#${step.treeIndex}`)
      push('read', `${step.readIndex + 1}`)
      push('symbol', step.symbol)
      push('bits per symbol', step.maxBits)
      break
    case 'br:header-end':
      push('meta-block', `#${step.blockIndex}`)
      break
    case 'br:block-switch':
      push('meta-block', `#${step.blockIndex}`)
      push('category', ['literal', 'insert-copy', 'distance'][step.blockCategory] ?? '?')
      push('new type', step.blockType)
      push('block length', step.blockLength)
      break
    case 'br:command':
      push('meta-block', `#${step.blockIndex}`)
      push('output', `${step.outputStart}`)
      push('command symbol', step.cmdCode)
      push('Huffman code', step.codeLength ? step.huffmanCode.toString(2).padStart(step.codeLength, '0') : '— (0 bits)')
      push('code length', `${step.codeLength} bits`)
      push('insert length', step.insertLength)
      push('copy length', step.copyLength)
      push('distance', step.distance === 0x7fffffff ? 'invalid' : step.distance)
      break
    case 'br:literal':
      push('meta-block', `#${step.blockIndex}`)
      push('byte', `0x${step.byte.toString(16).padStart(2, '0')} (${step.byte < 32 || step.byte > 126 ? '·' : String.fromCharCode(step.byte)})`)
      push('context', step.context)
      push('tree', `#${step.htreeIndex}`)
      push('Huffman code', step.codeLength ? step.huffmanCode.toString(2).padStart(step.codeLength, '0') : '— (0 bits)')
      push('code length', `${step.codeLength} bits`)
      push('output', `${step.outputStart}`)
      break
    case 'br:distance':
      push('meta-block', `#${step.blockIndex}`)
      push('distance symbol', step.code)
      push('Huffman code', step.codeLength ? step.huffmanCode.toString(2).padStart(step.codeLength, '0') : '— (0 bits)')
      push('code length', `${step.codeLength} bits`)
      push('distance', step.distance === 0x7fffffff ? 'invalid' : step.distance)
      push('source', step.code < 16 ? 'ring buffer' : 'explicit code + extra bits')
      break
    case 'br:copy':
      push('meta-block', `#${step.blockIndex}`)
      push('distance', step.distance)
      push('length', step.length)
      push('source', `${step.outputStart - step.distance}–${step.outputStart - step.distance + step.length}`)
      push('output', `${step.outputStart}–${step.outputStart + step.length}`)
      break
    case 'br:dictionary':
      push('meta-block', `#${step.blockIndex}`)
      push('word length', step.wordLength)
      push('word index', step.wordIndex)
      push('transform', `#${step.transformIndex}`)
      push('dictionary offset', step.wordOffset)
      push('output', `${step.outputStart}–${step.outputEnd}`)
      break

    // ---- WebP lossless ----
    case 'webp:signature':
      push('RIFF size', `${step.riffSize} B (file size − 8)`)
      break
    case 'png:signature':
      push('magic', 'PNG\r\n\x1a\n — the 8-byte PNG signature')
      break
    case 'flac:signature':
      push('magic', 'fLaC — the 4-byte FLAC stream signature')
      break
    case 'jpeg:signature':
      push('magic', 'FF D8 FF — the JPEG start-of-image marker')
      break
    case 'jpeg:eoi':
      push('marker', 'FF D9 — end of image')
      break
    case 'gif:trailer':
      push('magic', '0x3B — the GIF trailer (end of file)')
      break
    case 'lzma2:end':
      push('marker', '0x00 — the end of the LZMA2 stream')
      break
    case 'vp9:uncompressed':
      push('content', step.description ?? 'VP9 frame header')
      push('kind', 'uncompressed frame header')
      break
    case 'vp9:field':
      push('field', step.description ?? 'VP9 header field')
      push('bool decisions', `${step.bools.length}`)
      break
    case 'vp9:partition':
      push('MI position', `(${step.miRow},${step.miCol})`)
      push('parent block', `${step.bsize}`)
      push('partition', `${step.partition}`)
      push('context', `${step.context}`)
      push('bool decisions', `${step.bools.length}`)
      break
    case 'vp9:block':
      push('MI position', `(${step.miRow},${step.miCol})`)
      push('block size', `${step.bsize}`)
      push('segment', `${step.segmentId}`)
      push('skip', step.skip ? 'yes — no coefficients' : 'no')
      push('transform', `${step.txSize}/${step.txType}`)
      push('block type', step.isInter ? 'inter' : 'intra')
      if (step.isInter) {
        push('reference', `${step.refFrame}${step.refFrame2 && step.refFrame2 > 0 ? `+${step.refFrame2}` : ''}`)
        push('mode', `${step.mode}`)
        if (step.mv) push('motion vector', `(${step.mv.row},${step.mv.col})`)
        if (step.mv2) push('second motion vector', `(${step.mv2.row},${step.mv2.col})`)
        if (step.interpolationFilter !== undefined) push('interpolation filter', `${step.interpolationFilter}`)
      } else {
        push('luma mode', `${step.mode}`)
        if (step.uvMode !== undefined) push('chroma mode', `${step.uvMode}`)
        if (step.subModes) push('sub-block modes', step.subModes.join(' '))
      }
      push('bool decisions', `${step.bools.length}`)
      break
    case 'vp9:token': {
      push('MI position', `(${step.miRow},${step.miCol})`)
      push('block', `#${step.blockIndex}`)
      push('plane', step.plane === 0 ? 'Y' : step.plane === 1 ? 'U' : 'V')
      push('transform unit', `${step.tuIndex}`)
      push('transform', `${step.txSize}/${step.txType}`)
      if (step.kind === 'coeff') {
        push('kind', 'coefficient')
        push('scan position', `${step.position}`)
        push('token value', `${step.value}`)
        if (step.dequant !== undefined) {
          const shift = step.txSize === 3 ? 1 : 0
          push('dequantized', `${(step.value * step.dequant) >> shift}`)
        }
      } else if (step.kind === 'zero') {
        push('kind', 'zero run')
        push('run length', `${step.value}`)
        push('scan positions', `${step.position}–${step.position + step.value - 1}`)
      } else {
        push('kind', 'end of block')
        push('from scan position', `${step.position}`)
      }
      break
    }
    case 'vp9:tile':
      push('tile', `(${step.tileRow},${step.tileCol})`)
      push('MI rows', `${step.miRowStart}–${step.miRowEnd}`)
      push('MI columns', `${step.miColStart}–${step.miColEnd}`)
      push('byte range', `${Math.floor(step.bitStart / 8)}–${Math.ceil(step.bitEnd / 8)}`)
      break
    case 'vp9:row':
      push('MI row', `${step.miRow}`)
      push('superblock row', `${step.miRow >> 3}`)
      push('reconstructs pixel rows', `${step.miRow * 8}–${step.miRow * 8 + 7}`)
      push('loop-filter level', `${step.filterLevel}`)
      break
    case 'av1:config':
      push('field', step.field)
      push('value', step.value)
      break
    case 'av1:sequence':
      push('field', step.field)
      push('value', step.value)
      break
    case 'av1:obu':
      push('OBU type', `${step.obuType} (${step.obuName})`)
      push('payload bytes', `${step.payloadSize}`)
      push('byte range', `${Math.floor(step.bitStart / 8)}–${Math.ceil(step.bitEnd / 8)}`)
      break
    case 'av1:frame-header':
      push('field', step.field)
      push('value', step.value)
      break
    case 'av1:symbol':
      push('field', av1SymbolFieldName(step.field))
      push('value', `${step.value}`)
      push('CDF context', `${step.context}`)
      push('symbol probability', `${step.cdf}`)
      push('range', `${step.range}`)
      push('CDF count', `${step.count}`)
      push('tile', `${step.tileIndex}`)
      push('block', `${step.blockIndex}`)
      break
    case 'av1:partition':
      push('MI position', `(${step.miRow},${step.miCol})`)
      push('block size', `${step.bsize}`)
      push('partition', `${step.partition}`)
      push('context', `${step.context}`)
      break
    case 'av1:block':
      push('MI position', `(${step.miRow},${step.miCol})`)
      push('block size', `${step.bsize}`)
      push('segment', `${step.segmentId}`)
      push('skip', step.skip ? 'yes — no coefficients' : 'no')
      push('transform', `${step.txSize}/${step.txType}`)
      push('block type', step.useIntrabc ? 'intra block copy' : step.isInter ? 'inter' : 'intra')
      if (step.useIntrabc) {
        push('prediction source', 'current frame (already reconstructed area)')
        if (step.mv) push('displacement vector', `(${step.mv.row},${step.mv.col})`)
      } else if (step.paletteY || step.paletteUv) {
        push('prediction source', 'palette')
        if (step.paletteY) push('luma palette', `${step.paletteY} colors`)
        if (step.paletteUv) push('chroma palette', `${step.paletteUv} colors`)
      } else if (step.isInter) {
        push('reference', `${step.refFrame}${step.refFrame2 !== undefined && step.refFrame2 > 0 ? `+${step.refFrame2}` : ''}`)
        push('mode', `${step.mode}`)
        if (step.mv) push('motion vector', `(${step.mv.row},${step.mv.col})`)
        if (step.mv2) push('second motion vector', `(${step.mv2.row},${step.mv2.col})`)
        if (step.interpolationFilter !== undefined) push('interpolation filter', `${step.interpolationFilter}`)
      } else {
        push('luma mode', `${step.mode}`)
        if (step.uvMode !== undefined) push('chroma mode', `${step.uvMode}`)
      }
      break
    case 'av1:token': {
      push('MI position', `(${step.miRow},${step.miCol})`)
      push('block', `#${step.blockIndex}`)
      push('plane', step.plane === 0 ? 'Y' : step.plane === 1 ? 'U' : 'V')
      push('transform unit', `${step.tuIndex}`)
      push('transform', `${step.txSize}/${step.txType}`)
      if (step.kind === 'coeff') {
        push('kind', 'coefficient')
        push('scan position', `${step.position}`)
        push('token value', `${step.value}`)
        if (step.dequant !== undefined) {
          const shift = step.dequantShift ?? 0
          const magnitude = (Math.abs(step.value) * step.dequant) >> shift
          push('dequantized', `${step.value < 0 ? -magnitude : magnitude}`)
        }
      } else if (step.kind === 'zero') {
        push('kind', 'zero coefficient')
        push('scan position', `${step.position}`)
      } else {
        push('kind', 'end of block')
        push('from scan position', `${step.position}`)
      }
      break
    }
    case 'av1:tile':
      push('tile', `(${step.tileRow},${step.tileCol})`)
      push('MI rows', `${step.miRowStart}–${step.miRowEnd}`)
      push('MI columns', `${step.miColStart}–${step.miColEnd}`)
      push('byte range', `${Math.floor(step.bitStart / 8)}–${Math.ceil(step.bitEnd / 8)}`)
      break
    case 'av1:row': {
      const sb = step.sbSize ?? 128
      push('MI row', `${step.miRow}`)
      push('superblock row', `${step.miRow >> (sb === 128 ? 5 : 4)}`)
      push('reconstructs pixel rows', `${step.miRow * 4}–${step.miRow * 4 + sb - 1}`)
      break
    }
    case 'av1:show-existing':
      push('reference slot', `${step.slot}`)
      break
    case 'vp8:uncompressed':
      if (step.width !== undefined) push('dimensions', `${step.width}×${step.height} pixels`)
      else push('content', 'the keyframe\'s uncompressed header (start code + dimensions)')
      break
    case 'ogg:page':
      push('page', step.pageIndex)
      push('segments', `${step.segmentCount} (${step.payloadSize.toLocaleString()} B payload)`)
      push('serial', `0x${step.serial.toString(16)}`)
      push('sequence', step.sequence)
      if (step.bos) push('flags', 'first page of its stream (bos)')
      if (step.eos) push('flags', 'last page of its stream (eos)')
      if (step.continued) push('flags', 'continues the previous page\'s packet')
      if (!step.crcOk) push('crc', 'MISMATCH')
      break
    case 'ogg:packet':
      push('packet', step.packetIndex)
      push('size', `${step.size} B`)
      if (!step.complete) push('span', `continues across ${step.pageSpan} pages`)
      break
    case 'opus:head-field':
    case 'opus:tags':
      push('field', step.field)
      push('value', String(step.value))
      break
    case 'opus:toc':
      push('packet', step.packetIndex)
      push('config', `${step.config} (${step.mode}, ${step.bandwidth})`)
      push('frame', `${step.frameDurationMs} ms${step.stereo ? ' stereo' : ''}`)
      break
    case 'opus:frame-size':
      push('packet', step.packetIndex)
      push('frame', step.frameIndex)
      push('length', `${step.length} samples`)
      break
    case 'opus:padding':
      push('packet', step.packetIndex)
      push('padding', `${step.paddingBytes} B (header ${step.headerBytes} B)`)
      break
    case 'vorbis:identification':
      push('field', step.field)
      push('value', String(step.value))
      push('meaning', step.meaning)
      break
    case 'vorbis:comment':
      push('field', step.field)
      if (step.commentIndex !== undefined) push('comment', step.commentIndex)
      push('value', step.value)
      break
    case 'vorbis:setup':
      push('codebooks', step.codebooks)
      push('time domains', step.timeDomains)
      push('floors', step.floors)
      push('residues', step.residues)
      push('mappings', step.mappings)
      push('modes', step.modes)
      break
    case 'vorbis:codebook':
      push('codebook', step.codebookIndex)
      push('dimensions', step.dimensions)
      push('entries', `${step.usedEntries} used of ${step.entries}`)
      push('length packing', step.ordered ? 'ordered' : step.sparse ? 'sparse' : 'flat')
      push('codeword lengths', `${step.minLength}–${step.maxLength} bits`)
      push('lookup type', step.lookupType)
      break
    case 'vorbis:time-domain-transform':
      push('transform', step.transformIndex)
      push('type', step.transformType)
      break
    case 'vorbis:floor-config':
      push('floor', step.floorIndex)
      push('type', step.floorType)
      push('details', step.details)
      break
    case 'vorbis:residue-config':
      push('residue', step.residueIndex)
      push('type', step.residueType)
      push('range', `${step.begin}–${step.end}`)
      push('partition size', step.partitionSize)
      push('classifications', step.classifications)
      push('classbook', step.classbook)
      break
    case 'vorbis:mapping':
      push('mapping', step.mappingIndex)
      push('type', step.mappingType)
      push('submaps', step.submaps)
      push('coupling steps', step.couplingSteps)
      push('details', step.details)
      break
    case 'vorbis:mode-config':
      push('mode', step.modeIndex)
      push('block', step.blockFlag ? 'long' : 'short')
      push('window type', step.windowType)
      push('transform type', step.transformType)
      push('mapping', step.mapping)
      break
    case 'vorbis:segment':
      push('segment', step.segmentIndex)
      push('packets', `${step.packetStart}–${step.packetStart + step.packetCount - 1}`)
      push('count', step.packetCount)
      break
    case 'vorbis:packet':
      push('packet', step.packetIndex)
      push('mode', step.mode)
      push('block', `${step.blockSize} samples (${step.longBlock ? 'long' : 'short'})`)
      if (step.previousWindowFlag !== undefined) {
        push('window flags', `${step.previousWindowFlag ? 'long' : 'short'} / ${step.nextWindowFlag ? 'long' : 'short'}`)
      }
      push('mapping', step.mapping)
      break
    case 'vorbis:floor-read':
      push('packet', step.packetIndex)
      push('channel', step.channel)
      push('floor', step.floorNumber)
      push('partition', step.partition)
      push('book', step.book < 0 ? 'raw post bits' : step.book)
      push('entry', step.entry)
      if (step.book < 0) {
        push('raw Y bits', `${step.y} (${step.codeLen} bits)`)
      } else {
        if (step.codeLen > 0) push('code', `${step.code.toString(2).padStart(step.codeLen, '0')} (${step.codeLen} bits)`)
        if (step.master) push('class value', step.y)
        else push('X / Y', `${step.x} / ${step.y}`)
      }
      break
    case 'vorbis:floor':
      push('packet', step.packetIndex)
      push('channel', step.channel)
      push('floor', step.floorNumber)
      push('nonzero', step.nonzero ? 'yes' : 'no (silent floor)')
      push('multiplier', step.multiplier)
      push('Y values', step.yValues.length)
      break
    case 'vorbis:residue':
      push('packet', step.packetIndex)
      push('submap', step.submap)
      push('stage', step.stage)
      if (step.partition !== undefined) push('partition', step.partition)
      if (step.classification !== undefined) push('class', step.classification)
      if (step.pass !== undefined) push('pass', step.pass)
      if (step.book !== undefined) push('book', step.book)
      if (step.entry !== undefined) push('entry', step.entry)
      if (step.codeLen) push('code', `${(step.code ?? 0).toString(2).padStart(step.codeLen, '0')} (${step.codeLen} bits)`)
      if (step.channel !== undefined) push('channel', step.channel < 0 ? 'interleaved' : step.channel)
      if (step.offset !== undefined) push('offset', step.offset)
      if (step.valueCount !== undefined) push('values', step.valueCount)
      break
    case 'vorbis:coupling':
      push('packet', step.packetIndex)
      push('pair', step.pairIndex)
      push('magnitude channel', step.magnitudeChannel)
      push('angle channel', step.angleChannel)
      push('bins', `${step.binStart}–${step.binEnd}`)
      push('bits', 'none — arithmetic on decoded residue')
      break
    case 'vorbis:synthesis':
      push('packet', step.packetIndex)
      push('block', `${step.blockSize} samples`)
      push('channels', step.channels)
      push('samples per channel', step.samplesPerChannel)
      push('sample rate', `${step.sampleRate} Hz`)
      push('PCM bytes', `${step.outputStart}–${step.outputStart + step.pcm.byteLength}`)
      push('spectra', `${step.spectra.length} channels`)
      break
    case 'jpeg:huffman-count':
      push('table', `${step.tc === 0 ? 'DC' : 'AC'} ${step.th}`)
      push('count', `${step.count} codes of length ${step.length}`)
      break
    case 'jpeg:huffman-symbol':
      push('table', `${step.tc === 0 ? 'DC' : 'AC'} ${step.th}`)
      push('symbol', step.symbol)
      push('code', `${step.code.toString(2).padStart(step.length, '0')} (${step.length} bits)`)
      break
    case 'jpeg:quant-value':
      push('table', step.tableId)
      push('position', `zigzag ${step.zigzagIndex} → natural ${step.naturalIndex}`)
      push('value', step.value)
      break
    case 'zip:lzma-header-field':
      push('entry', step.entryIndex)
      push('field', step.field)
      push('value', step.value)
      break
    case 'zstd:huffman-header':
      push('mode', step.mode)
      push('weights', `${step.weightCount} × ${step.regionSize} B`)
      break
    case 'zstd:huffman-weight-raw':
      push('weight', step.weightIndex)
      push('value', step.value)
      break
    case 'zstd:weights-init':
      push('states', `${step.state1}, ${step.state2}`)
      break
    case 'celt:band':
      push('band', step.band)
      push('width', `${step.width} bins`)
      push('bits', step.bits)
      break
    case 'celt:energy':
      push('band', step.band)
      push('channel', step.channel)
      push('energy', step.energy)
      break
    case 'celt:pvq':
      push('band', step.band)
      push('channel', step.channel)
      push('shape', `${step.k} of ${step.n} pulses (index ${step.index})`)
      break
    case 'celt:allocation':
      push('PVQ bits/band', step.bits.join(', '))
      if (step.isTransient) push('mode', 'transient')
      if (step.intra) push('mode', 'intra')
      break
    case 'celt:boost':
      push('band', step.band)
      push('boost', `+${step.boost} bits`)
      break
    case 'celt:synthesis':
      push('stage', step.stage)
      push('channel', step.channel)
      break
    case 'celt:ec-init':
      push('range', step.rng)
      push('consumed', `${step.bytesConsumed} B`)
      break
    case 'silk:type':
      push('channel', step.channel)
      push('signal', step.signalType)
      push('quant offset', step.quantOffsetType)
      break
    case 'silk:audio':
      push('frame', step.frameIndex)
      push('samples', `${step.values.length} @ ${step.fsKHz} kHz`)
      break
    case 'silk:gain':
      push('channel', step.channel)
      push('gains', `${step.gainsDb.join(', ')} dB`)
      break
    case 'silk:pitch':
      push('channel', step.channel)
      push('lags', `${step.lags.join(', ')}`)
      break
    case 'silk:pulses':
      push('channel', step.channel)
      push('stage', step.stage)
      break
    case 'silk:lsf':
      push('channel', step.channel)
      push('stage', step.stage)
      if (step.coefficient !== undefined) push('coefficient', step.coefficient)
      break
    case 'silk:stereo':
      push('prediction', String(step.predQ13))
      if (step.midOnly) push('mode', 'mid-only')
      break
    case 'silk:flags':
      if (step.vads.length) push('VAD', step.vads.join(', '))
      push('frames/packet', step.nFramesPerPacket)
      break
    case 'silk:synthesis':
      push('channel', step.channel)
      push('stage', step.stage)
      push('frame', step.frameIndex)
      break
    case 'avc:nal':
      push('nal type', `${step.nalType} — ${step.context || 'a NAL unit'}`)
      push('ref idc', step.refIdc)
      push('size', `${step.size} B`)
      break
    case 'avc:field': {
      const where = step.nal === 'sps' ? 'in SPS' : step.nal === 'pps' ? 'in PPS' : 'in slice'
      push(where, step.field)
      push('value', typeof step.value === 'number' ? step.value.toLocaleString() : step.value)
      if (step.meaning) push('meaning', step.meaning)
      break
    }
    case 'avc:mb': {
      push('macroblock', `(${step.mbRow},${step.mbCol}) — index ${step.mbIndex}`)
      push(
        'mb_type',
        step.mbType === 25
          ? '25 — I_PCM (raw samples)'
          : step.mbType === 0
            ? '0 — I_NxN'
            : `${step.mbType} — I_16x16 (mode ${INTRA_16x16[step.predMode]}, chroma CBP ${step.cbpChroma}, AC ${step.mbType >= 13 ? 'coded' : 'skipped'})`,
      )
      if (step.subModes) {
        const predicted = step.subModes.filter((m) => m < 0).length
        push('luma modes', `${step.subModes.length} blocks — ${predicted} use the predicted mode`)
        push('mode values', step.subModes.map((m) => (m < 0 ? 'P' : String(m))).join(' '))
      }
      push('chroma mode', `${step.chromaMode} — ${INTRA_CHROMA[step.chromaMode]}`)
      push('coded blocks', `luma AC 0x${step.cbpLuma.toString(16)}, chroma ${step.cbpChroma === 0 ? 'none' : step.cbpChroma === 1 ? 'DC only' : 'DC + AC'}`)
      push('mb_qp_delta', `${step.qpDelta >= 0 ? '+' : '−'}${Math.abs(step.qpDelta)}`)
      push('codes', `${step.codes.length} — the Blocks & Codes tab walks them`)
      push('decoder', step.codes.some((c) => c.kind === 'cabac') ? 'CABAC' : 'CAVLC')
      break
    }
    case 'avc:cabac': {
      push('decoder', 'CABAC')
      push('macroblock', `(${step.mbRow},${step.mbCol}) — index ${step.mbIndex}`)
      push('block', `${step.plane === 0 ? 'luma' : step.plane === 1 ? 'Cb' : 'Cr'} ${step.block}${step.isDc ? ' DC' : ''} — category ${step.cat}`)
      if (step.kind === 'cbf') {
        push('read', `coded_block_flag = ${step.value}`)
        push('context inc', `left ${step.leftCoded ? 'coded' : 'empty'} + 2 × top ${step.topCoded ? 'coded' : 'empty'}`)
      } else if (step.kind === 'sig') {
        push('read', `significant_coeff_flag[${step.position}] = ${step.value}`)
      } else if (step.kind === 'last') {
        push('read', `last_significant_coeff_flag[${step.position}] = ${step.value}`)
      } else {
        push('read', `level at scan position ${step.position} = ${step.value}`)
        push('node context', `${step.nodeCtx} (before this coefficient's greater1 bin)`)
      }
      const ctxBins = step.bins.filter((b) => b.ctxIdx !== null)
      push('bins', `${step.bins.length} (${ctxBins.length} context-coded, ${step.bins.length - ctxBins.length} bypass)`)
      if (ctxBins.length > 0) {
        const states = ctxBins.map((b) => `${b.ctxIdx}:${b.stateBefore}→${b.bin === b.valMps ? 'MPS' : 'LPS'}`)
        push('contexts', states.join(' '))
      }
      push('interval after', `range ${step.rangeAfter} · offset ${step.offsetAfter}`)
      break
    }
    case 'avc:cavlc': {
      push('decoder', 'CAVLC')
      push('macroblock', `(${step.mbRow},${step.mbCol}) — index ${step.mbIndex}`)
      push('block', `${step.plane === 0 ? 'luma' : step.plane === 1 ? 'Cb' : 'Cr'} ${step.block}${step.isDc ? ' DC' : ''}`)
      if (step.code !== undefined) push('code', `${INTRA_BINARY(step.code, step.codeLen)} (${step.codeLen} bits)`)
      if (step.kind === 'coeff-token') {
        push('nC', `${step.nC} → table ${step.table}`)
        push('coefficients', `${step.totalCoeff} (${step.trailingOnes} trailing one${step.trailingOnes === 1 ? '' : 's'})`)
      }
      if (step.kind === 't1' || step.kind === 'level') push('scan index', `${step.k} (0 = last in zigzag order)`)
      if (step.kind === 't1' || step.kind === 'level') push('value', `${step.value}`)
      if (step.kind === 'level') {
        push('level_prefix', `${step.levelPrefix}`)
        push('suffixLength', `${step.suffixLength}`)
      }
      if (step.kind === 'total-zeros') push('zeros between', `${step.totalZeros}`)
      if (step.kind === 'run-before') {
        push('zerosLeft', `${step.zerosLeft} before this read`)
        push('run', `${step.run}`)
        push('lands at zigzag', `${step.zigzag}`)
      }
      break
    }
    case 'mp4:box':
      push('box', step.boxType)
      push('size', `${step.size.toLocaleString()} B`)
      push('payload at', `byte ${step.byteStart.toLocaleString()}`)
      push('depth', step.depth)
      if (step.container) push('contains', 'sub-boxes — the steps that follow')
      break
    case 'mp4:field':
      push('box', step.boxType)
      push('field', step.field)
      push('value', typeof step.value === 'number' ? step.value.toLocaleString() : step.value)
      break
    case 'mkv:element':
      push('element', step.elementName)
      push('EBML id', `0x${step.elementId.toString(16)}`)
      push('payload size', `${step.size.toLocaleString()} B`)
      push('depth', step.depth)
      if (step.value !== undefined) push('value', step.value.toLocaleString())
      break
    case 'webp:anim':
      push('background', `rgba(${step.background.join(', ')})`)
      push('loop', step.loopCount === 0 ? 'forever' : `${step.loopCount}×`)
      break
    case 'webp:anmf':
      push('frame', step.frameIndex)
      push('placement', `${step.width}×${step.height} at (${step.x},${step.y})`)
      push('duration', `${step.durationMs} ms`)
      push('disposal', step.disposeBackground ? 'to background (transparent)' : 'keep')
      push('blending', step.noBlend ? 'none (overwrite)' : 'alpha blending')
      break
    case 'webp:frame':
      push('frame', step.frameIndex)
      push('placement', `${step.width}×${step.height} at (${step.x},${step.y})`)
      push('key frame', step.isKey ? 'yes — starts fresh, never blends' : 'no')
      push('disposal', step.disposeBackground ? 'to background (transparent)' : 'keep')
      push('blending', step.noBlend ? 'none (overwrite)' : 'alpha blending')
      break
    case 'webp:alpha-header':
      push('method', step.method === 0 ? 'raw W×H bytes' : 'lossless (VP8L) compressed')
      push('filter', ['none', 'horizontal', 'vertical', 'gradient'][step.filter] ?? step.filter)
      if (step.preProcessing) push('pre-processing', `level reduction (${step.preProcessing})`)
      break
    case 'vp8:mb': {
      push('macroblock', `(${step.mbRow},${step.mbCol})`)
      push('segment', String(step.segmentId))
      push('coefficients', step.skip ? 'none (skipped)' : 'present')
      const ref = step.refFrame ?? 0
      if (ref !== 0) {
        const refName = ref === 1 ? 'last' : ref === 2 ? 'golden' : 'alt-ref'
        const interName = INTER_MODE_NAMES[step.interMode ?? -1] ?? `inter mode ${step.interMode}`
        push('reference', `${refName} (${ref})`)
        push('inter mode', interName)
        if (step.mv) push('motion vector', `(${step.mv.row},${step.mv.col}) 1/8 px`)
        if (step.splitConfig !== undefined) {
          push(
            'split shape',
            ['16×8', '8×16', '8×8', '4×4'][step.splitConfig] ?? String(step.splitConfig),
          )
        }
        if (step.mv4?.length === 16) {
          push(
            'sub-block MVs',
            step.mv4.map((mv) => `(${mv.row},${mv.col})`).join(' '),
          )
        }
      } else {
        push('luma mode', step.ymode === 4 ? 'B_PRED (4×4)' : YMODE_NAMES[step.ymode]!)
        if (step.bmodes) push('4×4 modes', step.bmodes.map((m) => BMODE_NAMES[m]!).join(' '))
        push('chroma mode', UV_MODE_NAMES[step.uvmode]!)
      }
      push('bool decisions', `${step.bools.length}`)
      break
    }
    case 'vp8:row':
      push('macroblock row', String(step.mbRow))
      push('reconstructs', `pixel rows ${step.mbRow * 16}–${step.mbRow * 16 + 15}`)
      push(
        'loop filter',
        step.filterType === 0 ? 'off (level 0)' : `${step.filterType === 1 ? 'simple' : 'normal'}, level ${step.filterLevel}`,
      )
      break
    case 'webp:chunk':
      push('chunk', step.fourCC)
      push('size', `${step.size} B`)
      push('payload at', `byte ${step.byteStart}`)
      if (step.padded) push('padding', '1 byte (odd size)')
      break
    case 'webp:header-field':
      push('field', step.field)
      if (step.raw) push('raw bytes', step.raw.map((b) => b.toString(16).padStart(2, '0')).join(' '))
      if (step.value !== undefined) push('value', String(step.value))
      push('meaning', step.meaning)
      break
    case 'webp:transform':
      push('transform', `#${step.index} (${step.transformType})`)
      if (step.sizeBits !== undefined) push('block size', `${1 << step.sizeBits}×${1 << step.sizeBits} pixels`)
      if (step.colorTableSize !== undefined) push('palette size', `${step.colorTableSize} colors`)
      if (step.widthBits !== undefined && step.widthBits > 0) {
        push('pixel bundling', `${1 << step.widthBits} pixels per green byte (${8 >> step.widthBits} bits each)`)
      }
      break
    case 'webp:color-cache':
      push('image', step.image)
      push('present', step.present ? 'yes' : 'no')
      if (step.bits !== undefined) push('cache size', `${1 << step.bits} entries (${step.bits} bits)`)
      break
    case 'webp:meta-prefix':
      push('present', step.present ? 'yes (spatially variant)' : 'no (one group)')
      if (step.present) {
        push('prefix bits', step.prefixBits!)
        push('entropy image', `${step.mapWidth}×${step.mapHeight}`)
        push('groups', step.numGroups!)
      }
      break
    case 'webp:simple-code':
      push('image', step.image)
      push('group', `#${step.groupIndex}`)
      push('code', step.which)
      push('symbols', `${step.symbol0}${step.symbol1 !== undefined ? `, ${step.symbol1}` : ''}`)
      push('symbol count', step.numSymbols)
      push('first symbol read', step.is8Bit ? '8 bits' : '1 bit')
      break
    case 'webp:cl-length':
      push('image', step.image)
      push('group', `#${step.groupIndex}`)
      push('code', step.which)
      push('read index', step.readIndex)
      push('code-length symbol', step.symbol)
      push('length', step.value)
      break
    case 'webp:code-length':
      push('image', step.image)
      push('group', `#${step.groupIndex}`)
      push('code', step.which)
      push('alphabet position', step.position)
      push('code length', step.symbol)
      break
    case 'webp:code-length-repeat':
      push('image', step.image)
      push('group', `#${step.groupIndex}`)
      push('code', step.which)
      push('op', step.op)
      push('repeat', step.repeat)
      push('extra bits raw', step.extraBitsRaw)
      push('repeated length', step.value)
      break
    case 'webp:code-table':
      push('image', step.image)
      push('group', `#${step.groupIndex}`)
      push('code', step.which)
      push('symbols', step.table.symbolCount)
      push('complete', step.table.complete ? 'yes' : 'no')
      if (step.maxSymbol !== undefined) push('max_symbol', step.maxSymbol)
      break
    case 'webp:pixel:literal':
      push('image', step.image)
      if (step.image === 'main') {
        push('pixel', `(${step.x}, ${step.y})`)
        push('group', `#${step.groupIndex}`)
        push('green', `${step.green} (code ${step.greenLen} bit${step.greenLen === 1 ? '' : 's'})`)
        push('red', `${step.red} (code ${step.redLen} bit${step.redLen === 1 ? '' : 's'})`)
        push('blue', `${step.blue} (code ${step.blueLen} bit${step.blueLen === 1 ? '' : 's'})`)
        push('alpha', `${step.alpha} (code ${step.alphaLen} bit${step.alphaLen === 1 ? '' : 's'})`)
        push('ARGB', `#${((step.alpha << 24) | (step.red << 16) | (step.green << 8) | step.blue).toString(16).padStart(8, '0')}`)
        push('output', `bytes ${step.outputStart}–${step.outputStart! + 4}`)
      } else {
        push('map pixel', `(${step.x}, ${step.y})`)
        push('green/red/blue/alpha', `${step.green}, ${step.red}, ${step.blue}, ${step.alpha}`)
      }
      break
    case 'webp:pixel:cache':
      push('image', step.image)
      push('pixel', `(${step.x}, ${step.y})`)
      push('group', `#${step.groupIndex}`)
      push('cache slot', step.cacheIndex)
      push('green code', `${step.greenLen} bit${step.greenLen === 1 ? '' : 's'}`)
      push('ARGB', `#${step.argb.toString(16).padStart(8, '0')}`)
      if (step.outputStart !== undefined) push('output', `bytes ${step.outputStart}–${step.outputStart + 4}`)
      break
    case 'webp:pixel:copy': {
      push('image', step.image)
      push('pixel', `(${step.x}, ${step.y})`)
      push('group', `#${step.groupIndex}`)
      push('length code', `${step.lengthSymbol} (${step.lengthCodeLen} bits)`)
      if (step.lengthExtraCount > 0) {
        push('length extra', `+${step.lengthExtraCount} bits (raw ${step.lengthExtraRaw}) → ${step.length}`)
      }
      push('length', step.length)
      push('distance code', `${step.distSymbol} (${step.distCodeLen} bits)`)
      if (step.distExtraCount > 0) {
        push('distance extra', `+${step.distExtraCount} bits (raw ${step.distExtraRaw}) → code ${step.distCode}`)
      }
      if (step.distCode <= 120) {
        push('2D offset', `(${planeOffsetOf(step.distCode)?.[0]}, ${planeOffsetOf(step.distCode)?.[1]}) — distance code ${step.distCode}`)
      }
      push('distance', `${step.distance} pixels`)
      if (step.distance < step.length) push('overlap', `repeats every ${step.distance} pixels`)
      if (step.outputStart !== undefined) push('output', `bytes ${step.outputStart}–${step.outputStart + 4 * step.length}`)
      break
    }
    case 'webp:scanline':
      push('row', step.rowIndex)
      push('residual range', `bytes ${step.residualStart}–${step.residualEnd}`)
      break
    case 'vp8:field':
      push('bool decisions', `${step.bools.length}`)
      break
    case 'vp8:token': {
      push('macroblock', `(${step.mbRow},${step.mbCol})`)
      push(
        'block',
        step.plane === 0 ? 'Y2 (luma DCs)' : `${['', 'Y', 'U', 'V'][step.plane]} ${step.block}`,
      )
      if (step.kind === 'coeff') {
        push('kind', 'coefficient')
        push('position', `zigzag ${step.position} (natural ${K_ZIGZAG[step.position]})`)
        push('token value', `${step.value}`)
        if (step.dequant !== undefined) push('dequantized', `${step.value * step.dequant}`)
      } else if (step.kind === 'zero') {
        push('kind', 'zero run')
        push('run length', `${step.value}`)
        push('positions', `${step.position}–${step.position + step.value - 1}`)
      } else {
        push('kind', 'end of block')
        push('from position', `${step.position}`)
      }
      break
    }

    case 'aac:config':
      push('source', step.source === 'adts' ? 'ADTS header' : 'AudioSpecificConfig')
      push('audio object type', step.audioObjectType)
      push('sample rate', `${step.sampleRateHz.toLocaleString()} Hz (index ${step.sampleRateIndex})`)
      push('channel configuration', `${step.channelConfiguration} (${step.channels} channels)`)
      push('frame length', `${step.frameLength} samples (frameLengthFlag ${step.frameLengthFlag})`)
      push('SBR', step.sbr ? 'present — rejected' : 'absent')
      push('Parametric Stereo', step.ps ? 'present — rejected' : 'absent')
      push('depends on core coder', step.dependsOnCoreCoder ? 'yes — rejected' : 'no')
      break
    case 'aac:adts-header':
      push('frame', step.frameIndex)
      push('MPEG ID', step.mpegId)
      push('profile', `${step.profile} (AAC object type ${step.profile + 1})`)
      push('sample rate', `${step.sampleRateHz.toLocaleString()} Hz (index ${step.sampleRateIndex})`)
      push('channel configuration', step.channelConfiguration)
      push('frame length', `${step.frameLengthBytes} bytes`)
      push('protection', step.protectionAbsent ? 'absent (no CRC)' : 'CRC present')
      push('raw data blocks', step.numRawDataBlocks)
      push('buffer fullness', step.bufferFullness)
      break
    case 'aac:element':
      push('frame', step.frameIndex)
      push('element', `#${step.elementIndex} (type ${step.elementType}, id ${step.elementId})`)
      push('channels', step.channels)
      if (step.elementType === 1) push('common window', step.commonWindow ? 'yes' : 'no')
      break
    case 'aac:ics':
      push('frame', step.frameIndex)
      push('channel', step.channel)
      push('window sequence', ['only long', 'long start', 'eight short', 'long stop'][step.windowSequence])
      push('window shape', step.windowShape ? 'KBD' : 'sine')
      push('max_sfb', step.maxSfb)
      push('window groups', `${step.numWindowGroups} (${step.groupLengths.join(', ')})`)
      push('windows', step.numWindows)
      push('global gain', step.globalGain)
      push('predictor data', step.predictorPresent ? 'present — rejected' : 'absent')
      break
    case 'aac:section':
      push('frame', step.frameIndex)
      push('channel', step.channel)
      push('group', step.group)
      push('scalefactor bands', `${step.sfbStart}–${step.sfbEnd - 1}`)
      push('codebook', step.codebook === 0 ? '0 (zero)' : step.codebook === 13 ? '13 (noise)' : step.codebook === 14 ? '14 (intensity, out of phase)' : step.codebook === 15 ? '15 (intensity, in phase)' : `${step.codebook}`)
      break
    case 'aac:scalefactor':
      push('frame', step.frameIndex)
      push('channel', step.channel)
      push('group', step.group)
      push('scalefactor band', step.sfb)
      push('codebook', step.codebook)
      push('symbol', step.symbol)
      push('delta', step.delta)
      push('value', step.value)
      push('Huffman code', `${step.codeLen ? step.code.toString(2).padStart(step.codeLen, '0') : '(none)'} (${step.codeLen} bits)`)
      if (step.noisePreamble !== undefined) push('noise preamble', step.noisePreamble ? 'yes (9-bit)' : 'no')
      break
    case 'aac:spectral':
      push('frame', step.frameIndex)
      push('channel', step.channel)
      push('group', step.group)
      push('window in group', step.windowInGroup)
      push('scalefactor band', step.sfb)
      push('codebook', step.codebook)
      push('spectral lines', `${step.lineStart}–${step.lineStart + step.lineCount - 1}`)
      push('quantized', `[${step.quantized.join(', ')}]`)
      push('dequantized', `[${step.values.map((v) => v.toFixed(3)).join(', ')}]`)
      push('Huffman code', `${step.codeLen ? step.code.toString(2).padStart(step.codeLen, '0') : '(none)'} (${step.codeLen} bits)`)
      push('sign bits', step.signBits)
      push('escape', step.escape ? 'yes' : 'no')
      break
    case 'aac:pulse':
      push('frame', step.frameIndex)
      push('channel', step.channel)
      push('pulse start band', step.pulseStartSfb)
      push('positions', step.positions.join(', '))
      push('amplitudes', step.amplitudes.join(', '))
      break
    case 'aac:tns':
      push('frame', step.frameIndex)
      push('channel', step.channel)
      push('window', step.window)
      push('filter', step.filter)
      push('length', `${step.length} bands`)
      push('order', step.order)
      push('direction', step.direction ? 'backward' : 'forward')
      push('coefficient resolution', step.coefRes)
      push('coefficient compression', step.coefCompress)
      push('short-window field widths', step.shortWindow ? 'yes' : 'no')
      push('coefficients', step.coefficients.map((c) => c.toFixed(4)).join(', '))
      break
    case 'aac:stereo':
      push('frame', step.frameIndex)
      push('element', `#${step.elementIndex}`)
      push('mode', step.mode)
      if (step.msMaskPresent !== undefined) push('ms_mask_present', step.msMaskPresent)
      push('mask/flags', step.flags.join(' '))
      break
    case 'aac:synthesis':
      push('frame', step.frameIndex)
      push('samples per channel', step.samplesPerChannel)
      push('channels', step.channels)
      push('PCM bytes', `${step.outputStart}–${step.outputStart + step.pcm.byteLength}`)
      push('window sequences', step.windowSequences.map((s) => ['only long', 'long start', 'eight short', 'long stop'][s]).join(', '))
      push('spectrum snapshots', `${step.spectra.length} coded channel${step.spectra.length === 1 ? '' : 's'} (exact filterbank input)`)
      break
    case 'aac:segment':
      push('segment', step.segmentIndex)
      push('frame range', `${step.frameStart}–${step.frameStart + step.frameCount - 1}`)
      push('frames', step.frameCount)
      break
  }
  return rows
}
