/**
 * The xz/7z byte filters (LZMA SDK "Bra" ports): delta and the BCJ
 * branch converters. xz spec §5.3, ported line-for-line from liblzma's
 * delta_decoder.c and simple/{x86,arm,armthumb,arm64,powerpc,sparc,
 * riscv}.c — the x86 filter's prev-mask state included.
 *
 * All transforms are in-place and 1:1 (same size in and out). Encoding
 * and decoding are the same algorithm with the sign of the relative
 * adjustment flipped (each is the inverse of the other).
 */

/** A converted branch: one BCJ decision, for the step log. */
export interface BranchConversion {
  /** Position of the instruction's start within the block's output. */
  offset: number
  /** The instruction word as it was (pre-filter, display). */
  before: number
  /** The converted target (post-filter, display). */
  after: number
  /** Where the written bytes land relative to `offset`. */
  writeAt: number
  /** The post-filter bytes actually written (the replay payload). */
  written: number[]
}

/** x86 decoder state (persists across the chunks of one filter run). */
export interface BcjX86State {
  prevMask: number
  prevPos: number
}

export function newBcjX86State(): BcjX86State {
  return { prevMask: 0, prevPos: -5 }
}

// ---------------------------------------------------------------------------
// Delta (xz spec §5.3.1, liblzma delta_decoder.c)
// ---------------------------------------------------------------------------

/**
 * The delta filter, decode direction: out[i] = in[i] + out[i−dist],
 * with zero history. State carries the last `dist` output bytes across
 * chunks; `pos` walks the history ring (liblzma decrements it).
 */
export interface DeltaState {
  /** The last `dist` output bytes (ring, index (dist + pos) & 0xff). */
  history: Uint8Array
  pos: number
}

export function newDeltaState(_dist: number): DeltaState {
  return { history: new Uint8Array(256), pos: 0 }
}

/** Apply the delta decode in place; mutates `state`. */
export function deltaDecode(
  buffer: Uint8Array,
  start: number,
  size: number,
  dist: number,
  state: DeltaState,
): void {
  for (let i = 0; i < size; i++) {
    const at = start + i
    const b = (buffer[at]! + state.history[(dist + state.pos) & 0xff])! & 0xff
    buffer[at] = b
    state.history[state.pos-- & 0xff] = b
  }
}

// ---------------------------------------------------------------------------
// x86 BCJ (liblzma simple/x86.c — the E8/E9 prev-mask filter)
// ---------------------------------------------------------------------------

function test86MsByte(b: number): boolean {
  return b === 0x00 || b === 0xff
}

const MASK_TO_BIT_NUMBER = [0, 1, 2, 2, 3] as const

/**
 * x86 BCJ, decode direction (relative → absolute branch targets).
 * Returns the number of bytes filtered and the conversions performed
 * (each a candidate step). nowPos is the buffer's absolute position
 * (start_offset for the first chunk, then the running total).
 */
export function bcjX86Decode(
  buffer: Uint8Array,
  nowPos: number,
  state: BcjX86State,
  conversions: BranchConversion[] | null,
): number {
  const size = buffer.length
  let prevMask = state.prevMask
  let prevPos = state.prevPos

  if (size < 5) return 0

  if (nowPos - prevPos > 5) prevPos = nowPos - 5

  const limit = size - 5
  let bufferPos = 0

  while (bufferPos <= limit) {
    const b0 = buffer[bufferPos]!
    if (b0 !== 0xe8 && b0 !== 0xe9) {
      bufferPos++
      continue
    }

    const offset = nowPos + bufferPos - prevPos
    prevPos = nowPos + bufferPos

    if (offset > 5) {
      prevMask = 0
    } else {
      for (let i = 0; i < offset; i++) {
        prevMask &= 0x77
        prevMask <<= 1
      }
    }

    const b = buffer[bufferPos + 4]!

    if (test86MsByte(b) && prevMask >> 1 <= 4 && prevMask >> 1 !== 3) {
      let src =
        (b << 24) |
        (buffer[bufferPos + 3]! << 16) |
        (buffer[bufferPos + 2]! << 8) |
        buffer[bufferPos + 1]!
      let dest: number
      for (;;) {
        dest = (src - (nowPos + bufferPos + 5)) | 0
        if (prevMask === 0) break

        const i = MASK_TO_BIT_NUMBER[prevMask >> 1]!
        const b2 = (dest >>> (24 - i * 8)) & 0xff
        if (!test86MsByte(b2)) break

        src = (dest ^ ((1 << (32 - i * 8)) - 1)) | 0
      }

      if (conversions) {
        conversions.push({
          offset: bufferPos,
          before:
            (buffer[bufferPos + 1]! << 24) |
            (buffer[bufferPos + 2]! << 16) |
            (buffer[bufferPos + 3]! << 8) |
            buffer[bufferPos + 4]!,
          after: dest | 0,
          writeAt: 1,
          written: [
            dest & 0xff,
            (dest >>> 8) & 0xff,
            (dest >>> 16) & 0xff,
            ~(((dest >>> 24) & 1) - 1) & 0xff,
          ],
        })
      }

      buffer[bufferPos + 4] = ~(((dest >>> 24) & 1) - 1) & 0xff
      buffer[bufferPos + 3] = (dest >>> 16) & 0xff
      buffer[bufferPos + 2] = (dest >>> 8) & 0xff
      buffer[bufferPos + 1] = dest & 0xff
      bufferPos += 5
      prevMask = 0
    } else {
      bufferPos++
      prevMask |= 1
      if (test86MsByte(b)) prevMask |= 0x10
    }
  }

  state.prevMask = prevMask
  state.prevPos = prevPos

  return bufferPos
}

// ---------------------------------------------------------------------------
// The fixed-width BCJ family (liblzma simple/*.c)
// ---------------------------------------------------------------------------

function read32le(b: Uint8Array, i: number): number {
  return b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24)
}

function write32le(b: Uint8Array, i: number, v: number): void {
  b[i] = v & 0xff
  b[i + 1] = (v >>> 8) & 0xff
  b[i + 2] = (v >>> 16) & 0xff
  b[i + 3] = (v >>> 24) & 0xff
}

function read32be(b: Uint8Array, i: number): number {
  return (b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!
}

/** ARM (liblzma simple/arm.c): Bcc / BL with 24-bit immediate << 2. */
export function bcjArmDecode(buffer: Uint8Array, nowPos: number, conversions: BranchConversion[] | null): number {
  const size = buffer.length & ~3
  let i = 0
  for (; i < size; i += 4) {
    if (buffer[i + 3] === 0xeb) {
      const src = ((buffer[i + 2]! << 16) | (buffer[i + 1]! << 8) | buffer[i]!) << 2
      const dest = (src - (nowPos + i + 8)) >> 2
      if (conversions) {
        conversions.push({
          offset: i,
          before: read32le(buffer, i),
          after: dest >>> 0,
          writeAt: 0,
          written: [dest & 0xff, (dest >>> 8) & 0xff, (dest >>> 16) & 0xff, buffer[i + 3]!],
        })
      }
      buffer[i + 2] = (dest >>> 16) & 0xff
      buffer[i + 1] = (dest >>> 8) & 0xff
      buffer[i] = dest & 0xff
    }
  }
  return i
}

/** ARM64 (liblzma simple/arm64.c): BL (26-bit) and ADRP conversions. */
export function bcjArm64Decode(buffer: Uint8Array, nowPos: number, conversions: BranchConversion[] | null): number {
  const size = buffer.length & ~3
  let i = 0
  for (; i < size; i += 4) {
    const pc = (nowPos + i) | 0
    let instr = read32le(buffer, i)
    if ((instr >>> 26) === 0x25) {
      // BL
      const src = instr
      instr = 0x94000000
      const shifted = pc >>> 2
      const neg = (0 - shifted) | 0
      instr |= (src + neg) & 0x03ffffff
      if (conversions) {
        conversions.push({
          offset: i,
          before: src,
          after: instr >>> 0,
          writeAt: 0,
          written: [instr & 0xff, (instr >>> 8) & 0xff, (instr >>> 16) & 0xff, (instr >>> 24) & 0xff],
        })
      }
      write32le(buffer, i, instr)
    } else if (((instr & 0x9f000000) >>> 0) === 0x90000000) {
      // ADRP
      const src = ((instr >>> 29) & 3) | ((instr >>> 3) & 0x001ffffc)
      if (((src + 0x00020000) & 0x001c0000) !== 0) continue
      const beforeInstr = instr
      instr &= 0x9000001f
      const shifted = pc >>> 12
      const neg = (0 - shifted) | 0
      const dest = (src + neg) | 0
      instr |= (dest & 3) << 29
      instr |= (dest & 0x0003fffc) << 3
      instr |= (0 - (dest & 0x00020000)) & 0x00e00000
      if (conversions) {
        conversions.push({
          offset: i,
          before: beforeInstr,
          after: instr >>> 0,
          writeAt: 0,
          written: [instr & 0xff, (instr >>> 8) & 0xff, (instr >>> 16) & 0xff, (instr >>> 24) & 0xff],
        })
      }
      write32le(buffer, i, instr)
    }
  }
  return i
}

/** ARM Thumb (liblzma simple/armthumb.c): BL pair conversion. */
export function bcjArmThumbDecode(buffer: Uint8Array, nowPos: number, conversions: BranchConversion[] | null): number {
  if (buffer.length < 4) return 0
  const size = buffer.length - 4
  let i = 0
  for (; i <= size; i += 2) {
    if ((buffer[i + 1]! & 0xf8) === 0xf0 && (buffer[i + 3]! & 0xf8) === 0xf8) {
      let src =
        ((buffer[i + 1]! & 7) << 19) |
        (buffer[i]! << 11) |
        ((buffer[i + 3]! & 7) << 8) |
        buffer[i + 2]!
      src = src << 1
      const dest = (src - (nowPos + i + 4)) >> 1
      if (conversions) {
        conversions.push({
          offset: i,
          before: buffer[i]! | (buffer[i + 1]! << 8) | (buffer[i + 2]! << 16) | (buffer[i + 3]! << 24),
          after:
            (0xf0 | ((dest >>> 19) & 7)) |
            ((dest >>> 11) & 0xff) << 8 |
            (0xf8 | ((dest >>> 8) & 7)) << 16 |
            (dest & 0xff) << 24,
          writeAt: 0,
          written: [
            (dest >>> 11) & 0xff,
            0xf0 | ((dest >>> 19) & 7),
            dest & 0xff,
            0xf8 | ((dest >>> 8) & 7),
          ],
        })
      }
      buffer[i + 1] = 0xf0 | ((dest >>> 19) & 7)
      buffer[i] = (dest >>> 11) & 0xff
      buffer[i + 3] = 0xf8 | ((dest >>> 8) & 7)
      buffer[i + 2] = dest & 0xff
      i += 2
    }
  }
  return i
}

/** PowerPC (liblzma simple/powerpc.c): B-form branch conversion. */
export function bcjPowerPcDecode(buffer: Uint8Array, nowPos: number, conversions: BranchConversion[] | null): number {
  const size = buffer.length & ~3
  let i = 0
  for (; i < size; i += 4) {
    // PowerPC branch: opcode 48 (b/bl), 24-bit offset, Abs(1), Link(1).
    if (buffer[i]! >> 2 === 0x12 && (buffer[i + 3]! & 3) === 1) {
      const src =
        ((buffer[i]! & 3) << 24) |
        (buffer[i + 1]! << 16) |
        (buffer[i + 2]! << 8) |
        (buffer[i + 3]! & ~3)
      const dest = (src - (nowPos + i)) | 0
      if (conversions) {
        conversions.push({
          offset: i,
          before: src,
          after: dest >>> 0,
          writeAt: 0,
          written: [
            0x48 | ((dest >>> 24) & 0x03),
            (dest >>> 16) & 0xff,
            (dest >>> 8) & 0xff,
            (buffer[i + 3]! & 0x03) | (dest & 0xff),
          ],
        })
      }
      buffer[i] = 0x48 | ((dest >>> 24) & 0x03)
      buffer[i + 1] = (dest >>> 16) & 0xff
      buffer[i + 2] = (dest >>> 8) & 0xff
      buffer[i + 3] &= 0x03
      buffer[i + 3] |= dest
    }
  }
  return i
}

/** SPARC (liblzma simple/sparc.c): CALL / Bicc conversion. */
export function bcjSparcDecode(buffer: Uint8Array, nowPos: number, conversions: BranchConversion[] | null): number {
  const size = buffer.length & ~3
  let i = 0
  for (; i < size; i += 4) {
    if (
      (buffer[i] === 0x40 && (buffer[i + 1]! & 0xc0) === 0x00) ||
      (buffer[i] === 0x7f && (buffer[i + 1]! & 0xc0) === 0xc0)
    ) {
      const src = read32be(buffer, i)
      const shifted = (src << 2) >>> 0
      const dest = (shifted - (nowPos + i)) >>> 2
      const out =
        (((0 - ((dest >>> 22) & 1)) << 22) & 0x3fffffff) | (dest & 0x3fffff) | 0x40000000
      if (conversions) {
        conversions.push({
          offset: i,
          before: src,
          after: out,
          writeAt: 0,
          written: [(out >>> 24) & 0xff, (out >>> 16) & 0xff, (out >>> 8) & 0xff, out & 0xff],
        })
      }
      buffer[i] = (out >>> 24) & 0xff
      buffer[i + 1] = (out >>> 16) & 0xff
      buffer[i + 2] = (out >>> 8) & 0xff
      buffer[i + 3] = out & 0xff
    }
  }
  return i
}

/** RISC-V (liblzma simple/riscv.c, riscv_decode): JAL + AUIPC pairs. */
export function bcjRiscvDecode(buffer: Uint8Array, nowPos: number, conversions: BranchConversion[] | null): number {
  if (buffer.length < 8) return 0
  const size = buffer.length - 8
  let i = 0
  for (; i <= size; i += 2) {
    const inst = buffer[i]!
    if (inst === 0xef) {
      // JAL — only rd=x1(ra) or x5(t0).
      const b1 = buffer[i + 1]!
      if ((b1 & 0x0d) !== 0) continue
      const b2 = buffer[i + 2]!
      const b3 = buffer[i + 3]!
      const pc = nowPos + i
      let addr = ((b1 & 0xf0) << 13) | (b2 << 9) | (b3 << 1)
      addr = (addr - pc) | 0
      const nb1 = (b1 & 0x0f) | ((addr >>> 8) & 0xf0)
      const nb2 = ((addr >>> 16) & 0x0f) | ((addr >>> 7) & 0x10) | ((addr << 4) & 0xe0)
      const nb3 = ((addr >>> 4) & 0x7f) | ((addr >>> 13) & 0x80)
      if (conversions) {
        conversions.push({
          offset: i,
          before: (b1 << 24) | (b2 << 16) | (b3 << 8) | inst,
          after: (nb1 << 24) | (nb2 << 16) | (nb3 << 8) | inst,
          writeAt: 1,
          written: [nb1, nb2, nb3],
        })
      }
      buffer[i + 1] = nb1
      buffer[i + 2] = nb2
      buffer[i + 3] = nb3
      i += 4 - 2
    } else if ((inst & 0x7f) === 0x17) {
      // AUIPC
      let full = inst | (buffer[i + 1]! << 8) | (buffer[i + 2]! << 16) | (buffer[i + 3]! << 24)

      if (full & 0xe80) {
        // rd != x0/x2: a "fake" AUIPC+inst2 pair.
        let inst2 = read32le(buffer, i + 4)
        // NOT_AUIPC_PAIR
        if ((((full << 8) ^ (inst2 - 3)) & 0xf8003) !== 0) {
          i += 6 - 2
          continue
        }
        const addr = (full & 0xfffff000) + (inst2 >>> 20)
        const newFull = 0x17 | (2 << 7) | (inst2 << 12)
        if (conversions) {
          conversions.push({
            offset: i,
            before: full,
            after: newFull >>> 0,
            writeAt: 0,
            written: [
              newFull & 0xff,
              (newFull >>> 8) & 0xff,
              (newFull >>> 16) & 0xff,
              (newFull >>> 24) & 0xff,
              addr & 0xff,
              (addr >>> 8) & 0xff,
              (addr >>> 16) & 0xff,
              (addr >>> 24) & 0xff,
            ],
          })
        }
        write32le(buffer, i, newFull)
        write32le(buffer, i + 4, addr)
      } else {
        // rd == x0 or x2: the "special" format.
        const inst2Rs1 = full >>> 27
        // NOT_SPECIAL_AUIPC
        if (((full - 0x3117) << 18) >>> 0 >= (inst2Rs1 & 0x1d)) {
          i += 4 - 2
          continue
        }
        let addr = read32be(buffer, i + 4)
        addr = (addr - (nowPos + i)) | 0
        const inst2 = (full >>> 12) | ((addr << 20) >>> 0)
        const newFull = 0x17 | (inst2Rs1 << 7) | ((addr + 0x800) & 0xfffff000)
        if (conversions) {
          conversions.push({
            offset: i,
            before: full,
            after: newFull >>> 0,
            writeAt: 0,
            written: [
              newFull & 0xff,
              (newFull >>> 8) & 0xff,
              (newFull >>> 16) & 0xff,
              (newFull >>> 24) & 0xff,
              inst2 & 0xff,
              (inst2 >>> 8) & 0xff,
              (inst2 >>> 16) & 0xff,
              (inst2 >>> 24) & 0xff,
            ],
          })
        }
        write32le(buffer, i, newFull)
        write32le(buffer, i + 4, inst2)
      }
      i += 8 - 2
    }
  }
  return i
}
