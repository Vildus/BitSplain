/**
 * The MP3 Layer III decode core — a faithful port of minimp3's pipeline
 * (github.com/lieff/minimp3, public domain), instrumented: every decision
 * that can be a timeline step is one. The arithmetic follows minimp3's
 * float order exactly (same tables, same operation sequence), keeping
 * the decode within a couple of LSBs of the reference decoders.
 *
 * Bit anchoring is honest about the BIT RESERVOIR: main data is read
 * through a segment-mapped reader whose bytes know their file origin —
 * a Huffman code consumed from the reservoir anchors into the earlier
 * frame that carries those bytes, making the cross-frame dependency
 * visible in the Bit Stream tab.
 */
import type { DecodeStep } from '../steps'
import {
  SCF_LONG,
  SCF_SHORT,
  SCF_MIXED,
  MDCT_WINDOWS,
  AA_TABLE,
  PAN_TABLE,
  g_pow43,
  g_expfrac,
  g_linbits,
  tabs,
  tabindex,
  tab32,
  tab33,
  g_scfc_decode,
  g_mod,
  g_preamp,
  g_twid9,
  g_twid3,
  g_sec,
  g_win,
} from './tables'
import type { FrameHeader } from './decode-mp3-container'

// ---------------------------------------------------------------------------
// The reservoir-aware main-data reader
// ---------------------------------------------------------------------------

/** One byte range of the main-data stream and its file origin. */
export interface DataSegment {
  fileStart: number
  length: number
  /** The frame whose payload these bytes came from (for the reservoir view). */
  frameIndex?: number
}

/**
 * An MSB-first bit reader over a segmented buffer: the concatenated
 * segments form the main-data stream (reservoir + current frame data);
 * each byte remembers where it lives in the FILE, so steps anchor to
 * true file bit positions even when the bits come from the reservoir.
 */
export class MainDataReader {
  /** Absolute position in the concatenated stream, in bits. */
  pos = 0
  /** The stream's total length in bits. */
  readonly limit: number
  private segStarts: number[] = []
  private totalBytes: number

  constructor(
    readonly bytes: Uint8Array,
    readonly segments: DataSegment[],
  ) {
    let n = 0
    for (const s of segments) {
      this.segStarts.push(n)
      n += s.length
    }
    this.totalBytes = n
    this.limit = n * 8
  }

  /** The byte value + its FILE byte position at a stream bit position. */
  private locate(streamBit: number): { value: number; fileByte: number } {
    let p = Math.min(streamBit >> 3, this.totalBytes - 1)
    let seg = this.segments.length - 1
    while (seg > 0 && p < this.segStarts[seg]!) seg--
    const s = this.segments[seg]!
    const inSeg = Math.min(p - this.segStarts[seg]!, s.length - 1)
    return { value: this.bytes[s.fileStart + inSeg] ?? 0, fileByte: s.fileStart + inSeg }
  }

  /** The FILE bit position of a stream bit position. */
  fileBit(streamBit: number): number {
    const { fileByte } = this.locate(streamBit)
    return fileByte * 8 + (streamBit & 7)
  }

  readBit(): number {
    if (this.pos >= this.limit) return 0
    const { value } = this.locate(this.pos)
    const bit = (value >> (7 - (this.pos & 7))) & 1
    this.pos++
    return bit
  }

  readBits(n: number): number {
    let v = 0
    for (let i = 0; i < n; i++) v = (v << 1) | this.readBit()
    return v >>> 0
  }

  peekFrom(pos: number, n: number): number {
    // Bits past the stream's end read as ZERO — the peek must always
    // return n bits (a truncated peek corrupts the Huffman tree
    // lookup when a code straddles the granule data's end, which
    // real-world transients produce and stationary tones never do).
    let v = 0
    for (let i = 0; i < n; i++) {
      const p = pos + i
      const bit =
        p < this.limit ? ((this.locate(p).value >> (7 - (p & 7))) & 1) : 0
      v = (v << 1) | bit
    }
    return v >>> 0
  }

  peekBits(n: number): number {
    return this.peekFrom(this.pos, n)
  }
}

/** MSB-first reader over a plain byte range of the file (header/side info). */
export class FrameReader {
  pos: number
  readonly limit: number
  constructor(
    readonly bytes: Uint8Array,
    readonly start: number,
    readonly end: number,
  ) {
    this.pos = start * 8
    this.limit = end * 8
  }
  readBit(): number {
    if (this.pos >= this.limit) return 0
    const value = this.bytes[this.pos >> 3] ?? 0
    const bit = (value >> (7 - (this.pos & 7))) & 1
    this.pos++
    return bit
  }
  readBits(n: number): number {
    let v = 0
    for (let i = 0; i < n; i++) v = (v << 1) | this.readBit()
    return v >>> 0
  }
  /** Byte position of the next bit (rounded up). */
  get bytePosition(): number {
    return Math.ceil(this.pos / 8)
  }
}

// ---------------------------------------------------------------------------
// Granule side info
// ---------------------------------------------------------------------------

export interface GrInfo {
  part23Length: number
  bigValues: number
  globalGain: number
  scalefacCompress: number
  windowSwitching: boolean
  blockType: number
  mixedBlock: boolean
  tableSelect: [number, number, number]
  subblockGain: [number, number, number]
  /** RAW band counts-1 (minimp3 semantics: region r spans value+1 bands; 255 = rest). */
  regionCount: [number, number, number]
  preflag: boolean
  scalefacScale: boolean
  count1Table: number
  scfsi: number
  sfbtab: readonly number[]
  nLongSfb: number
  nShortSfb: number
}

export const SHORT_BLOCK = 2
export const STOP_BLOCK = 3

/**
 * minimp3's sr_idx: 0..7 indexing the scf tables. The combined index is
 * sample-rate bits + 3×(version-bit sum): MPEG2.5 → +0, MPEG2 → +3,
 * MPEG1 → +6 (the version bits BOTH set), then −1 when nonzero —
 * collapsing the shared low-rate tables (11.025+12 kHz share row 0).
 */
function srIndex(header: FrameHeader): number {
  const base = header.sampleRateHz === 44100 || header.sampleRateHz === 22050 || header.sampleRateHz === 11025 ? 0 : header.sampleRateHz === 48000 || header.sampleRateHz === 24000 || header.sampleRateHz === 12000 ? 1 : 2
  const versionOffset = header.version === 'MPEG1' ? 6 : header.version === 'MPEG2' ? 3 : 0
  const idx = base + versionOffset
  return idx - (idx !== 0 ? 1 : 0)
}

export function readSideInfo(
  reader: FrameReader,
  header: FrameHeader,
  steps: DecodeStep[],
  frameIndex: number,
): { gr: GrInfo[][]; mainDataBegin: number } {
  const mono = header.channelMode === 'mono'
  const mpeg1 = header.version === 'MPEG1'
  const nch = mono ? 1 : 2
  const granules = mpeg1 ? 2 : 1
  const grCount = nch * granules
  const srIdx = srIndex(header)
  const gr: GrInfo[][] = Array.from({ length: granules }, () => [])
  let scfsi = 0
  let mainDataBegin: number
  let part23Sum = 0

  if (mpeg1) {
    mainDataBegin = reader.readBits(9)
    scfsi = reader.readBits(7 + grCount)
  } else {
    mainDataBegin = reader.readBits(8 + grCount) >> (mono ? 1 : 2)
  }

  for (let g = 0; g < granules; g++) {
    for (let ch = 0; ch < nch; ch++) {
      if (mono) scfsi <<= 4
      const stepStart = reader.pos
      const info: GrInfo = {
        part23Length: reader.readBits(12),
        bigValues: reader.readBits(9),
        globalGain: reader.readBits(8),
        scalefacCompress: reader.readBits(mpeg1 ? 4 : 9),
        windowSwitching: false,
        blockType: 0,
        mixedBlock: false,
        tableSelect: [0, 0, 0],
        subblockGain: [0, 0, 0],
        regionCount: [0, 0, 255],
        preflag: false,
        scalefacScale: false,
        count1Table: 0,
        scfsi: 0,
        sfbtab: SCF_LONG[srIdx]!,
        nLongSfb: 22,
        nShortSfb: 0,
      }
      part23Sum += info.part23Length
      if (info.bigValues > 288) throw new Error(`frame ${frameIndex}: big_values ${info.bigValues} > 288`)

      let tables: number
      if (reader.readBit() === 1) {
        info.windowSwitching = true
        info.blockType = reader.readBits(2)
        if (info.blockType === 0) throw new Error(`frame ${frameIndex}: block_type 0 with window switching`)
        info.mixedBlock = reader.readBit() === 1
        info.regionCount[0] = 7
        info.regionCount[1] = 255
        if (info.blockType === SHORT_BLOCK) {
          scfsi &= 0x0f0f
          if (!info.mixedBlock) {
            info.regionCount[0] = 8
            info.sfbtab = SCF_SHORT[srIdx]!
            info.nLongSfb = 0
            info.nShortSfb = 39
          } else {
            info.sfbtab = SCF_MIXED[srIdx]!
            info.nLongSfb = mpeg1 ? 8 : 6
            info.nShortSfb = 30
          }
        }
        // Window switching transmits only table_select[0..1] (10 bits);
        // table_select[2] is implicitly 0 (minimp3's <<5 trick).
        tables = reader.readBits(10) << 5
        info.subblockGain[0] = reader.readBits(3)
        info.subblockGain[1] = reader.readBits(3)
        info.subblockGain[2] = reader.readBits(3)
      } else {
        tables = reader.readBits(15)
        info.regionCount[0] = reader.readBits(4)
        info.regionCount[1] = reader.readBits(3)
        info.regionCount[2] = 255
      }
      info.tableSelect[0] = tables >> 10
      info.tableSelect[1] = (tables >> 5) & 31
      info.tableSelect[2] = tables & 31
      info.preflag = mpeg1 ? reader.readBit() === 1 : info.scalefacCompress >= 500
      info.scalefacScale = reader.readBit() === 1
      info.count1Table = reader.readBit()
      info.scfsi = (scfsi >> 12) & 15
      scfsi <<= 4
      steps.push({
        type: 'mp3:side-info',
        category: 'structure',
        bitStart: stepStart,
        bitEnd: reader.pos,
        localFieldColors: true,
        frameIndex,
        granule: g,
        channel: ch,
        part23Length: info.part23Length,
        bigValues: info.bigValues,
        globalGain: info.globalGain,
        scalefacCompress: info.scalefacCompress,
        blockType: info.blockType,
        mixedBlock: info.mixedBlock,
        windowSwitching: info.windowSwitching,
        tableSelect: [...info.tableSelect] as [number, number, number],
        subblockGain: [...info.subblockGain] as [number, number, number],
        region0Count: info.regionCount[0]!,
        region1Count: info.regionCount[1]!,
        preflag: info.preflag,
        scalefacScale: info.scalefacScale,
        count1Table: info.count1Table,
        scfsi: info.scfsi,
        mpeg1,
        nLongSfb: info.nLongSfb,
        nShortSfb: info.nShortSfb,
        description: `Granule ${g}, ch ${ch}: part2_3_length ${info.part23Length}, big_values ${info.bigValues}, global_gain ${info.globalGain}${info.windowSwitching ? `, block type ${info.blockType}${info.mixedBlock ? ' (mixed)' : ''}` : ''}`,
      })
      gr[g]!.push(info)
    }
  }
  if (part23Sum + reader.pos > reader.limit + mainDataBegin * 8) {
    throw new Error(`frame ${frameIndex}: part2_3 lengths overrun the frame (reservoir underrun)`)
  }
  return { gr, mainDataBegin }
}

// ---------------------------------------------------------------------------
// Scalefactors (minimp3's L3_decode_scalefactors)
// ---------------------------------------------------------------------------

/** ldexp with quarter-exponents, minimp3-exact (y·2^(exp/4)). */
export function ldexpQ2(y: number, expQ2: number): number {
  do {
    const e = Math.min(30 * 4, expQ2)
    y *= g_expfrac[e & 3]! * (2 ** 30 >> (e >> 2))
    expQ2 -= e
  } while (expQ2 > 0)
  return y
}

const BITS_DEQUANTIZER_OUT = -1
const MAX_SCF = 255 + BITS_DEQUANTIZER_OUT * 4 - 210
const MAX_SCFI = (MAX_SCF + 3) & ~3

/** The decoded per-band scalefactor multipliers (float, minimp3-exact). */
export function decodeScalefactors(
  header: FrameHeader,
  reader: MainDataReader,
  gr: GrInfo,
  ch: number,
  istPos: Int8Array,
  steps: DecodeStep[],
  frameIndex: number,
  granule: number,
): Float32Array {
  const shortSfb = gr.nShortSfb !== 0
  const longSfb = gr.nLongSfb !== 0
  const row = (shortSfb ? 1 : 0) + (longSfb ? 0 : 1)
  const rowBase = row * 28
  const scfSize: number[] = [0, 0, 0, 0]
  const iscf = new Int32Array(40)
  let scfsi = gr.scfsi
  const mpeg1 = header.version === 'MPEG1'

  let partitionOffset = rowBase
  if (mpeg1) {
    const part = g_scfc_decode[gr.scalefacCompress]!
    scfSize[1] = scfSize[0] = part >> 2
    scfSize[3] = scfSize[2] = part & 3
  } else {
    const ist = header.intensityStereo && ch !== 0
    let sfc = gr.scalefacCompress >> (ist ? 1 : 0)
    let k = ist ? 12 : 0
    let modprod: number
    for (; sfc >= 0; sfc -= modprod, k += 4) {
      modprod = 1
      for (let i = 3; i >= 0; i--) {
        scfSize[i] = Math.floor(sfc / modprod) % g_mod[k + i]!
        modprod *= g_mod[k + i]!
      }
    }
    // minimp3: scf_partition += k — the g_mod walk offsets the row.
    partitionOffset = rowBase + k
    // LSF: scfsi = -16 (always negative → no scfsi reuse possible,
    // and the max-valued scalefactor encodes the intensity marker).
    scfsi = -16
  }
  const counts = [
    FLAT_SCF_PARTITIONS[partitionOffset] ?? 0,
    FLAT_SCF_PARTITIONS[partitionOffset + 1] ?? 0,
    FLAT_SCF_PARTITIONS[partitionOffset + 2] ?? 0,
    FLAT_SCF_PARTITIONS[partitionOffset + 3] ?? 0,
  ]

  // The four groups: read (slen-coded) or reuse via scfsi. istPos
  // persists per channel across granules — the scfsi backup AND the
  // intensity-stereo position table (minimp3's dual-purpose array).
  let scfIdx = 0
  let istIdx = 0
  for (let i = 0; i < 4 && counts[i] !== 0; i++, scfsi *= 2) {
    const cnt = counts[i]!
    const groupStart = reader.pos
    const values: number[] = []
    const reused = (scfsi & 8) !== 0 && mpeg1
    const bandStart = scfIdx
    let slen = 0
    if (reused) {
      for (let k = 0; k < cnt; k++) {
        const v = istPos[istIdx + k]!
        values.push(v)
        iscf[scfIdx + k] = v
      }
    } else {
      slen = scfSize[i]!
      if (slen === 0) {
        for (let k = 0; k < cnt; k++) {
          values.push(0)
          istPos[istIdx + k] = 0
        }
      } else {
        const maxScf = scfsi < 0 ? (1 << slen) - 1 : -1
        for (let k = 0; k < cnt; k++) {
          const s = reader.readBits(slen)
          istPos[istIdx + k] = s === maxScf ? -1 : s
          iscf[scfIdx + k] = s
          values.push(s)
        }
      }
    }
    istIdx += cnt
    scfIdx += cnt
    const bitStart = reader.fileBit(groupStart)
    steps.push({
      type: 'mp3:scf',
      category: 'table',
      bitStart,
      localFieldColors: true,
      // An empty read (scfsi reuse, or slen 0) must highlight NOTHING —
      // bitStart + 1 would fake a single consumed bit.
      bitEnd: reader.pos > groupStart ? reader.fileBit(reader.pos - 1) + 1 : bitStart,
      frameIndex,
      granule,
      channel: ch,
      group: i,
      values,
      reused,
      bits: slen,
      bandStart,
      description: reused
        ? `Scalefactors group ${i}: reused from granule 0 (scfsi)`
        : `Scalefactors group ${i}: ${cnt} × ${scfSize[i]}-bit reads`,
    })
  }
  iscf[scfIdx] = 0
  iscf[scfIdx + 1] = 0
  iscf[scfIdx + 2] = 0

  return scfFromIscf(
    {
      globalGain: gr.globalGain,
      scalefacScale: gr.scalefacScale,
      preflag: gr.preflag,
      subblockGain: gr.subblockGain,
      nLongSfb: gr.nLongSfb,
      nShortSfb: gr.nShortSfb,
      msStereo: header.msStereo,
    },
    iscf,
  )
}

/** The side-info fields the iscf → scf tail needs (a GrInfo subset —
 *  the display rebuild fills the same struct from the side-info and
 *  frame-header steps). */
export interface ScfGains {
  globalGain: number
  scalefacScale: boolean
  preflag: boolean
  subblockGain: readonly number[]
  nLongSfb: number
  nShortSfb: number
  msStereo: boolean
}

/**
 * The iscf → scf tail of the scalefactor decode, shared by the decoder
 * and the display rebuild (granuleScfAt): subblock-gain / pre-emphasis
 * additions, the global gain, and the per-band multipliers
 * (minimp3-exact: scf[b] = gain·2^(−iscf[b]·scfShift/4), so each
 * scalefactor unit steps its band down by 1.5·scfShift dB — and scf[b]
 * is the smallest nonzero line magnitude the band can represent).
 * NOTE: mutates iscf (the additions fold into it), like the decoder.
 */
export function scfFromIscf(gains: ScfGains, iscf: Int32Array | number[]): Float32Array {
  const scfShift = (gains.scalefacScale ? 1 : 0) + 1
  if (gains.nShortSfb) {
    const sh = 3 - scfShift
    for (let i = 0; i < gains.nShortSfb; i += 3) {
      iscf[gains.nLongSfb + i + 0] += gains.subblockGain[0]! << sh
      iscf[gains.nLongSfb + i + 1] += gains.subblockGain[1]! << sh
      iscf[gains.nLongSfb + i + 2] += gains.subblockGain[2]! << sh
    }
  } else if (gains.preflag) {
    for (let i = 0; i < 10; i++) {
      iscf[11 + i] += g_preamp[i]!
    }
  }

  const gainExp = gains.globalGain + BITS_DEQUANTIZER_OUT * 4 - 210 - (gains.msStereo ? 2 : 0)
  const gain = ldexpQ2(1 << (MAX_SCFI / 4), MAX_SCFI - gainExp)
  const scf = new Float32Array(40)
  for (let i = 0; i < gains.nLongSfb + gains.nShortSfb; i++) {
    scf[i] = ldexpQ2(gain, iscf[i]! << scfShift)
  }
  return scf
}

// The flattened [3][28] partitions table.
import { g_scf_partitions } from './tables'
const FLAT_SCF_PARTITIONS: readonly number[] = g_scf_partitions

// ---------------------------------------------------------------------------
// Huffman (minimp3's L3_huffman, instrumented per pair / per quad)
// ---------------------------------------------------------------------------

/** pow(4/3)-style dequantization, minimp3-exact (table + approximation). */
export function pow43(x: number): number {
  let mult = 256
  if (x < 129) {
    return g_pow43[16 + x]!
  }
  if (x < 1024) {
    mult = 16
    x <<= 3
  }
  const sign = (2 * x) & 64
  const frac = ((x & 63) - sign) / ((x & ~63) + sign)
  return g_pow43[16 + ((x + sign) >> 6)]! * (1 + frac * (4 / 3 + frac * (2 / 9))) * mult
}

export interface HuffmanStats {
  bigValuePairs: number
  count1Quads: number
  rzero: number
}

/** Decode one granule-channel's spectrum into dst (576 floats),
 *  following minimp3's L3_huffman exactly — the packed-tree walker, the
 *  sign-bit-after-code rule, the band-walking scalefactor reloads. */
export function decodeHuffman(
  dst: Float32Array,
  reader: MainDataReader,
  gr: GrInfo,
  scf: Float32Array,
  steps: DecodeStep[],
  frameIndex: number,
  granule: number,
  ch: number,
  header: FrameHeader,
  stats: HuffmanStats,
  granuleStartPos: number,
): void {
  void header
  let ireg = 0
  let bigValCnt = gr.bigValues
  const sfb = gr.sfbtab
  let sfbPtr = 0
  let scfPtr = 0
  let dstPtr = 0
  // The scalefactor band whose factor is currently applied (for the
  // step log's live-decode views).
  let band = -1
  // part2_3_length covers the scalefactors AND the Huffman data; the
  // limit anchors to the granule's very first bit (minimp3 computes it
  // before L3_decode_scalefactors runs).
  const granuleLimit = granuleStartPos + gr.part23Length
  const codebook = tabs

  let scfValue = 0
  const decPair = (table: number, region: number) => {
    const base = tabindex[table]!
    const linbits = g_linbits[table]!
    const bitStart = reader.pos
    // Walk minimp3's packed tree: 5-bit peek, then narrow.
    let w = 5
    let leaf = codebook[base + reader.peekBits(w)]!
    while (leaf < 0) {
      reader.pos += w
      w = leaf & 7
      leaf = codebook[base + reader.peekBits(w) - (leaf >> 3)]!
    }
    reader.pos += leaf >> 8
    const codeLen = reader.pos - bitStart
    const code = codeLen > 0 && codeLen <= 32 ? reader.peekFrom(bitStart, codeLen) : 0
    // The two magnitudes (nibbles); 15 escapes via linbits when the
    // table has them. Each nonzero magnitude is followed by a sign bit.
    const x = leaf & 15
    const y = (leaf >> 4) & 15
    let xEscape: number | undefined
    let yEscape: number | undefined
    if (x === 15 && linbits > 0) {
      xEscape = reader.readBits(linbits)
      const sign = reader.readBit() === 1
      dst[dstPtr] = scfValue * pow43(x + xEscape) * (sign ? -1 : 1)
    } else {
      const sign = x !== 0 && reader.readBit() === 1
      dst[dstPtr] = g_pow43[16 + x - (sign ? 16 : 0)]! * scfValue
    }
    if (y === 15 && linbits > 0) {
      yEscape = reader.readBits(linbits)
      const sign = reader.readBit() === 1
      dst[dstPtr + 1] = scfValue * pow43(y + yEscape) * (sign ? -1 : 1)
    } else {
      const sign = y !== 0 && reader.readBit() === 1
      dst[dstPtr + 1] = g_pow43[16 + y - (sign ? 16 : 0)]! * scfValue
    }
    steps.push({
      type: 'mp3:huffman',
      category: 'literal',
      bitStart: reader.fileBit(bitStart),
      bitEnd: reader.fileBit(Math.min(reader.pos, granuleLimit)),
      frameIndex,
      granule,
      channel: ch,
      region,
      table,
      x,
      y,
      xEscape,
      yEscape,
      code,
      codeLen,
      line: dstPtr,
      xv: dst[dstPtr]!,
      yv: dst[dstPtr + 1]!,
      band,
    })
    dstPtr += 2
    stats.bigValuePairs++
  }

  // --- big_values regions (region r: regionCount[r]+1 bands of table r) ---
  while (bigValCnt > 0 && reader.pos <= granuleLimit && dstPtr < 576) {
    const tabNum = gr.tableSelect[ireg]!
    let sfbCnt = gr.regionCount[ireg]!
    ireg++
    const region = ireg - 1
    do {
      const np = (sfb[sfbPtr++] ?? 0) / 2
      const pairsToDecode = Math.min(bigValCnt, np)
      scfValue = scf[scfPtr]! // one = *scf (then advance below)
      scfPtr++
      band++
      for (let p = 0; p < pairsToDecode; p++) {
        if (reader.pos > granuleLimit || dstPtr >= 576) break
        decPair(tabNum, region)
      }
      bigValCnt -= np
    } while (bigValCnt > 0 && --sfbCnt >= 0 && reader.pos <= granuleLimit && dstPtr < 576)
  }

  // --- count1 region (quads of ±scf) ---
  const reloadScalefactor = (): boolean => {
    if (--np === 0) {
      np = (sfb[sfbPtr++] ?? 0) / 2
      if (np === 0) return false
      scfValue = scf[scfPtr]!
      scfPtr++
      band++
    }
    return true
  }
  let np = 1 - bigValCnt
  for (;;) {
    const codebook1 = gr.count1Table ? tab33 : tab32
    const bitStart = reader.pos
    let leaf = codebook1[reader.peekBits(4)]!
    if ((leaf & 8) === 0) {
      // Second-level lookup: skip the 4 peeked bits, take (leaf & 3) more.
      const next = reader.peekFrom(reader.pos + 4, leaf & 3)
      leaf = codebook1[(leaf >> 3) + next]!
    }
    reader.pos += leaf & 7
    if (reader.pos > granuleLimit) break
    const codeLen = reader.pos - bitStart
    const quad = [0, 0, 0, 0]
    let ok = true
    for (let s = 0; s < 4; s++) {
      if (s === 0 || s === 2) {
        if (!reloadScalefactor()) {
          ok = false
          break
        }
      }
      if (leaf & (128 >> s)) {
        const neg = reader.readBit() === 1
        quad[s] = neg ? -1 : 1
        dst[dstPtr + s] = neg ? -scfValue : scfValue
      }
    }
    if (!ok) break
    steps.push({
      type: 'mp3:count1',
      category: 'literal',
      bitStart: reader.fileBit(bitStart),
      bitEnd: reader.fileBit(reader.pos),
      frameIndex,
      granule,
      channel: ch,
      v: quad[0]!,
      w: quad[1]!,
      x: quad[2]!,
      y: quad[3]!,
      table: gr.count1Table,
      code: codeLen > 0 && codeLen <= 32 ? reader.peekFrom(bitStart, codeLen) : 0,
      codeLen,
      line: dstPtr,
      q0: dst[dstPtr]!,
      q1: dst[dstPtr + 1]!,
      q2: dst[dstPtr + 2]!,
      q3: dst[dstPtr + 3]!,
      band,
    })
    stats.count1Quads++
    dstPtr += 4
    if (dstPtr + 4 > 576) break
  }

  stats.rzero = Math.max(0, 576 - dstPtr)
  reader.pos = granuleLimit
}

// ---------------------------------------------------------------------------
// Stereo processing (minimp3's L3_stereo_*)
// ---------------------------------------------------------------------------

export function midsideStereoPublic(buf: Float32Array): void {
  // Full 576-line mid/side over both channels (ch0 at +0, ch1 at +576).
  for (let i = 0; i < 576; i++) {
    const a = buf[i]!
    const b = buf[576 + i]!
    buf[i] = a + b
    buf[576 + i] = a - b
  }
}

function midsideStereoBand(left: Float32Array, offset: number, n: number): void {
  for (let i = 0; i < n; i++) {
    const a = left[offset + i]!
    const b = left[offset + 576 + i]!
    left[offset + i] = a + b
    left[offset + 576 + i] = a - b
  }
}

function intensityStereoBand(left: Float32Array, offset: number, n: number, kl: number, kr: number): void {
  for (let i = 0; i < n; i++) {
    left[offset + 576 + i] = left[offset + i]! * kr
    left[offset + i] = left[offset + i]! * kl
  }
}

function stereoTopBand(right: Float32Array, offset: number, sfb: readonly number[], nbands: number, maxBand: number[]): void {
  maxBand[0] = maxBand[1] = maxBand[2] = -1
  let p = offset
  for (let i = 0; i < nbands; i++) {
    const width = sfb[i]!
    for (let k = 0; k < width; k += 2) {
      if (right[p + k] !== 0 || right[p + k + 1] !== 0) {
        maxBand[i % 3] = i
        break
      }
    }
    p += width
  }
}

export function intensityStereo(
  left: Float32Array,
  istPos: Int8Array,
  gr: GrInfo,
  header: FrameHeader,
  nextScalefacCompress: number,
): number {
  const maxBand = [-1, -1, -1]
  const nSfb = gr.nLongSfb + gr.nShortSfb
  const maxBlocks = gr.nShortSfb ? 3 : 1
  stereoTopBand(left.subarray(576), 0, gr.sfbtab, nSfb, maxBand)
  if (gr.nLongSfb) {
    const m = Math.max(maxBand[0]!, maxBand[1]!, maxBand[2]!)
    maxBand[0] = maxBand[1] = maxBand[2] = m
  }
  const defaultPos = header.version === 'MPEG1' ? 3 : 0
  for (let i = 0; i < maxBlocks; i++) {
    const itop = nSfb - maxBlocks + i
    const prev = itop - maxBlocks
    istPos[itop] = maxBand[i]! >= prev ? defaultPos : istPos[prev]!
  }
  // L3_stereo_process
  const mpeg1 = header.version === 'MPEG1'
  const maxPos = mpeg1 ? 7 : 64
  const mpeg2Sh = nextScalefacCompress & 1
  let offset = 0
  let topBand = -1
  for (let i = 0; gr.sfbtab[i] !== 0; i++) {
    const width = gr.sfbtab[i]!
    const ipos = istPos[i]!
    if (i > maxBand[i % 3]! && ipos < maxPos) {
      let kl: number
      let kr: number
      const s = header.msStereo ? 1.41421356 : 1
      if (mpeg1) {
        kl = PAN_TABLE[ipos]![0]!
        kr = PAN_TABLE[ipos]![1]!
      } else {
        kr = ldexpQ2(1, ((ipos + 1) >> 1) << mpeg2Sh)
        kl = 1
        if (ipos & 1) {
          kl = kr
          kr = 1
        }
      }
      intensityStereoBand(left, offset, width, kl * s, kr * s)
      topBand = i
    } else if (header.msStereo) {
      midsideStereoBand(left, offset, width)
    }
    offset += width
  }
  return topBand
}

// ---------------------------------------------------------------------------
// Reorder (short blocks), antialias, IMDCT (minimp3's L3_reorder … L3_imdct_gr)
// ---------------------------------------------------------------------------

export function reorderPublic(
  grbuf: Float32Array,
  start: number,
  scratch: Float32Array,
  sfb: readonly number[],
  longSfb: number,
): void {
  let src = start
  let dst = 0
  // Each scalefactor band spans THREE sub-block windows of len lines
  // (minimp3: `sfb += 3`) — the band's entry is the shared window width.
  for (let b = longSfb; sfb[b] !== 0; b += 3) {
    const len = sfb[b]!
    for (let i = 0; i < len; i++) {
      scratch[dst++] = grbuf[src + 0 * len + i]!
      scratch[dst++] = grbuf[src + 1 * len + i]!
      scratch[dst++] = grbuf[src + 2 * len + i]!
    }
    src += 3 * len
  }
  grbuf.set(scratch.subarray(0, dst), start)
}

export function antialiasPublic(grbuf: Float32Array, off: number, nbands: number): void {
  const cs = AA_TABLE[0]!
  const ca = AA_TABLE[1]!
  for (let b = 0, p = off; b < nbands; b++, p += 18) {
    for (let i = 0; i < 8; i++) {
      const u = grbuf[p + 18 + i]!
      const d = grbuf[p + 17 - i]!
      grbuf[p + 18 + i] = u * cs[i]! - d * ca[i]!
      grbuf[p + 17 - i] = u * ca[i]! + d * cs[i]!
    }
  }
}

function dct3_9(y: Float32Array): void {
  let s0 = y[0]!, s2 = y[2]!, s4 = y[4]!, s6 = y[6]!, s8 = y[8]!
  let t0 = s0 + s6 * 0.5
  s0 -= s6
  const t4 = (s4 + s2) * 0.93969262
  const t2 = (s8 + s2) * 0.76604444
  s6 = (s4 - s8) * 0.17364818
  s4 += s8 - s2
  s2 = s0 - s4 * 0.5
  y[4] = s4 + s0
  const s8b = t0 - t2 + s6
  s0 = t0 - t4 + t2
  s4 = t0 + t4 - s6
  let s1 = y[1]!, s3 = y[3]! * 0.8660254, s5 = y[5]!, s7 = y[7]!
  const u0 = (s5 + s1) * 0.98480775
  const u4 = (s5 - s7) * 0.34202014
  const u2 = (s1 + s7) * 0.64278761
  s1 = (s1 - s5 - s7) * 0.8660254
  s5 = u0 - s3 - u2
  s7 = u4 - s3 - u0
  s3 = u4 + s3 - u2
  y[0] = s4 - s7
  y[1] = s2 + s1
  y[2] = s0 - s3
  y[3] = s8b + s5
  y[5] = s8b - s5
  y[6] = s0 + s3
  y[7] = s2 - s1
  y[8] = s4 + s7
}

function imdct36(grbuf: Float32Array, grOff: number, overlap: Float32Array, ovOff: number, window: readonly number[], nbands: number): void {
  const co = new Float32Array(9)
  const si = new Float32Array(9)
  for (let j = 0; j < nbands; j++, grOff += 18, ovOff += 9) {
    co[0] = -grbuf[grOff]!
    si[0] = grbuf[grOff + 17]!
    for (let i = 0; i < 4; i++) {
      si[8 - 2 * i] = grbuf[grOff + 4 * i + 1]! - grbuf[grOff + 4 * i + 2]!
      co[1 + 2 * i] = grbuf[grOff + 4 * i + 1]! + grbuf[grOff + 4 * i + 2]!
      si[7 - 2 * i] = grbuf[grOff + 4 * i + 4]! - grbuf[grOff + 4 * i + 3]!
      co[2 + 2 * i] = -(grbuf[grOff + 4 * i + 3]! + grbuf[grOff + 4 * i + 4]!)
    }
    dct3_9(co)
    dct3_9(si)
    si[1] = -si[1]!
    si[3] = -si[3]!
    si[5] = -si[5]!
    si[7] = -si[7]!
    for (let i = 0; i < 9; i++) {
      const ovl = overlap[ovOff + i]!
      const sum = co[i]! * g_twid9[9 + i]! + si[i]! * g_twid9[0 + i]!
      overlap[ovOff + i] = co[i]! * g_twid9[0 + i]! - si[i]! * g_twid9[9 + i]!
      grbuf[grOff + i] = ovl * window[0 + i]! - sum * window[9 + i]!
      grbuf[grOff + 17 - i] = ovl * window[9 + i]! + sum * window[0 + i]!
    }
  }
}

function idct3(x0: number, x1: number, x2: number, dst: Float32Array): void {
  const m1 = x1 * 0.8660254
  const a1 = x0 - x2 * 0.5
  dst[1] = x0 + x2
  dst[0] = a1 + m1
  dst[2] = a1 - m1
}

function imdct12(x: Float32Array, xOff: number, dst: Float32Array, dstOff: number, overlap: Float32Array, ovOff: number): void {
  const co = new Float32Array(3)
  const si = new Float32Array(3)
  idct3(-x[xOff]!, x[xOff + 6]! + x[xOff + 3]!, x[xOff + 12]! + x[xOff + 9]!, co)
  idct3(x[xOff + 15]!, x[xOff + 12]! - x[xOff + 9]!, x[xOff + 6]! - x[xOff + 3]!, si)
  si[1] = -si[1]!
  for (let i = 0; i < 3; i++) {
    const ovl = overlap[ovOff + i]!
    const sum = co[i]! * g_twid3[3 + i]! + si[i]! * g_twid3[0 + i]!
    overlap[ovOff + i] = co[i]! * g_twid3[0 + i]! - si[i]! * g_twid3[3 + i]!
    dst[dstOff + i] = ovl * g_twid3[2 - i]! - sum * g_twid3[5 - i]!
    dst[dstOff + 5 - i] = ovl * g_twid3[5 - i]! + sum * g_twid3[2 - i]!
  }
}

function imdctShort(grbuf: Float32Array, grOff: number, overlap: Float32Array, ovOff: number, nbands: number): void {
  const tmp = new Float32Array(18)
  for (; nbands > 0; nbands--, ovOff += 9, grOff += 18) {
    for (let i = 0; i < 18; i++) tmp[i] = grbuf[grOff + i]!
    for (let i = 0; i < 6; i++) grbuf[grOff + i] = overlap[ovOff + i]!
    imdct12(tmp, 0, grbuf, grOff + 6, overlap, ovOff + 6)
    imdct12(tmp, 1, grbuf, grOff + 12, overlap, ovOff + 6)
    imdct12(tmp, 2, overlap, ovOff, overlap, ovOff + 6)
  }
}

export function changeSignPublic(grbuf: Float32Array, grOff: number): void {
  for (let b = 0, p = grOff + 18; b < 32; b += 2, p += 36) {
    for (let i = 1; i < 18; i += 2) grbuf[p + i] = -grbuf[p + i]!
  }
}

export function imdctGranule(grbuf: Float32Array, grOff: number, overlap: Float32Array, ovOff: number, blockType: number, nLongBands: number): void {
  if (nLongBands) {
    imdct36(grbuf, grOff, overlap, ovOff, MDCT_WINDOWS[0]!, nLongBands)
    grOff += 18 * nLongBands
    ovOff += 9 * nLongBands
  }
  if (blockType === SHORT_BLOCK) {
    imdctShort(grbuf, grOff, overlap, ovOff, 32 - nLongBands)
  } else {
    imdct36(grbuf, grOff, overlap, ovOff, MDCT_WINDOWS[blockType === STOP_BLOCK ? 1 : 0]!, 32 - nLongBands)
  }
}

// ---------------------------------------------------------------------------
// The polyphase synthesis filterbank (minimp3's mp3d_DCT_II + mp3d_synth,
// scalar paths, exact)
// ---------------------------------------------------------------------------

/** DCT-II: 18 columns over the 32 subband lines (the 32→576 reorder). */
export function dct2(grbuf: Float32Array, off: number, n: number): void {
  for (let k = 0; k < n; k++) {
    const t: Float32Array[] = [
      new Float32Array(8), new Float32Array(8), new Float32Array(8), new Float32Array(8),
    ]
    const y0 = off + k
    for (let i = 0; i < 8; i++) {
      const x0 = grbuf[y0 + i * 18]!
      const x1 = grbuf[y0 + (15 - i) * 18]!
      const x2 = grbuf[y0 + (16 + i) * 18]!
      const x3 = grbuf[y0 + (31 - i) * 18]!
      const t0 = x0 + x3
      const t1 = x1 + x2
      const t2 = (x1 - x2) * g_sec[3 * i]!
      const t3 = (x0 - x3) * g_sec[3 * i + 1]!
      t[0]![i] = t0 + t1
      t[1]![i] = (t0 - t1) * g_sec[3 * i + 2]!
      t[2]![i] = t3 + t2
      t[3]![i] = (t3 - t2) * g_sec[3 * i + 2]!
    }
    for (let b = 0; b < 4; b++) {
      const x = t[b]!
      const c0 = x[0]!, c1 = x[1]!, c2 = x[2]!, c3 = x[3]!
      const c4 = x[4]!, c5 = x[5]!, c6 = x[6]!, c7 = x[7]!
      const xt = c0 - c7
      let u0 = c0 + c7
      let u7 = c1 - c6
      const u1 = c1 + c6
      let u6 = c2 - c5
      const u2 = c2 + c5
      let u5 = c3 - c4
      const u3 = c3 + c4
      let u4 = u0 - u3
      const a0 = u0 + u3
      let v3 = u1 - u2
      const a1 = u1 + u2
      x[0] = a0 + a1
      x[4] = (a0 - a1) * 0.70710677
      u5 += u6
      u6 = (u6 + u7) * 0.70710677
      u7 += xt
      v3 = (v3 + u4) * 0.70710677
      u5 -= u7 * 0.198912367
      u7 += u5 * 0.382683432
      u5 -= u7 * 0.198912367
      const w0 = xt - u6
      const w1 = xt + u6
      x[1] = (w1 + u7) * 0.50979561
      x[2] = (u4 + v3) * 0.54119611
      x[3] = (w0 - u5) * 0.60134488
      x[5] = (w0 + u5) * 0.89997619
      x[6] = (u4 - v3) * 1.30656302
      x[7] = (w1 - u7) * 2.56291556
    }
    let y = y0
    for (let i = 0; i < 7; i++, y += 4 * 18) {
      const s = t[3]![i]! + t[3]![i + 1]!
      grbuf[y] = t[0]![i]!
      grbuf[y + 1 * 18] = t[2]![i]! + s
      grbuf[y + 2 * 18] = t[1]![i]! + t[1]![i + 1]!
      grbuf[y + 3 * 18] = t[2]![i + 1]! + s
    }
    grbuf[y] = t[0]![7]!
    grbuf[y + 1 * 18] = t[2]![7]! + t[3]![7]!
    grbuf[y + 2 * 18] = t[1]![7]!
    grbuf[y + 3 * 18] = t[3]![7]!
  }
}

function scalePcm(sample: number): number {
  if (sample >= 32766.5) return 32767
  if (sample <= -32767.5) return -32768
  let s = Math.trunc(Math.fround(sample + 0.5))
  if (s < 0) s -= 1 // away from zero, minimp3-exact
  return s
}

function synthPair(pcm: Int16Array, pcmOff: number, nch: number, lins: Float32Array, zOff: number): void {
  // Every operation rounds to float32, exactly like the C's float
  // arithmetic — this is what makes the PCM bit-identical to minimp3.
  const f = Math.fround
  let a = f(f(lins[zOff + 14 * 64]! - lins[zOff]!) * 29)
  a = f(a + f(f(lins[zOff + 1 * 64]! + lins[zOff + 13 * 64]!) * 213))
  a = f(a + f(f(lins[zOff + 12 * 64]! - lins[zOff + 2 * 64]!) * 459))
  a = f(a + f(f(lins[zOff + 3 * 64]! + lins[zOff + 11 * 64]!) * 2037))
  a = f(a + f(f(lins[zOff + 10 * 64]! - lins[zOff + 4 * 64]!) * 5153))
  a = f(a + f(f(lins[zOff + 5 * 64]! + lins[zOff + 9 * 64]!) * 6574))
  a = f(a + f(f(lins[zOff + 8 * 64]! - lins[zOff + 6 * 64]!) * 37489))
  a = f(a + f(lins[zOff + 7 * 64]! * 75038))
  pcm[pcmOff] = scalePcm(a)

  const z2 = zOff + 2
  a = f(lins[z2 + 14 * 64]! * 104)
  a = f(a + f(lins[z2 + 12 * 64]! * 1567))
  a = f(a + f(lins[z2 + 10 * 64]! * 9727))
  a = f(a + f(lins[z2 + 8 * 64]! * 64019))
  a = f(a + f(lins[z2 + 6 * 64]! * -9975))
  a = f(a + f(lins[z2 + 4 * 64]! * -45))
  a = f(a + f(lins[z2 + 2 * 64]! * 146))
  a = f(a + f(lins[z2]! * -5))
  pcm[pcmOff + 16 * nch] = scalePcm(a)
}

/** minimp3's mp3d_synth over one subband pair. All pointers expressed
 *  as (buffer, offset) pairs; linsOff = lins + i*64 (the passed base). */
function mp3dSynth(
  grbuf: Float32Array,
  xlOff: number,
  pcm: Int16Array,
  dstlOff: number,
  nch: number,
  lins: Float32Array,
  linsOff: number,
): void {
  const xrOff = xlOff + 576 * (nch - 1)
  const dstrOff = dstlOff + (nch - 1)
  const zlin = linsOff + 15 * 64 // zlin base

  lins[zlin + 4 * 15] = grbuf[xlOff + 18 * 16]!
  lins[zlin + 4 * 15 + 1] = grbuf[xrOff + 18 * 16]!
  lins[zlin + 4 * 15 + 2] = grbuf[xlOff]!
  lins[zlin + 4 * 15 + 3] = grbuf[xrOff]!
  lins[zlin + 4 * 31] = grbuf[xlOff + 1 + 18 * 16]!
  lins[zlin + 4 * 31 + 1] = grbuf[xrOff + 1 + 18 * 16]!
  lins[zlin + 4 * 31 + 2] = grbuf[xlOff + 1]!
  lins[zlin + 4 * 31 + 3] = grbuf[xrOff + 1]!

  synthPair(pcm, dstrOff, nch, lins, linsOff + 4 * 15 + 1)
  synthPair(pcm, dstrOff + 32 * nch, nch, lins, linsOff + 4 * 15 + 64 + 1)
  synthPair(pcm, dstlOff, nch, lins, linsOff + 4 * 15)
  synthPair(pcm, dstlOff + 32 * nch, nch, lins, linsOff + 4 * 15 + 64)

  let w = 0
  for (let i = 14; i >= 0; i--) {
    const a = new Float32Array(4)
    const b = new Float32Array(4)
    lins[zlin + 4 * i] = grbuf[xlOff + 18 * (31 - i)]!
    lins[zlin + 4 * i + 1] = grbuf[xrOff + 18 * (31 - i)]!
    lins[zlin + 4 * i + 2] = grbuf[xlOff + 1 + 18 * (31 - i)]!
    lins[zlin + 4 * i + 3] = grbuf[xrOff + 1 + 18 * (31 - i)]!
    lins[zlin + 4 * (i + 16)] = grbuf[xlOff + 1 + 18 * (1 + i)]!
    lins[zlin + 4 * (i + 16) + 1] = grbuf[xrOff + 1 + 18 * (1 + i)]!
    lins[zlin + 4 * (i - 16) + 2] = grbuf[xlOff + 18 * (1 + i)]!
    lins[zlin + 4 * (i - 16) + 3] = grbuf[xrOff + 18 * (1 + i)]!

    // S0(0) S2(1) S1(2) S2(3) S1(4) S2(5) S1(6) S2(7)
    const tap = (k: number, kind: 0 | 1 | 2) => {
      const w0 = g_win[w++]!
      const w1 = g_win[w++]!
      const vz = zlin + 4 * i - k * 64
      const vy = zlin + 4 * i - (15 - k) * 64
      for (let j = 0; j < 4; j++) {
        const vzj = lins[vz + j]!
        const vyj = lins[vy + j]!
        const bv = vzj * w1 + vyj * w0
        if (kind === 0) {
          b[j] = bv
          a[j] = vzj * w0 - vyj * w1
        } else if (kind === 1) {
          b[j] += bv
          a[j] += vzj * w0 - vyj * w1
        } else {
          b[j] += bv
          a[j] += vyj * w1 - vzj * w0
        }
      }
    }
    tap(0, 0)
    tap(1, 2)
    tap(2, 1)
    tap(3, 2)
    tap(4, 1)
    tap(5, 2)
    tap(6, 1)
    tap(7, 2)

    pcm[dstrOff + (15 - i) * nch] = scalePcm(a[1]!)
    pcm[dstrOff + (17 + i) * nch] = scalePcm(b[1]!)
    pcm[dstlOff + (15 - i) * nch] = scalePcm(a[0]!)
    pcm[dstlOff + (17 + i) * nch] = scalePcm(b[0]!)
    pcm[dstrOff + (47 - i) * nch] = scalePcm(a[3]!)
    pcm[dstrOff + (49 + i) * nch] = scalePcm(b[3]!)
    pcm[dstlOff + (47 - i) * nch] = scalePcm(a[2]!)
    pcm[dstlOff + (49 + i) * nch] = scalePcm(b[2]!)
  }
}

/** One granule's synthesis: 32 subbands → 576 PCM samples per channel. */
export function synthGranule(
  qmfState: Float32Array,
  grbuf: Float32Array,
  nbands: number,
  nch: number,
  pcm: Int16Array,
  pcmOff: number,
  lins: Float32Array,
): void {
  for (let i = 0; i < nch; i++) {
    dct2(grbuf, 576 * i, nbands)
  }
  lins.set(qmfState, 0)
  lins.fill(0, 15 * 64, 15 * 64 + 64 * nbands)

  for (let i = 0; i < nbands; i += 2) {
    mp3dSynth(grbuf, i, pcm, pcmOff + 32 * nch * i, nch, lins, i * 64)
  }
  if (nch === 1) {
    for (let i = 0; i < 15 * 64; i += 2) {
      qmfState[i] = lins[nbands * 64 + i]!
    }
  } else {
    qmfState.set(lins.subarray(nbands * 64, nbands * 64 + 15 * 64))
  }
}
