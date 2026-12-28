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
    // ---- AAC (MSB-first; syntax fields are explicit, spectral/scalefactor
    // codes split into the Huffman code + side/escape bits) ----
    case 'aac:element': {
      const fields = [field('aac', 'structure', step.bitStart, step.bitStart + 3, `id_syn_ele = ${step.elementType} (${['SCE', 'CPE', 'CCE', 'LFE', 'DSE', 'PCE', 'FIL', 'END'][step.elementType] ?? step.elementType})`)]
      if (step.elementType !== 7 && step.bitStart + 7 <= step.bitEnd) {
        fields.push(field('aac', 'argument', step.bitStart + 3, step.bitStart + 7, `element_instance_tag = ${step.elementId}`))
      }
      if (step.bitEnd > step.bitStart + (step.elementType === 7 ? 3 : 7)) {
        fields.push(field('aac', 'structure', step.bitStart + (step.elementType === 7 ? 3 : 7), step.bitEnd, 'element payload / byte alignment'))
      }
      return fields
    }
    case 'aac:ics': {
      const gainEnd = Math.min(step.bitEnd, step.bitStart + 8)
      const fields = [field('aac', 'argument', step.bitStart, gainEnd, `global_gain = ${step.globalGain}`)]
      if (gainEnd < step.bitEnd) {
        fields.push(field('aac', 'structure', gainEnd, step.bitEnd, `ics_info: ${['only long', 'long start', 'eight short', 'long stop'][step.windowSequence]}, max_sfb ${step.maxSfb}`))
      }
      return fields
    }
    case 'aac:section': {
      const cbEnd = Math.min(step.bitEnd, step.bitStart + 4)
      const fields = [field('aac', 'code', step.bitStart, cbEnd, `sect_cb = ${step.codebook}`)]
      if (cbEnd < step.bitEnd) {
        fields.push(field('aac', 'argument', cbEnd, step.bitEnd, `sect_len run: bands ${step.sfbStart}–${step.sfbEnd - 1}`))
      }
      return fields
    }
    case 'aac:scalefactor': {
      if (step.noisePreamble) {
        return [field('aac', 'argument', step.bitStart, step.bitEnd, `first noise scalefactor (9 bits) = ${step.symbol}`)]
      }
      return [field('aac', 'code', step.bitStart, step.bitEnd, `scalefactor Huffman code (${step.codeLen} bits) → symbol ${step.symbol}, Δ ${step.delta}`)]
    }
    case 'aac:spectral': {
      const codeEnd = Math.min(step.bitEnd, step.bitStart + step.codeLen)
      const fields = [
        field('aac', 'code', step.bitStart, codeEnd, `spectral Huffman code (${step.codeLen} bits) → [${step.quantized.join(', ')}]`),
      ]
      const signedCodebook =
        (step.codebook >= 3 && step.codebook <= 4) ||
        (step.codebook >= 7 && step.codebook <= 11)
      const signCount = signedCodebook ? step.quantized.filter((q) => q !== 0).length : 0
      const signEnd = Math.min(step.bitEnd, codeEnd + signCount)
      if (signEnd > codeEnd) {
        fields.push(field('aac', 'argument', codeEnd, signEnd, `sign bits (${signCount})`))
      }
      if (step.bitEnd > signEnd) {
        fields.push(field('aac', 'argument', signEnd, step.bitEnd, step.escape ? 'escape magnitudes (unary + offset bits)' : 'additional bits'))
      }
      return fields
    }
    case 'aac:pulse': {
      const countEnd = Math.min(step.bitEnd, step.bitStart + 2)
      const sfbEnd = Math.min(step.bitEnd, countEnd + 6)
      const fields = [
        field('aac', 'argument', step.bitStart, countEnd, `number_of_pulses − 1 = ${step.positions.length - 1}`),
        field('aac', 'argument', countEnd, sfbEnd, `pulse_start_sfb = ${step.pulseStartSfb}`),
      ]
      let at = sfbEnd
      for (let i = 0; i < step.positions.length; i++) {
        const posEnd = Math.min(step.bitEnd, at + 5)
        const ampEnd = Math.min(step.bitEnd, posEnd + 4)
        fields.push(field('aac', 'argument', at, posEnd, `pulse ${i}: offset → ${step.positions[i]}`))
        fields.push(field('aac', 'argument', posEnd, ampEnd, `pulse ${i}: amplitude ${step.amplitudes[i]}`))
        at = ampEnd
      }
      return fields
    }
    case 'aac:tns': {
      const lengthBits = step.shortWindow ? 4 : 6
      const orderBits = step.shortWindow ? 3 : 5
      const lengthEnd = Math.min(step.bitEnd, step.bitStart + lengthBits)
      const orderEnd = Math.min(step.bitEnd, lengthEnd + orderBits)
      const fields = [
        field('aac', 'argument', step.bitStart, lengthEnd, `tns_filter_length = ${step.length}`),
        field('aac', 'argument', lengthEnd, orderEnd, `tns_order = ${step.order}`),
      ]
      if (step.order > 0 && orderEnd < step.bitEnd) {
        const dirEnd = Math.min(step.bitEnd, orderEnd + 1)
        const compressEnd = Math.min(step.bitEnd, dirEnd + 1)
        fields.push(field('aac', 'argument', orderEnd, dirEnd, `tns_direction = ${step.direction ? 'backward' : 'forward'}`))
        fields.push(field('aac', 'argument', dirEnd, compressEnd, `coef_compress = ${step.coefCompress}`))
        if (compressEnd < step.bitEnd) {
          fields.push(field('aac', 'argument', compressEnd, step.bitEnd, `TNS coefficients: ${step.coefficients.map((c) => c.toFixed(3)).join(', ')}`))
        }
      }
      return fields
    }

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

    // ---- AVC (CAVLC — the macroblock's codes and the residual
    // VLC reads; these are hot steps, everything derives) ----
    case 'avc:mb':
      // The macroblock's own codes (mb_type, mode signals, chroma
      // mode, CBP, qp delta): VLC codes are 'code', the bare
      // "use the predicted mode" flags are structural.
      return step.codes.map((c) =>
        field(
          'avc',
          c.field === 'transform_size_8x8_flag' || (c.field.includes('pred_mode') && c.value < 0)
            ? 'structure'
            : 'code',
          c.bitStart,
          c.bitEnd,
          `${c.field} (${c.bits})`,
        ),
      )

    case 'avc:cavlc':
      if (step.kind === 'level') {
        // level_prefix (the leading zeros + terminating 1) then the
        // suffix at the current suffixLength.
        const prefixEnd = step.bitStart + (step.levelPrefix ?? 0) + 1
        const fields = [
          field('avc', 'code', step.bitStart, prefixEnd, `level_prefix ${step.levelPrefix} (${step.levelPrefix} zeros + 1)`),
        ]
        if (step.bitEnd > prefixEnd) {
          fields.push(field('avc', 'argument', prefixEnd, step.bitEnd, `+ ${step.bitEnd - prefixEnd} suffix bits (suffixLength ${step.suffixLength})`))
        }
        return fields
      }
      return [
        field('avc', 'code', step.bitStart, step.bitEnd, `${step.kind} code (${step.codeLen} bits)`),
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
    case 'mp3:frame-header': {
      // The 32-bit MPEG audio frame header, MSB first:
      // sync(12) version(2) layer(2) protection(1) bitrateIdx(4)
      // sampleRateIdx(2) padding(1) private(1) mode(2) modeExt(2)
      // copyright(1) original(1) emphasis(2). Groups are semantic
      // (6 = the local palette size); labels stay per-field.
      const at = step.bitStart
      const f = (group: string, from: number, len: number, label: string) => field(group, 'structure', at + from, at + from + len, label)
      const modeExt = step.channelMode === 'joint stereo'
        ? `${step.msStereo ? 'MS' : ''}${step.intensityStereo ? ' intensity' : ''}${!step.msStereo && !step.intensityStereo ? 'none' : ''}`.trim()
        : 'n/a (not joint stereo)'
      return [
        f('sync', 0, 11, 'sync — all ones (0x7FF)'),
        f('format', 11, 2, `version → ${step.version}`),
        f('format', 13, 2, `layer → ${'I'.repeat(step.layer)}`),
        f('format', 15, 1, `protection → ${step.protectedByCrc ? 'CRC follows' : 'none'}`),
        f('bitrate', 16, 4, `bitrate index ${step.bitrateIndex} → ${step.bitrateKbps} kbps`),
        f('sample-rate', 20, 2, `sample-rate index ${step.sampleRateIndex} → ${step.sampleRateHz} Hz`),
        f('flags', 22, 1, `padding → ${step.padding ? 'frame +1 slot' : 'no'}`),
        f('flags', 23, 1, `private bit → ${step.privateBit ? 1 : 0}`),
        f('mode', 24, 2, `channel mode → ${step.channelMode}`),
        f('mode', 26, 2, `mode extension → ${modeExt}`),
        f('flags', 28, 1, `copyright → ${step.copyright ? 'yes' : 'no'}`),
        f('flags', 29, 1, `original → ${step.original ? 'yes' : 'copy'}`),
        f('flags', 30, 2, `emphasis → ${['none', '50/15 µs', 'reserved', 'CCITT J.17'][step.emphasis] ?? step.emphasis}`),
      ]
    }
    case 'mp3:side-info': {
      // One granule-channel's side info, in exact read order. The
      // window-switching branch replaces table_select+region counts.
      const at = step.bitStart
      const f = (group: string, from: number, len: number, label: string) => field(group, 'structure', at + from, at + from + len, label)
      const fields = [
        f('lengths', 0, 12, `part2_3_length = ${step.part23Length} — bits of scalefactor + Huffman data`),
        f('lengths', 12, 9, `big_values = ${step.bigValues} — Huffman pairs (×2 lines each)`),
        f('gain', 21, 8, `global_gain = ${step.globalGain} — the frame-wide volume knob`),
        f('scf-config', 29, step.mpeg1 ? 4 : 9, `scalefac_compress = ${step.scalefacCompress} — picks the scalefactors' bit widths`),
      ]
      let at2 = 29 + (step.mpeg1 ? 4 : 9)
      // The window_switching flag is read in BOTH branches.
      fields.push(
        f('window', at2, 1, `window_switching = ${step.windowSwitching ? 1 : 0}${step.windowSwitching ? ' — block shape follows' : ' — long blocks throughout'}`),
      )
      at2 += 1
      if (step.windowSwitching) {
        fields.push(f('window', at2, 2, `block_type = ${step.blockType} (${['?', 'start', '3 short windows', 'end'][step.blockType] ?? '?'})`))
        fields.push(f('window', at2 + 2, 1, `mixed_block → ${step.mixedBlock ? 'low bands stay long' : 'all short'}`))
        fields.push(f('tables', at2 + 3, 10, `table_select = ${step.tableSelect[0]}, ${step.tableSelect[1]} (big-value regions 0–1)`))
        for (let i = 0; i < 3; i++) {
          fields.push(f('window', at2 + 13 + i * 3, 3, `subblock_gain[${i}] = ${step.subblockGain[i]}`))
        }
        at2 += 22
      } else {
        fields.push(f('tables', at2, 15, `table_select = ${step.tableSelect.join(', ')} (big-value regions 0–2)`))
        fields.push(f('regions', at2 + 15, 4, `region0_count = ${step.region0Count}`))
        fields.push(f('regions', at2 + 19, 3, `region1_count = ${step.region1Count}`))
        at2 += 22
      }
      if (step.mpeg1) {
        fields.push(f('scf-config', at2, 1, `preflag → ${step.preflag ? 'pre-emphasis table applies' : 'off'}`))
        at2 += 1
      }
      fields.push(f('scf-config', at2, 1, `scalefac_scale → scalefactor steps of ${step.scalefacScale ? '3.01' : '1.5'} dB`))
      fields.push(f('scf-config', at2 + 1, 1, `count1table_select → ${step.count1Table ? 'B (4-bit quads)' : 'A (variable)'}`))
      return fields
    }
    case 'mp3:scf': {
      // One scalefactor group: cnt back-to-back reads of slen bits,
      // one value per scalefactor band.
      if (step.bits === 0) return []
      const at = step.bitStart
      return step.values.map((v, k) =>
        field(`scf g${step.group}`, 'code', at + k * step.bits, at + (k + 1) * step.bits,
          `band ${step.bandStart + k} = ${v} (${step.bits} bits)`),
      )
    }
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

    // ---- Vorbis (LSB-first codewords; setup/packet fields are structural) ----
    case 'vorbis:packet': {
      const fields = [
        field('vorbis', 'structure', step.bitStart, step.bitStart + 1, 'packet type 0 (audio)'),
      ]
      const modeBits = step.modeBits ?? Math.max(0, step.bitEnd - step.bitStart - 1 - (step.longBlock ? 2 : 0))
      if (modeBits > 0) {
        const start = step.modeBitStart ?? step.bitStart + 1
        const end = step.modeBitEnd ?? start + modeBits
        fields.push(field('vorbis', 'argument', start, end, `mode ${step.mode} (${step.blockSize}-sample block)`))
      }
      if (step.longBlock) {
        const start = step.windowBitStart ?? step.bitEnd - 2
        const end = step.windowBitEnd ?? step.bitEnd
        fields.push(field('vorbis', 'argument', start, end, `window flags ${step.previousWindowFlag ? 'long' : 'short'}/${step.nextWindowFlag ? 'long' : 'short'}`))
      }
      return fields
    }
    case 'vorbis:floor-read':
      return step.book < 0
        ? [field('floor', 'argument', step.bitStart, step.bitEnd, `raw ${step.codeLen}-bit Y ${step.y}`)]
        : step.codeLen > 0
          ? [field('floor', 'code', step.bitStart, step.bitEnd, `code ${binary(step.code, step.codeLen)} → entry ${step.entry}, ${step.master ? `class ${step.y}` : `Y ${step.y}`}`)]
          : [field('floor', 'argument', step.bitStart, step.bitEnd, `Y ${step.y}`)]
    case 'vorbis:residue':
      return step.codeLen
        ? [field('residue', 'code', step.bitStart, step.bitEnd, `${step.stage} code (${step.codeLen} bits)${step.entry !== undefined ? ` → entry ${step.entry}` : ''}`)]
        : [field('residue', 'structure', step.bitStart, step.bitEnd, `${step.stage} values`)]
    case 'vorbis:coupling':
      return []
    case 'vorbis:synthesis':
      return []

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
