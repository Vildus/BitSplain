/**
 * Lazy bit-field derivation.
 *
 * The Bit Stream view colors ONE step's bits at a time — so for the hot
 * per-symbol steps (JPEG DC/AC, DEFLATE literals/matches, FLAC Rice
 * residuals, zstd literals/sequences, LZ4 tokens/matches, Brotli
 * distances — millions of steps on real-world files) the field layout is
 * DERIVED here on demand instead of being materialized on every step:
 * materialized arrays + objects + label strings cost 150–400 bytes per
 * step and OOMed multi-million-step photos.
 *
 * Everything the derivation needs is already on the step (code lengths
 * as codeBinary strings, extra-bit counts, Rice quotients…), plus at
 * most a couple of stored boundary numbers where a boundary is not
 * derivable (jpeg codeBitEnd, zstd updateLL/MLBitEnd). Cold structural
 * steps (block headers, table descriptions — per block, not per symbol)
 * keep their materialized `bitFields`.
 */
import { LL_CODES, ML_CODES } from './zstd/constants'
import type { DecodeStep, StepBitField } from './steps'

/** A code value + length → the display binary, MSB first. */
function binary(code: number, len: number): string {
  return len === 0 ? '' : (code >>> 0).toString(2).padStart(len, '0')
}

/** Shorthand for building a field. */
function field(
  group: string,
  role: StepBitField['role'],
  bitStart: number,
  bitEnd: number,
  label: string,
): StepBitField {
  return { group, role, bitStart, bitEnd, label }
}

/**
 * The fields of a hot step, derived from the step's own data — or
 * undefined for steps that carry materialized bitFields (or none).
 */
export function deriveBitFields(step: DecodeStep): StepBitField[] | undefined {
  switch (step.type) {
    // ---- DEFLATE (shared with PNG/zlib/zip entries) ----
    case 'deflate:token:literal':
      return [
        field('length', 'code', step.bitStart, step.bitEnd, `literal code ${binary(step.code, step.codeLen)}`),
      ]

    case 'deflate:token:match': {
      // Boundaries from the stored code lengths + extra-bit counts.
      const lenCodeEnd = step.bitStart + step.lengthCodeLen
      const lenExtraEnd = lenCodeEnd + step.lengthExtraCount
      const distCodeEnd = lenExtraEnd + step.distCodeLen
      const fields = [
        field('length', 'code', step.bitStart, lenCodeEnd, `length code ${binary(step.lengthCode, step.lengthCodeLen)} (symbol ${step.lengthSymbol})`),
      ]
      if (step.lengthExtraCount > 0) {
        fields.push(field('length', 'argument', lenCodeEnd, lenExtraEnd, `+ ${step.lengthExtraCount} bits → length ${step.length}`))
      }
      fields.push(field('distance', 'code', lenExtraEnd, distCodeEnd, `distance code ${binary(step.distCode, step.distCodeLen)} (symbol ${step.distSymbol})`))
      if (step.distExtraCount > 0) {
        fields.push(field('distance', 'argument', distCodeEnd, step.bitEnd, `+ ${step.distExtraCount} bits → distance ${step.distance}`))
      }
      return fields
    }

    // ---- zstd ----
    case 'zstd:literal':
      return [
        field('literals', 'code', step.bitStart, step.bitEnd, `literal Huffman code ${binary(step.code, step.codeLen)}`),
      ]

    case 'zstd:sequence': {
      // The reverse bitstream is read (positions DECREASING): OF extra,
      // ML extra, LL extra, then the LL/ML/OF state updates. The extra
      // widths follow from the stored codes; the OF update ends at
      // bitStart (the last read); LL/ML update ends are stored.
      const mlExtraWidth = ML_CODES[step.mlCode]![1]
      const llExtraWidth = LL_CODES[step.llCode]![1]
      const ofExtraEnd = step.bitEnd - step.ofCode
      const mlExtraEnd = ofExtraEnd - mlExtraWidth
      const llExtraEnd = mlExtraEnd - llExtraWidth
      const llUpdateEnd = step.updateLLBitEnd ?? llExtraEnd
      const mlUpdateEnd = step.updateMLBitEnd ?? llExtraEnd
      const fields: StepBitField[] = []
      // Zero-bit updates (nbBits = 0) emit no field — an empty range
      // would break the tiling invariant.
      if (step.ofCode > 0) {
        fields.push(field('offset-state', 'argument', ofExtraEnd, step.bitEnd, `offset + ${step.ofCode} bits → offset value ${step.offsetValue}`))
      }
      if (mlExtraWidth > 0) {
        fields.push(field('match-length-state', 'argument', mlExtraEnd, ofExtraEnd, `match length + ${mlExtraWidth} bits → ${step.matchLength}`))
      }
      if (llExtraWidth > 0) {
        fields.push(field('literal-length-state', 'argument', llExtraEnd, mlExtraEnd, `literals length + ${llExtraWidth} bits → ${step.literalsLength}`))
      }
      if (step.updateLLBitEnd !== undefined && llExtraEnd > step.updateLLBitEnd) {
        fields.push(field('literal-length-state', 'code', step.updateLLBitEnd, llExtraEnd, 'LL state update (loads the next literals-length code)'))
      }
      if (step.updateMLBitEnd !== undefined && llUpdateEnd > mlUpdateEnd) {
        fields.push(field('match-length-state', 'code', mlUpdateEnd, llUpdateEnd, 'ML state update (loads the next match-length code)'))
      }
      if (step.nextStateOF !== undefined && mlUpdateEnd > step.bitStart) {
        fields.push(field('offset-state', 'code', step.bitStart, mlUpdateEnd, 'OF state update (loads the next offset code)'))
      }
      return fields
    }

    // ---- JPEG (baseline + all progressive scan variants) ----
    case 'jpeg:dc': {
      const codeEnd = step.codeBitEnd ?? step.bitEnd
      const fields = [
        field('jpeg-dc', 'code', step.bitStart, codeEnd, `DC category code (category ${step.magnitudeCategory})`),
      ]
      if (step.magnitudeCategory > 0) {
        fields.push(field('jpeg-dc', 'argument', codeEnd, step.bitEnd, `+ ${step.magnitudeCategory} amplitude bits → diff ${step.diff}`))
      }
      return fields
    }

    case 'jpeg:ac': {
      const codeEnd = step.codeBitEnd ?? step.bitEnd
      const fields = [
        field('jpeg-ac', 'code', step.bitStart, codeEnd, `AC run/size code`),
      ]
      // ZRL steps (size 0, natural -1) carry the code alone; the
      // refinement variant's sign bit directly follows the code.
      if (step.size === 0 || step.natural < 0) {
        if (step.bitEnd > codeEnd) {
          fields.push(field('jpeg-ac', 'argument', codeEnd, step.bitEnd, `+ ${step.bitEnd - codeEnd} bits`))
        }
        return fields
      }
      if (step.size > 0) {
        fields.push(field('jpeg-ac', 'argument', codeEnd, step.bitEnd, `+ ${step.size} amplitude bits → ${step.value}`))
      }
      return fields
    }

    case 'jpeg:eob-run': {
      const codeEnd = step.codeBitEnd ?? step.bitEnd
      const fields = [
        field('jpeg-ac', 'code', step.bitStart, codeEnd, `EOBn code`),
      ]
      if (step.r > 0) {
        fields.push(field('jpeg-ac', 'argument', codeEnd, step.bitEnd, `+ ${step.r} run-length bits → ${step.runLength} blocks`))
      }
      return fields
    }

    case 'jpeg:eob':
      return [
        field('jpeg-ac', 'code', step.bitStart, step.bitEnd, `EOB code (the rest are zero)`),
      ]

    // ---- FLAC (Rice residuals) ----
    case 'flac:sample': {
      if (step.kind !== 'residual' || step.quotient === undefined || step.riceParameter === undefined) {
        return undefined
      }
      // Unary quotient: `quotient` zeros + the terminating 1.
      const quotientEnd = step.bitStart + step.quotient + 1
      const fields = [
        field('rice-quotient', 'code', step.bitStart, quotientEnd, `unary quotient ${step.quotient} (${step.quotient} zero${step.quotient === 1 ? '' : 's'} + the terminating 1)`),
      ]
      if (step.riceParameter > 0) {
        fields.push(field('rice-remainder', 'argument', quotientEnd, step.bitEnd, `+ ${step.riceParameter} remainder bits → ${step.remainder ?? 0}`))
      }
      return fields
    }

    // ---- LZ4 ----
    case 'lz4:token': {
      // The token byte's two nibbles; extension bytes beyond it.
      const tokenEnd = step.bitStart + 8
      const fields = [
        field('lz4-literals', 'structure', step.bitStart, step.bitStart + 4, `literal-length nibble = ${step.token >> 4}${step.token >> 4 === 15 ? ' (extended)' : ''}`),
        field('lz4-match', 'structure', step.bitStart + 4, tokenEnd, `match-length nibble = ${step.token & 0x0f}${(step.token & 0x0f) === 15 ? ' (extended)' : ''}`),
      ]
      if (step.bitEnd > tokenEnd) {
        fields.push(field('lz4-literals', 'argument', tokenEnd, step.bitEnd, `+ ${(step.bitEnd - tokenEnd) / 8} extension byte(s) → length ${step.literalLength}`))
      }
      return fields
    }

    case 'lz4:match': {
      // 16-bit offset first, then raw '+255' length extensions.
      const offsetEnd = step.bitStart + 16
      const fields = [
        field('lz4-offset', 'structure', step.bitStart, offsetEnd, `offset = ${step.offset}`),
      ]
      if (step.bitEnd > offsetEnd) {
        fields.push(field('lz4-match', 'argument', offsetEnd, step.bitEnd, `+ ${(step.bitEnd - offsetEnd) / 8} extension byte(s) → length ${step.length}`))
      }
      return fields
    }

    // ---- Brotli ----
    case 'br:distance': {
      const codeEnd = step.bitStart + step.codeLength
      const fields = [
        field('br-distance', 'code', step.bitStart, codeEnd, `distance code ${step.code}`),
      ]
      if (step.bitEnd > codeEnd) {
        fields.push(field('br-distance', 'argument', codeEnd, step.bitEnd, `+ ${step.bitEnd - codeEnd} extra bits → distance ${step.distance}`))
      }
      return fields
    }

    // ---- WebP lossless (per-pixel steps) ----
    case 'webp:code-length': {
      // A single code-length-code read; zero-bit reads (single-leaf
      // code-length table) carry no bits at all.
      if (step.bitEnd <= step.bitStart) return []
      return [
        field('code-length', 'code', step.bitStart, step.bitEnd, `code-length code → symbol ${step.position} gets length ${step.symbol}`),
      ]
    }

    case 'webp:code-length-repeat': {
      // The repeat op (16/17/18) is read through the code-length code
      // first, then 2/3/7 raw extra bits give the repeat count. The
      // code/extra boundary follows from the step's total width.
      const extraBits = [2, 3, 7][step.op - 16]!
      const codeLen = step.bitEnd - step.bitStart - extraBits
      const fields: StepBitField[] = []
      if (codeLen > 0) {
        fields.push(field('code-length', 'code', step.bitStart, step.bitStart + codeLen, `repeat code ${step.op}`))
      }
      fields.push(
        field('code-length', 'argument', step.bitStart + codeLen, step.bitEnd, `+ ${extraBits} bits → repeat ×${step.repeat}`),
      )
      return fields
    }

    case 'webp:pixel:literal': {      // green | red | blue | alpha codes, in read order.
      const fields: StepBitField[] = []
      let at = step.bitStart
      const parts: [string, number, string][] = [
        ['green', step.greenLen, `green code → ${step.green}`],
        ['red', step.redLen, `red code → ${step.red}`],
        ['blue', step.blueLen, `blue code → ${step.blue}`],
        ['alpha', step.alphaLen, `alpha code → ${step.alpha}`],
      ]
      for (const [group, len, label] of parts) {
        if (len > 0) fields.push(field(group, 'code', at, at + len, label))
        at += len
      }
      return fields
    }

    case 'webp:pixel:cache':
      return step.greenLen > 0
        ? [field('cache', 'code', step.bitStart, step.bitStart + step.greenLen, `green code → cache slot ${step.cacheIndex}`)]
        : []

    case 'webp:pixel:copy': {
      // green (length) code | length extra | distance code | distance extra.
      const lenCodeEnd = step.bitStart + step.lengthCodeLen
      const lenExtraEnd = lenCodeEnd + step.lengthExtraCount
      const distCodeEnd = lenExtraEnd + step.distCodeLen
      const fields: StepBitField[] = []
      if (step.lengthCodeLen > 0) {
        fields.push(field('length', 'code', step.bitStart, lenCodeEnd, `length code ${step.lengthSymbol}`))
      }
      if (step.lengthExtraCount > 0) {
        fields.push(field('length', 'argument', lenCodeEnd, lenExtraEnd, `+ ${step.lengthExtraCount} bits → length ${step.length}`))
      }
      if (step.distCodeLen > 0) {
        fields.push(field('distance', 'code', lenExtraEnd, distCodeEnd, `distance code ${step.distSymbol}`))
      }
      if (step.distExtraCount > 0) {
        fields.push(field('distance', 'argument', distCodeEnd, step.bitEnd, `+ ${step.distExtraCount} bits → distance code ${step.distCode}`))
      }
      return fields
    }

    // ---- MP3 ----
    case 'mp3:huffman': {
      // The packed-tree code, then the linbits escapes and sign bits
      // (their exact split is not on the step — one argument field).
      const codeEnd = step.bitStart + step.codeLen
      const fields = [
        field('huffman', 'code', step.bitStart, codeEnd, `code ${binary(step.code, step.codeLen)} → x=${step.x}, y=${step.y}`),
      ]
      if (step.bitEnd > codeEnd) {
        fields.push(field('linbits+sign', 'argument', codeEnd, step.bitEnd, `linbits escapes + sign bits (${step.bitEnd - codeEnd} bits)`))
      }
      return fields
    }
    case 'mp3:count1':
      return [
        field('count1', 'code', step.bitStart, step.bitStart + step.codeLen, `code ${binary(step.code, step.codeLen)} → quad (${step.v},${step.w},${step.x},${step.y})`),
        ...(step.bitEnd > step.bitStart + step.codeLen
          ? [field('sign', 'argument', step.bitStart + step.codeLen, step.bitEnd, 'one sign bit per nonzero component')]
          : []),
      ]

    default:
      return undefined
  }
}

/**
 * The fields of any annotated step: derived for hot steps, the
 * materialized bitFields for cold structural ones.
 */
export function fieldsOfStep(step: DecodeStep): StepBitField[] {
  return deriveBitFields(step) ?? step.bitFields ?? []
}
