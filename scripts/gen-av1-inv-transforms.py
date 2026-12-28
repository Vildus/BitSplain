#!/usr/bin/env python3
"""Generate src/lib/av1/inverse-transform.ts from libaom's own 1D AV1
inverse transform factorizations. Inverse transforms are normative and
rounding-sensitive; transcribe the reference butterfly graph rather
than approximating it with a floating point transform.
"""
import re
import sys
from pathlib import Path

SRC = Path(sys.argv[1] if len(sys.argv) > 1 else
           Path(__file__).resolve().parent.parent / '.corpus' / 'av1-src')
OUT = Path(__file__).resolve().parent.parent / 'src' / 'lib' / 'av1' / 'inverse-transform.ts'
SRC_FILE = SRC / 'av1' / 'common' / 'av1_inv_txfm1d.c'
TXFM_C = SRC / 'av1' / 'common' / 'av1_txfm.c'
if not SRC_FILE.exists():
    raise SystemExit(f'libaom source not found at {SRC}')


def strip_comments(text: str) -> str:
    text = re.sub(r'/\*.*?\*/', '', text, flags=re.S)
    text = re.sub(r'//[^\n]*', '', text)
    return text


def replace_calls(text: str, name: str, repl) -> str:
    out = []
    i = 0
    needle = name + '('
    while True:
        at = text.find(needle, i)
        if at < 0:
            out.append(text[i:])
            break
        out.append(text[i:at])
        j = at + len(needle)
        depth = 1
        args = []
        start = j
        in_str = False
        while j < len(text) and depth:
            ch = text[j]
            if in_str:
                if ch == '\\':
                    j += 2
                    continue
                if ch == '"':
                    in_str = False
            elif ch == '"':
                in_str = True
            elif ch == '(':
                depth += 1
            elif ch == ')':
                depth -= 1
                if depth == 0:
                    args.append(text[start:j])
                    break
            elif ch == ',' and depth == 1:
                args.append(text[start:j])
                start = j + 1
            j += 1
        if depth:
            raise SystemExit(f'unbalanced {name} call')
        out.append(repl([a.strip() for a in args]))
        i = j + 1
    return ''.join(out)


def extract_function(source: str, name: str) -> str:
    m = re.search(r'void\s+' + re.escape(name) + r'\s*\([^)]*\)\s*\{', source)
    if not m:
        raise SystemExit(f'{name} not found')
    brace = source.find('{', m.start())
    depth = 0
    for i in range(brace, len(source)):
        if source[i] == '{':
            depth += 1
        elif source[i] == '}':
            depth -= 1
            if depth == 0:
                return source[brace + 1:i]
    raise SystemExit(f'unbalanced {name}')


def clean_common(body: str) -> str:
    body = re.sub(r'\bassert\s*\([^;]*\);', '', body)
    body = re.sub(r'av1_range_check_buf\s*\([^;]*\);', '', body)
    body = re.sub(r'const int32_t size = \d+;', '', body)
    body = re.sub(r'const int32_t \*cospi = cospi_arr\(cos_bit\);', '', body)
    body = re.sub(r'const int32_t \*sinpi = sinpi_arr\(bit\);', '', body)
    body = re.sub(r'int32_t stage = 0;', 'let stage = 0;', body)
    body = re.sub(r'int32_t \*bf0, \*bf1;', 'let bf0 = new Int32Array(0), bf1 = new Int32Array(0);', body)
    body = re.sub(r'int32_t step\[\d+\];', lambda m: f'const step = new Int32Array({m.group(0).split("[")[1].split("]")[0]});', body)
    return body


def translate_idct(name: str, size: int) -> str:
    body = clean_common(strip_comments(extract_function(SOURCE, name)))
    body = replace_calls(body, 'half_btf', lambda a: f'halfBtf({a[0]}, {a[1]}, {a[2]}, {a[3]})')
    body = replace_calls(body, 'clamp_value', lambda a: f'clampValue({a[0]})')
    body = body.replace('cospi[', 'COSPI12[').strip()
    return f'''export function av1Idct{size}(input: ArrayLike<number>, out: Int32Array): void {{
  const output = new Int32Array({size})
{body}
  for (let i = 0; i < {size}; i++) out[i] = output[i]
}}
'''


def translate_adst(name: str, size: int) -> str:
    body = clean_common(strip_comments(extract_function(SOURCE, name)))
    body = body.replace('int bit = cos_bit;', 'const bit = INV_COS_BIT;')
    body = re.sub(r'int64_t\s+([a-z0-9_, ]+);', lambda m: 'let ' + m.group(1).replace(',', ' = 0,') + ' = 0;', body)
    body = re.sub(r'int64_t\s+x(\d+)\s*=\s*input\[(\d+)\];', r'let x\1 = input[\2];', body)
    body = replace_calls(body, 'range_check_value64', lambda a: f'({a[0]})')
    body = replace_calls(body, 'round_shift', lambda a: f'roundShift({a[0]}, {a[1]})')
    body = replace_calls(body, 'half_btf', lambda a: f'halfBtf({a[0]}, {a[1]}, {a[2]}, {a[3]})')
    body = replace_calls(body, 'clamp_value', lambda a: f'clampValue({a[0]})')
    body = body.replace('cospi[', 'COSPI12[').replace('sinpi[', 'SINPI12[').strip()
    return f'''export function av1Iadst{size}(input: ArrayLike<number>, out: Int32Array): void {{
  const output = new Int32Array({size})
{body}
  for (let i = 0; i < {size}; i++) out[i] = output[i]
}}
'''


SOURCE = strip_comments(SRC_FILE.read_text())
txfm = strip_comments(TXFM_C.read_text())
m = re.search(r'av1_cospi_arr_data\[4\]\[64\]\s*=\s*\{(.*?)\n\};', txfm, re.S)
if not m:
    raise SystemExit('cospi table not found')
rows = re.findall(r'\{([^{}]*)\}', m.group(1), re.S)
cospi12 = [int(v.strip()) for v in rows[2].replace('\n', ' ').split(',') if v.strip()]
m = re.search(r'av1_sinpi_arr_data\[4\]\[5\]\s*=\s*\{(.*?)\n\};', txfm, re.S)
if not m:
    raise SystemExit('sinpi table not found')
rows = re.findall(r'\{([^{}]*)\}', m.group(1), re.S)
sinpi12 = [int(v.strip()) for v in rows[2].replace('\n', ' ').split(',') if v.strip()]
if len(cospi12) != 64 or len(sinpi12) != 5:
    raise SystemExit('unexpected cospi/sinpi table shape')

header = '''/**
 * GENERATED by scripts/gen-av1-inv-transforms.py from libaom's
 * av1_inv_txfm1d.c. AV1's inverse transform butterfly graphs and
 * rounding are normative; this is a transliteration, not an
 * approximation.
 */
const COSPI12 = [%s]
const SINPI12 = [%s]
const INV_COS_BIT = 12

function halfBtf(w0: number, in0: number, w1: number, in1: number): number {
  const sum = w0 * in0 + w1 * in1
  return Math.floor((sum + 2 ** (INV_COS_BIT - 1)) / 2 ** INV_COS_BIT)
}

function clampValue(value: number): number {
  // av1_gen_inv_stage_range uses 16 bits for every 8-bit stage.
  return Math.max(-32768, Math.min(32767, value))
}

function clamp16(value: number): number {
  return Math.max(-32768, Math.min(32767, value))
}

function roundShift(value: number, bit: number): number {
  if (bit === 0) return value
  return Math.floor((value + 2 ** (bit - 1)) / 2 ** bit)
}

''' % (', '.join(map(str, cospi12)), ', '.join(map(str, sinpi12)))

parts = [header]
for size in (4, 8, 16, 32, 64):
    parts.append(translate_idct(f'av1_idct{size}', size))
for size in (4, 8, 16):
    parts.append(translate_adst(f'av1_iadst{size}', size))
parts.append('''
function iidentity(size: number, input: ArrayLike<number>, out: Int32Array): void {
  for (let i = 0; i < size; i++) {
    if (size === 4) out[i] = roundShift(5793 * input[i]!, 12)
    else if (size === 8) out[i] = input[i]! * 2
    else if (size === 16) out[i] = roundShift(5793 * 2 * input[i]!, 12)
    else if (size === 32) out[i] = input[i]! * 4
    else throw new Error(`AV1 identity transform of size ${size} is not defined`)
  }
}

function idctBySize(size: number, input: ArrayLike<number>, out: Int32Array): void {
  if (size === 4) av1Idct4(input, out)
  else if (size === 8) av1Idct8(input, out)
  else if (size === 16) av1Idct16(input, out)
  else if (size === 32) av1Idct32(input, out)
  else if (size === 64) av1Idct64(input, out)
  else throw new Error(`AV1 inverse DCT size ${size} is not a power-of-two transform`)
}

function iadstBySize(size: number, input: ArrayLike<number>, out: Int32Array): void {
  if (size === 4) av1Iadst4(input, out)
  else if (size === 8) av1Iadst8(input, out)
  else if (size === 16) av1Iadst16(input, out)
  else throw new Error(`AV1 inverse ADST size ${size} is not defined`)
}

function apply1d(kind: number, size: number, input: ArrayLike<number>, out: Int32Array): void {
  if (kind === 0) idctBySize(size, input, out)
  else if (kind === 1 || kind === 2) iadstBySize(size, input, out)
  else if (kind === 3) iidentity(size, input, out)
  else throw new Error(`AV1 invalid 1D transform kind ${kind}`)
}

const TX_WIDTH = [4, 8, 16, 32, 64, 4, 8, 8, 16, 16, 32, 32, 64, 4, 16, 8, 32, 16, 64]
const TX_HEIGHT = [4, 8, 16, 32, 64, 8, 4, 16, 8, 32, 16, 64, 32, 16, 4, 32, 8, 64, 16]
const ROW_SHIFT = [0, 1, 2, 2, 2, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2]
// DCT_1D = 0, ADST_1D = 1, FLIPADST_1D = 2, IDTX_1D = 3
const VTX = [0, 1, 0, 1, 2, 0, 2, 1, 2, 3, 0, 3, 1, 3, 2, 3]
const HTX = [0, 0, 1, 1, 0, 2, 2, 2, 1, 3, 3, 0, 3, 1, 3, 2]
const UD_FLIP = [0, 0, 0, 0, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0]
const LR_FLIP = [0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1]

/** The 2D inverse transform adds its residual to the already-predicted
 *  destination rectangle (libaom inv_txfm2d_add_c). */
export function av1InverseTransformAdd(
  coeff: Int32Array,
  txSize: number,
  txType: number,
  dest: Uint8Array,
  stride: number,
  x: number,
  y: number,
): void {
  const w = TX_WIDTH[txSize]
  const h = TX_HEIGHT[txSize]
  if (w === undefined || h === undefined) throw new Error(`invalid AV1 transform size ${txSize}`)
  const rowShift = ROW_SHIFT[txSize]!
  const ratio = w === h ? 0 : w === h * 2 ? 1 : h === w * 2 ? -1 : w === h * 4 ? 2 : h === w * 4 ? -2 : 0
  const cw = txSize === 4 || txSize === 11 || txSize === 12 ? 32 : txSize === 17 ? 16 : txSize === 18 ? 32 : w
  const ch = txSize === 4 || txSize === 11 || txSize === 12 ? 32 : txSize === 17 ? 32 : txSize === 18 ? 16 : h
  let input = coeff
  if (cw !== w || ch !== h) {
    input = new Int32Array(w * h)
    for (let c = 0; c < cw; c++) {
      for (let r = 0; r < ch; r++) input[c * h + r] = coeff[c * ch + r]!
    }
  }
  const rowIn = new Int32Array(w)
  const rowOut = new Int32Array(w)
  const buf = new Int32Array(w * h)
  const colIn = new Int32Array(h)
  const colOut = new Int32Array(h)
  const rowKind = HTX[txType]
  const colKind = VTX[txType]
  if (rowKind === undefined || colKind === undefined) throw new Error(`invalid AV1 transform type ${txType}`)
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const value = input[c * h + r]!
      rowIn[c] = clamp16(Math.abs(ratio) === 1 ? roundShift(value * 2896, 12) : value)
    }
    apply1d(rowKind, w, rowIn, rowOut)
    for (let c = 0; c < w; c++) buf[r * w + c] = roundShift(rowOut[c]!, rowShift)
  }
  const lrFlip = LR_FLIP[txType]!
  const udFlip = UD_FLIP[txType]!
  for (let c = 0; c < w; c++) {
    for (let r = 0; r < h; r++) {
      colIn[r] = clamp16(lrFlip ? buf[r * w + (w - c - 1)]! : buf[r * w + c]!)
    }
    apply1d(colKind, h, colIn, colOut)
    for (let r = 0; r < h; r++) {
      const residual = roundShift(colOut[udFlip ? h - r - 1 : r]!, 4)
      const at = (y + r) * stride + x + c
      const value = dest[at]! + residual
      dest[at] = value < 0 ? 0 : value > 255 ? 255 : value
    }
  }
}

/** Backwards-compatible DCT_DCT entry point. */
export function av1InverseDctAdd(
  coeff: Int32Array,
  txSize: number,
  dest: Uint8Array,
  stride: number,
  x: number,
  y: number,
): void {
  av1InverseTransformAdd(coeff, txSize, 0, dest, stride, x, y)
}
''')
OUT.write_text('\n'.join(parts))
print(f'wrote {OUT} ({OUT.stat().st_size:,} bytes)')
