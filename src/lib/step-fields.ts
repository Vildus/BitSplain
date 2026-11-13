/**
 * Structured field extraction for the step inspector: turns any DecodeStep
 * into label/value rows for display. Pure and unit-tested.
 */
import type { DecodeStep } from '@/lib/steps'

export interface StepField {
  label: string
  value: string
}

export function stepFields(step: DecodeStep): StepField[] {
  const rows: StepField[] = []
  const push = (label: string, value: string | number | boolean) =>
    rows.push({ label, value: String(value) })

  push('bit range', `${step.bitStart}–${step.bitEnd}`)
  push('byte range', `${Math.floor(step.bitStart / 8)}–${Math.ceil(step.bitEnd / 8)}`)

  switch (step.type) {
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
    case 'deflate:symbol-bit':
      push('block', `#${step.blockIndex}`)
      push('bit', step.bit)
      push('code so far', step.codeSoFar)
      break
    case 'deflate:token:literal': {
      push('block', `#${step.blockIndex}`)
      push('symbol', `${step.symbol}`)
      push('Huffman code', step.codeBinary)
      const ch =
        step.byte >= 0x20 && step.byte < 0x7f ? `"${String.fromCharCode(step.byte)}"` : '(non-printable)'
      push('byte', `0x${step.byte.toString(16).padStart(2, '0')} ${ch}`)
      push('output position', `${step.outputStart}`)
      break
    }
    case 'deflate:token:match':
      push('block', `#${step.blockIndex}`)
      push('length symbol', `${step.lengthSymbol}`)
      push('length code', step.lengthCodeBinary)
      push('length extra bits', `${step.lengthExtraRaw} (${step.lengthExtraCount} bits)`)
      push('length', `${step.length}`)
      push('distance symbol', `${step.distSymbol}`)
      push('distance code', step.distCodeBinary)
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
    case 'decode:error':
      push('stage', step.stage)
      push('message', step.message)
      break
  }
  return rows
}
