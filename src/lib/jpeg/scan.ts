/**
 * The entropy-coded scan (T.81 F.2 + G.1): MCUs of 8×8 DCT blocks.
 *
 * Sequential scans (SOF0/1) decode each block completely — DC as a
 * differential category code, AC as run-length + category, EOB/ZRL.
 *
 * Progressive scans (SOF2) re-slice the same coefficients two ways —
 * spectral selection (each scan covers one zigzag band Ss..Se) and
 * successive approximation (magnitudes arrive MSB-first, at shift Al) —
 * giving four routines ported from libjpeg's jdphuff.c:
 *   DC first   — DPCM over the shifted DC (interleaved or single-comp)
 *   DC refine  — one raw bit per block, appended to the DC magnitude
 *   AC first   — run/size within the band + EOBn zero-block runs
 *   AC refine  — correction bits for already-nonzero coefficients
 *               (read inline in jdphuff's exact order), newly
 *               significant coefficients as size-1 Huffman + sign
 *
 * Scans refine the SAME coefficient planes: a progressive scan's decode
 * starts from the accumulated planes of all previous scans
 * (initialPlanes). Every step carries the coefficient's new ABSOLUTE
 * value, so the step log alone (applied onto the initial planes)
 * rebuilds the scan's output. Restart markers reset DC prediction and
 * the EOB run count. Truncated scans zero-fill from the cutoff
 * (libjpeg's behavior) and are flagged, not failed.
 */
import type { DecodeStep, StepBitField } from '../steps'
import { JpegBitReader } from './bit-reader'
import { decodeHuffmanSymbol, huffExtend, type JpegHuffmanTable } from './huffman'
import { ZIGZAG, type JpegContainer } from './markers'

export interface JpegScanResult {
  /** Coefficient planes per component index (padded block grid). */
  planes: Map<number, Int16Array>
  /** Serialized size of all planes (bytes, Int16 LE per coefficient). */
  planeBytes: number
  mcuCount: number
  truncated: boolean
}

export function* decodeJpegScanSteps(
  bytes: Uint8Array,
  container: JpegContainer,
  scanIndex: number,
  /** Accumulated coefficient planes from previous scans (progressive). */
  initialPlanes?: Map<number, Int16Array>,
): Generator<DecodeStep, JpegScanResult> {
  const scan = container.scans[scanIndex]!
  const offsets = serializeOffsetsFor(container)
  const planes = new Map<number, Int16Array>()
  for (const comp of container.components) {
    const size = comp.blocksWide * comp.blocksHigh * 64
    const initial = initialPlanes?.get(comp.index)
    const plane = new Int16Array(size)
    if (initial && initial.length === size) plane.set(initial)
    planes.set(comp.index, plane)
  }
  const reader = new JpegBitReader(bytes, scan.dataStart, scan.endOffset)
  // DC prediction starts fresh each time the scan decodes.
  for (const comp of scan.components) comp.dcPred = 0
  // The EOB run spans MCUs (jdphuff's saved.EOBRUN).
  const eobState = { run: 0 }

  const coeffAt = (compIndex: number, block: number, naturalIndex: number): number =>
    offsets.get(compIndex)!.base + (block * 64 + naturalIndex) * 2

  /** libjpeg's padded natural-order table: indices past 63 clamp to 63. */
  const natural = (k: number): number => ZIGZAG[Math.min(k, 63)]!

  /** ZIGZAG position of a natural index (for descriptions). */
  const zigOf = (naturalIndex: number): number => (ZIGZAG as readonly number[]).indexOf(naturalIndex)

  // ------------------------------------------------------------------
  // Sequential (baseline) block: DC + full AC band.
  // ------------------------------------------------------------------
  const decodeBlock = function* (
    compIndex: number,
    block: number,
    dcTable: JpegHuffmanTable,
    acTable: JpegHuffmanTable,
    comp: { dcPred: number },
  ): Generator<DecodeStep, void> {
    const plane = planes.get(compIndex)!

    // ---- DC ----
    const dcStart = reader.bitPosition
    const { symbol: category } = decodeHuffmanSymbol(dcTable, () => reader.readBit())
    const dcCodeEnd = reader.bitPosition
    const bits = category > 0 ? reader.readBits(category) : 0
    const diff = huffExtend(bits, category)
    comp.dcPred += diff
    plane[block * 64] = comp.dcPred
    yield {
      type: 'jpeg:dc',
      category: 'literal',
      bitStart: dcStart,
      bitEnd: reader.bitPosition,
      scanIndex,
      componentIndex: compIndex,
      block,
      magnitudeCategory: category,
      bits,
      diff,
      value: comp.dcPred,
      al: 0,
      coefficientAt: coeffAt(compIndex, block, 0),
      localFieldColors: true,
      bitFields: [
        { group: 'jpeg-dc', role: 'code', bitStart: dcStart, bitEnd: dcCodeEnd, label: `DC category code (category ${category})` },
        ...(category > 0
          ? [{ group: 'jpeg-dc', role: 'argument' as const, bitStart: dcCodeEnd, bitEnd: reader.bitPosition, label: `+ ${category} amplitude bits → diff ${diff}` }]
          : []),
      ],
      description: `DC: category ${category}${category ? `, bits ${bits.toString(2).padStart(category, '0')}` : ''} → diff ${diff} → level ${comp.dcPred}`,
    }

    // ---- AC ----
    let k = 1
    let written = 1
    while (k < 64) {
      const acStart = reader.bitPosition
      const { symbol } = decodeHuffmanSymbol(acTable, () => reader.readBit())
      const acCodeEnd = reader.bitPosition
      const acCodeField = [
        { group: 'jpeg-ac', role: 'code' as const, bitStart: acStart, bitEnd: acCodeEnd, label: `AC run/size code (symbol 0x${symbol.toString(16)})` },
      ]
      if (symbol === 0x00) {
        yield {
          type: 'jpeg:eob',
          category: 'structure',
          bitStart: acStart,
          bitEnd: reader.bitPosition,
          scanIndex,
          componentIndex: compIndex,
          block,
          coefficientCount: written,
          localFieldColors: true,
          bitFields: acCodeField,
          description: `EOB: the remaining ${64 - k} coefficients are zero (${written} total)`,
        }
        return
      }
      if (symbol === 0xf0) {
        // ZRL — sixteen zeros.
        k += 16
        yield {
          type: 'jpeg:ac',
          category: 'sequence',
          bitStart: acStart,
          bitEnd: reader.bitPosition,
          scanIndex,
          componentIndex: compIndex,
          block,
          run: 16,
          size: 0,
          bits: 0,
          value: 0,
          coefficientAt: -1,
          natural: -1,
          al: 0,
          localFieldColors: true,
          bitFields: acCodeField,
          description: 'ZRL: sixteen zero coefficients in a row',
        }
        continue
      }
      const run = symbol >> 4
      const size = symbol & 0x0f
      k += run
      if (k > 63) {
        throw new Error(`AC run overruns the block (position ${k})`)
      }
      const amplitudeBits = reader.readBits(size)
      const value = huffExtend(amplitudeBits, size)
      const naturalIndex = ZIGZAG[k]!
      plane[block * 64 + naturalIndex] = value
      written++
      yield {
        type: 'jpeg:ac',
        category: 'sequence',
        bitStart: acStart,
        bitEnd: reader.bitPosition,
        scanIndex,
        componentIndex: compIndex,
        block,
        run,
        size,
        bits: amplitudeBits,
        value,
        coefficientAt: coeffAt(compIndex, block, naturalIndex),
        natural: naturalIndex,
        al: 0,
        localFieldColors: true,
        bitFields: [
          ...acCodeField,
          ...(size > 0
            ? [{ group: 'jpeg-ac', role: 'argument' as const, bitStart: acCodeEnd, bitEnd: reader.bitPosition, label: `+ ${size} amplitude bits → ${value}` }]
            : []),
        ],
        description: `AC: ${run} zero${run === 1 ? '' : 's'}, category ${size}, bits ${amplitudeBits.toString(2).padStart(size, '0')} → ${value} (zigzag ${k})`,
      }
      k++
    }
  }

  // ------------------------------------------------------------------
  // Progressive DC first: DPCM over the shifted magnitude.
  // ------------------------------------------------------------------
  const decodeDcFirstBlock = function* (
    compIndex: number,
    block: number,
    dcTable: JpegHuffmanTable,
    comp: { dcPred: number },
  ): Generator<DecodeStep, void> {
    const plane = planes.get(compIndex)!
    const al = scan.al
    const dcStart = reader.bitPosition
    const { symbol: category } = decodeHuffmanSymbol(dcTable, () => reader.readBit())
    const dcCodeEnd = reader.bitPosition
    const bits = category > 0 ? reader.readBits(category) : 0
    const diff = huffExtend(bits, category)
    comp.dcPred += diff
    const value = comp.dcPred << al
    plane[block * 64] = value
    yield {
      type: 'jpeg:dc',
      category: 'literal',
      bitStart: dcStart,
      bitEnd: reader.bitPosition,
      scanIndex,
      componentIndex: compIndex,
      block,
      magnitudeCategory: category,
      bits,
      diff,
      value,
      al,
      coefficientAt: coeffAt(compIndex, block, 0),
      localFieldColors: true,
      bitFields: [
        { group: 'jpeg-dc', role: 'code', bitStart: dcStart, bitEnd: dcCodeEnd, label: `DC category code (category ${category})` },
        ...(category > 0
          ? [{ group: 'jpeg-dc', role: 'argument' as const, bitStart: dcCodeEnd, bitEnd: reader.bitPosition, label: `+ ${category} amplitude bits → diff ${diff}` }]
          : []),
      ],
      description: `DC (first scan): category ${category}${category ? `, bits ${bits.toString(2).padStart(category, '0')}` : ''} → diff ${diff} → level ${comp.dcPred}${al ? ` << ${al} = ${value}` : ''}`,
    }
  }

  // ------------------------------------------------------------------
  // Progressive DC refinement: one raw bit per block.
  // ------------------------------------------------------------------
  const decodeDcRefineBlock = function* (
    compIndex: number,
    block: number,
  ): Generator<DecodeStep, void> {
    const plane = planes.get(compIndex)!
    const al = scan.al
    const p1 = 1 << al
    const start = reader.bitPosition
    const bit = reader.readBit()
    // jdphuff decode_mcu_DC_refine: block[0] |= p1 when the bit is set
    // (repeating an already-set bit is a no-op).
    const before = plane[block * 64]!
    const value = bit ? before | p1 : before
    plane[block * 64] = value
    yield {
      type: 'jpeg:refine-dc',
      category: 'literal',
      bitStart: start,
      bitEnd: reader.bitPosition,
      scanIndex,
      componentIndex: compIndex,
      block,
      bit,
      al,
      value,
      coefficientAt: coeffAt(compIndex, block, 0),
      description: `DC refinement: raw bit ${bit}${bit ? ` → sets bit ${al} → level ${value}` : ' → unchanged'}`,
    }
  }

  // ------------------------------------------------------------------
  // Progressive AC first: run/size within the band + EOBn runs.
  // ------------------------------------------------------------------
  const decodeAcFirstBlock = function* (
    compIndex: number,
    block: number,
    acTable: JpegHuffmanTable,
  ): Generator<DecodeStep, void> {
    if (eobState.run > 0) {
      // A band of zeroes covers this whole block.
      eobState.run--
      return
    }
    const plane = planes.get(compIndex)!
    const al = scan.al
    const se = scan.se
    let k = scan.ss
    while (k <= se) {
      const acStart = reader.bitPosition
      const { symbol } = decodeHuffmanSymbol(acTable, () => reader.readBit())
      const acCodeEnd = reader.bitPosition
      const acCodeField = [
        { group: 'jpeg-ac', role: 'code' as const, bitStart: acStart, bitEnd: acCodeEnd, label: `AC run/size code (symbol 0x${symbol.toString(16)})` },
      ]
      const r = symbol >> 4
      const s = symbol & 0x0f
      if (s !== 0) {
        k += r
        const amplitudeBits = reader.readBits(s)
        const magnitude = huffExtend(amplitudeBits, s)
        const value = magnitude << al
        const naturalIndex = natural(k)
        plane[block * 64 + naturalIndex] = value
        yield {
          type: 'jpeg:ac',
          category: 'sequence',
          bitStart: acStart,
          bitEnd: reader.bitPosition,
          scanIndex,
          componentIndex: compIndex,
          block,
          run: r,
          size: s,
          bits: amplitudeBits,
          value,
          coefficientAt: coeffAt(compIndex, block, naturalIndex),
          natural: naturalIndex,
          al,
          localFieldColors: true,
          bitFields: [
            ...acCodeField,
            ...(s > 0
              ? [{ group: 'jpeg-ac', role: 'argument' as const, bitStart: acCodeEnd, bitEnd: reader.bitPosition, label: `+ ${s} amplitude bits → ${magnitude}` }]
              : []),
          ],
          description: `AC (first scan): ${r} zero${r === 1 ? '' : 's'}, category ${s} → ${magnitude}${al ? ` << ${al} = ${value}` : ''} (zigzag ${k})`,
        }
        k++
      } else if (r === 15) {
        // ZRL — fifteen zeros within the band.
        k += 15
        yield {
          type: 'jpeg:ac',
          category: 'sequence',
          bitStart: acStart,
          bitEnd: reader.bitPosition,
          scanIndex,
          componentIndex: compIndex,
          block,
          run: 16,
          size: 0,
          bits: 0,
          value: 0,
          coefficientAt: -1,
          natural: -1,
          al,
          localFieldColors: true,
          bitFields: acCodeField,
          description: 'ZRL: fifteen zero coefficients in the band',
        }
        k++
      } else {
        // EOBn — the next (1<<r)+bits blocks have an all-zero band.
        let extraBits = 0
        if (r > 0) extraBits = reader.readBits(r)
        const runLength = (1 << r) + extraBits
        eobState.run = runLength - 1 // this block is the first of the run
        yield {
          type: 'jpeg:eob-run',
          category: 'structure',
          bitStart: acStart,
          bitEnd: reader.bitPosition,
          scanIndex,
          componentIndex: compIndex,
          block,
          r,
          extraBits,
          runLength,
          localFieldColors: true,
          bitFields: [
            ...acCodeField,
            ...(r > 0
              ? [{ group: 'jpeg-ac', role: 'argument' as const, bitStart: acCodeEnd, bitEnd: reader.bitPosition, label: `+ ${r} run-length bits → ${runLength} blocks` }]
              : []),
          ],
          description: `EOB${r}: run of ${runLength} block${runLength === 1 ? '' : 's'} with an all-zero band (2^${r}${r ? ` + ${extraBits}` : ''})`,
        }
        break
      }
    }
  }

  // ------------------------------------------------------------------
  // Progressive AC refinement: correction bits + newly significant
  // coefficients (jdphuff decode_mcu_AC_refine, mirrored exactly).
  // ------------------------------------------------------------------
  const decodeAcRefineBlock = function* (
    compIndex: number,
    block: number,
    acTable: JpegHuffmanTable,
  ): Generator<DecodeStep, void> {
    const plane = planes.get(compIndex)!
    const al = scan.al
    const p1 = 1 << al
    const m1 = -1 << al
    const se = scan.se
    const base = block * 64

    /** Emit one correction bit for an already-nonzero coefficient. */
    const correctionBit = function* (
      naturalIndex: number,
      inEobTail: boolean,
    ): Generator<DecodeStep, void> {
      const start = reader.bitPosition
      const bit = reader.readBit()
      const before = plane[base + naturalIndex]!
      let delta = 0
      let value = before
      // jdphuff: apply only when the bit is 1 and not already set
      // (repeats after suspension are idempotent).
      if (bit && (before & p1) === 0) {
        delta = before >= 0 ? p1 : m1
        value = before + delta
        plane[base + naturalIndex] = value
      }
      yield {
        type: 'jpeg:refine-bit',
        category: 'sequence',
        bitStart: start,
        bitEnd: reader.bitPosition,
        scanIndex,
        componentIndex: compIndex,
        block,
        natural: naturalIndex,
        bit,
        delta,
        value,
        coefficientAt: coeffAt(compIndex, block, naturalIndex),
        inEobTail,
        description: `Correction bit ${bit} for coefficient ${naturalIndex} (zigzag ${zigOf(naturalIndex)}): ${before}${delta ? ` ${delta > 0 ? '+' : '−'}${Math.abs(delta)} → ${value}` : ' → unchanged'}${inEobTail ? ' [EOB tail]' : ''}`,
      }
    }

    let k = scan.ss
    if (eobState.run === 0) {
      bandWalk: while (k <= se) {
        const acStart = reader.bitPosition
        const { symbol } = decodeHuffmanSymbol(acTable, () => reader.readBit())
        const acCodeEnd = reader.bitPosition
        const acCodeField: StepBitField[] = [
          { group: 'jpeg-ac', role: 'code', bitStart: acStart, bitEnd: acCodeEnd, label: `AC run/size code (symbol 0x${symbol.toString(16)})` },
        ]
        let r = symbol >> 4
        const s = symbol & 0x0f
        let newValue = 0
        if (s !== 0) {
          // Newly significant coefficient: size must be 1; one raw
          // sign bit selects ±(1 << al).
          if (s !== 1) {
            // Malformed (jdphuff warns and proceeds) — the magnitude
            // is still read as a single bit.
          }
          const signStart = reader.bitPosition
          const signBit = reader.readBit()
          newValue = signBit ? p1 : m1
          acCodeField.push({
            group: 'jpeg-ac',
            role: 'argument',
            bitStart: signStart,
            bitEnd: reader.bitPosition,
            label: `+ 1 sign bit → ${newValue > 0 ? '+' : '−'}${Math.abs(newValue)}`,
          })
        } else if (r !== 15) {
          // EOBn — the run starts; the band tail still carries
          // correction bits.
          let extraBits = 0
          if (r > 0) extraBits = reader.readBits(r)
          const runLength = (1 << r) + extraBits
          eobState.run = runLength
          yield {
            type: 'jpeg:eob-run',
            category: 'structure',
            bitStart: acStart,
            bitEnd: reader.bitPosition,
            scanIndex,
            componentIndex: compIndex,
            block,
            r,
            extraBits,
            runLength,
            localFieldColors: true,
            bitFields: [
              ...acCodeField,
              ...(r > 0
                ? [{ group: 'jpeg-ac', role: 'argument' as const, bitStart: acCodeEnd, bitEnd: reader.bitPosition, label: `+ ${r} run-length bits → ${runLength} blocks` }]
                : []),
            ],
            description: `EOB${r}: run of ${runLength} block${runLength === 1 ? '' : 's'} — their band tails carry correction bits (2^${r}${r ? ` + ${extraBits}` : ''})`,
          }
          break bandWalk
        }
        // ZRL (s == 0, r == 15) keeps newValue = 0 and skips 15 zeros.

        // Advance over already-nonzero coefficients (correction bits)
        // and r still-zero coefficients.
        do {
          const naturalIndex = natural(k)
          const existing = plane[base + naturalIndex]!
          if (existing !== 0) {
            yield* correctionBit(naturalIndex, false)
          } else {
            if (--r < 0) break // reached the target zero coefficient
          }
          k++
        } while (k <= se)

        if (newValue !== 0) {
          // Output the newly nonzero coefficient at the position the
          // zero-run ended on.
          const naturalIndex = natural(k)
          plane[base + naturalIndex] = newValue
          yield {
            type: 'jpeg:ac',
            category: 'sequence',
            bitStart: acStart,
            bitEnd: reader.bitPosition,
            scanIndex,
            componentIndex: compIndex,
            block,
            run: symbol >> 4,
            size: 1,
            bits: newValue > 0 ? 1 : 0,
            value: newValue,
            coefficientAt: coeffAt(compIndex, block, naturalIndex),
            natural: naturalIndex,
            al,
            localFieldColors: true,
            bitFields: acCodeField,
            description: `Newly significant coefficient (zigzag ${k}): sign bit ${newValue > 0 ? 1 : 0} → ${newValue}`,
          }
        }
        k++
      }
    }

    if (eobState.run > 0) {
      // The band tail after the end-of-band: correction bits for the
      // remaining already-nonzero coefficients, then this block counts
      // against the run.
      while (k <= se) {
        const naturalIndex = natural(k)
        if (plane[base + naturalIndex]! !== 0) {
          yield* correctionBit(naturalIndex, true)
        }
        k++
      }
      eobState.run--
    }
  }

  // ------------------------------------------------------------------
  // The MCU loop, per scan kind.
  // ------------------------------------------------------------------
  const comp0 = scan.components[0]!
  const compBlocksWide = container.components[comp0.index]!.blocksWide

  /** Non-interleaved block index: the component's raster on the padded grid. */
  const blockForMcu = (mcu: number): number => {
    const row = Math.floor(mcu / scan.mcusPerRow)
    const col = mcu % scan.mcusPerRow
    return row * compBlocksWide + col
  }

  const decodeMcu = function* (mcu: number): Generator<DecodeStep, void> {
    if (scan.kind === 'baseline') {
      for (let ci = 0; ci < scan.components.length; ci++) {
        const comp = scan.components[ci]!
        const dcTable = scan.dcTables[ci]
        const acTable = scan.acTables[ci]
        if (!dcTable || !acTable) {
          throw new Error(`scan ${scanIndex}: missing DC or AC Huffman table for component ${ci}`)
        }
        if (scan.interleaved) {
          const mcuRow = Math.floor(mcu / scan.mcusPerRow)
          const mcuCol = mcu % scan.mcusPerRow
          for (let by = 0; by < comp.v; by++) {
            for (let bx = 0; bx < comp.h; bx++) {
              const blockRow = mcuRow * comp.v + by
              const blockCol = mcuCol * comp.h + bx
              yield* decodeBlock(comp.index, blockRow * comp.blocksWide + blockCol, dcTable, acTable, comp)
            }
          }
        } else {
          yield* decodeBlock(comp.index, blockForMcu(mcu), dcTable, acTable, comp)
        }
      }
      return
    }

    if (scan.kind === 'dc-first' || scan.kind === 'dc-refine') {
      if (scan.interleaved) {
        const mcuRow = Math.floor(mcu / scan.mcusPerRow)
        const mcuCol = mcu % scan.mcusPerRow
        for (let ci = 0; ci < scan.components.length; ci++) {
          const comp = scan.components[ci]!
          if (scan.kind === 'dc-first') {
            const dcTable = scan.dcTables[ci]
            if (!dcTable) throw new Error(`scan ${scanIndex}: missing DC Huffman table for component ${ci}`)
            for (let by = 0; by < comp.v; by++) {
              for (let bx = 0; bx < comp.h; bx++) {
                const blockRow = mcuRow * comp.v + by
                const blockCol = mcuCol * comp.h + bx
                yield* decodeDcFirstBlock(
                  comp.index,
                  blockRow * comp.blocksWide + blockCol,
                  dcTable,
                  comp,
                )
              }
            }
          } else {
            for (let by = 0; by < comp.v; by++) {
              for (let bx = 0; bx < comp.h; bx++) {
                const blockRow = mcuRow * comp.v + by
                const blockCol = mcuCol * comp.h + bx
                yield* decodeDcRefineBlock(comp.index, blockRow * comp.blocksWide + blockCol)
              }
            }
          }
        }
      } else {
        const comp = scan.components[0]!
        if (scan.kind === 'dc-first') {
          const dcTable = scan.dcTables[0]
          if (!dcTable) throw new Error(`scan ${scanIndex}: missing DC Huffman table`)
          yield* decodeDcFirstBlock(comp.index, blockForMcu(mcu), dcTable, comp)
        } else {
          yield* decodeDcRefineBlock(comp.index, blockForMcu(mcu))
        }
      }
      return
    }

    // AC scans: always single-component (validated at the SOS).
    const comp = scan.components[0]!
    const acTable = scan.acTables[0]
    if (!acTable) throw new Error(`scan ${scanIndex}: missing AC Huffman table`)
    if (scan.kind === 'ac-first') {
      yield* decodeAcFirstBlock(comp.index, blockForMcu(mcu), acTable)
    } else {
      yield* decodeAcRefineBlock(comp.index, blockForMcu(mcu), acTable)
    }
  }

  let restartsSeen = 0
  let mcusDecoded = 0
  for (let mcu = 0; mcu < scan.mcuCount; mcu++) {
    if (scan.restartInterval > 0 && mcu > 0 && mcu % scan.restartInterval === 0) {
      // Byte-align, consume FFD0+n, reset DC prediction and the EOB run.
      reader.alignToByte()
      const rst = reader.peekRestart()
      if (rst >= 0) {
        const markerAt = reader.byteAt
        reader.consumeRestart()
        restartsSeen++
        for (const comp of scan.components) comp.dcPred = 0
        eobState.run = 0
        yield {
          type: 'jpeg:restart',
          category: 'structure',
          bitStart: markerAt * 8,
          bitEnd: (markerAt + 2) * 8,
          scanIndex,
          number: rst,
          mcuIndex: mcu,
          description: `RST${rst}: DC prediction and the EOB run reset at MCU ${mcu.toLocaleString()}`,
        }
      } else if (reader.byteAt >= scan.endOffset) {
        break // truncated exactly at a restart boundary
      } else {
        // A missing/late restart marker: the decoder resynchronizes
        // silently in libjpeg's spirit — surface the desync as a step.
        const expected = ((mcu / scan.restartInterval - 1) & 7) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7
        yield {
          type: 'jpeg:restart-missing',
          category: 'error',
          bitStart: reader.bitPosition,
          bitEnd: reader.bitPosition,
          scanIndex,
          number: expected,
          mcuIndex: mcu,
          description: `RST${expected} expected at MCU ${mcu.toLocaleString()} but not found — the stream is out of sync; decoding continues and resynchronizes`,
        }
      }
    }
    yield* decodeMcu(mcu)
    mcusDecoded = mcu + 1
    if (reader.truncated) break
  }

  let planeBytes = 0
  for (const { stride } of offsets.values()) planeBytes += stride

  return { planes, planeBytes, mcuCount: mcusDecoded, truncated: reader.truncated }
}

/** Serialized byte offsets of each component's coefficient plane. */
export function serializeOffsetsFor(
  container: JpegContainer,
): Map<number, { base: number; stride: number }> {
  const offsets = new Map<number, { base: number; stride: number }>()
  let at = 0
  for (const comp of container.components) {
    const stride = comp.blocksWide * comp.blocksHigh * 64 * 2
    offsets.set(comp.index, { base: at, stride })
    at += stride
  }
  return offsets
}
