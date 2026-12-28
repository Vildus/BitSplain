#!/usr/bin/env python3
"""Generates the PNG samples: photographic RGBA (filter variety), palette+tRNS,
and interlaced Adam7. Full filter control via hand-crafted scanlines."""
import struct, zlib, sys, random

OUT = sys.argv[1]

def chunk(ctype, data):
    return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", zlib.crc32(ctype + data) & 0xFFFFFFFF)

def gradient_rgba(width, height, seed):
    """Smooth RGBA gradients — filters help, matches appear."""
    rng = random.Random(seed)
    rows = []
    prev = None
    for y in range(height):
        line = bytearray()
        for x in range(width):
            r = (x * 255) // max(1, width - 1)
            g = (y * 255) // max(1, height - 1)
            b = ((x + y) * 127) % 256
            a = 255 if (x // 8 + y // 8) % 2 else 220
            line.extend([r, g, b, a])
        filt = [0, 1, 2, 3, 4][y % 5] if y else 0
        bpp = 4
        out = bytearray(line)
        if filt == 1:
            for i in range(len(line) - 1, bpp - 1, -1):
                out[i] = (line[i] - line[i - bpp]) & 0xFF
        elif filt == 2 and prev is not None:
            for i in range(len(line)):
                out[i] = (line[i] - prev[i]) & 0xFF
        elif filt == 3:
            for i in range(len(line) - 1, -1, -1):
                left = line[i - bpp] if i >= bpp else 0
                up = prev[i] if prev is not None else 0
                out[i] = (line[i] - ((left + up) // 2)) & 0xFF
        elif filt == 4:
            for i in range(len(line) - 1, -1, -1):
                left = line[i - bpp] if i >= bpp else 0
                up = prev[i] if prev is not None else 0
                ul = prev[i - bpp] if (prev is not None and i >= bpp) else 0
                p = left + up - ul
                pa, pb, pc = abs(p - left), abs(p - up), abs(p - ul)
                pred = left if (pa <= pb and pa <= pc) else (up if pb <= pc else ul)
                out[i] = (line[i] - pred) & 0xFF
        rows.append(bytes([filt]) + bytes(out))
        prev = line
    return b"".join(rows)

def make_photo():
    W, H = 64, 48
    raw = gradient_rgba(W, H, 3)
    ihdr = struct.pack(">IIBBBBB", W, H, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) +
            chunk(b"tEXt", b"Comment\x00PNG sample: RGBA gradients with all five filters") +
            chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))

def make_palette():
    W, H = 40, 30
    palette = [(i * 16, 255 - i * 12, (i * 7) % 256) for i in range(16)]
    alpha = [255] * 16
    alpha[3] = 0
    alpha[7] = 128
    rows = []
    for y in range(H):
        line = bytearray()
        for x in range(W):
            line.append((x // 3 + y) % 16)
        filt = [1, 4, 0][(y) % 3]
        bpp = 1
        out = bytearray(line)
        if filt == 1:
            for i in range(len(line) - 1, bpp - 1, -1):
                out[i] = (line[i] - line[i - bpp]) & 0xFF
        elif filt == 4:
            prev = rows[-1].raw if rows else None
            for i in range(len(line) - 1, -1, -1):
                left = line[i - 1] if i >= 1 else 0
                up = prev[i] if prev is not None else 0
                ul = prev[i - 1] if (prev is not None and i >= 1) else 0
                p = left + up - ul
                pa, pb, pc = abs(p - left), abs(p - up), abs(p - ul)
                pred = left if (pa <= pb and pa <= pc) else (up if pb <= pc else ul)
                out[i] = (line[i] - pred) & 0xFF
        rows.append(_Row(filt, out, line))
    raw = b"".join(bytes([r.filt]) + r.filtered for r in rows)
    plte = bytes(b for entry in palette for b in entry)
    trns = bytes(alpha)
    ihdr = struct.pack(">IIBBBBB", W, H, 8, 3, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"PLTE", plte) +
            chunk(b"tRNS", trns) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))

class _Row:
    def __init__(self, filt, filtered, raw):
        self.filt = filt
        self.filtered = filtered
        self.raw = raw

def make_interlaced():
    W, H = 33, 25
    passes = [(0,0,8,8),(4,0,8,8),(0,4,4,8),(2,0,4,4),(0,2,2,4),(1,0,2,2),(0,1,1,2)]
    raw = bytearray()
    for (xs, ys, xst, yst) in passes:
        pw = (W - xs + xst - 1) // xst
        ph = (H - ys + yst - 1) // yst
        if pw <= 0 or ph <= 0:
            continue
        prev = None
        for r in range(ph):
            y = ys + r * yst
            line = bytearray()
            for px in range(pw):
                x = xs + px * xst
                v = (x * 7 + y * 13) & 0xFF
                line.append(v)
            filt = 2 if r else 0  # Up filter everywhere (pass structure visible)
            out = bytearray(line)
            if filt == 2 and prev is not None:
                for i in range(len(line)):
                    out[i] = (line[i] - prev[i]) & 0xFF
            raw.append(filt)
            raw.extend(out)
            prev = line
    ihdr = struct.pack(">IIBBBBB", W, H, 8, 0, 0, 0, 1)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) +
            chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b""))

def _raw_rgba_rows(pixels, width, height):
    rows = []
    for y in range(height):
        row = bytearray()
        for x in range(width):
            row.extend(pixels[y * width + x])
        rows.append(b"\x00" + bytes(row))
    return b"".join(rows)

def _apng_chunk(ctype, data):
    return chunk(ctype, data)

def make_apng():
    """A four-frame APNG with a separate static default image.

    The frames exercise full-canvas source, subrect alpha-over, dispose
    background and dispose previous, with real delays and a finite loop.
    """
    W, H = 48, 32
    default_pixels = []
    for y in range(H):
        for x in range(W):
            default_pixels.append(((x * 255) // (W - 1), (y * 255) // (H - 1), 80, 255))
    default_raw = _raw_rgba_rows(default_pixels, W, H)

    frames = []
    bg = []
    for y in range(H):
        for x in range(W):
            bg.append((18, 24, 48, 255) if (x // 4 + y // 4) % 2 else (28, 38, 72, 255))
    frames.append((W, H, 0, 0, 1, 10, 0, 0, _raw_rgba_rows(bg, W, H)))

    def ball(cx, cy, color):
        pixels = []
        for y in range(10):
            for x in range(10):
                dx, dy = x - 4.5, y - 4.5
                pixels.append(color if dx * dx + dy * dy <= 20 else (0, 0, 0, 0))
        return pixels

    frames.append((10, 10, 6, 11, 1, 10, 0, 1, _raw_rgba_rows(ball(0, 0, (255, 220, 0, 255)), 10, 10)))
    frames.append((10, 10, 19, 6, 1, 10, 1, 1, _raw_rgba_rows(ball(0, 0, (255, 80, 80, 220)), 10, 10)))
    frames.append((10, 10, 32, 15, 1, 10, 2, 1, _raw_rgba_rows(ball(0, 0, (80, 255, 170, 200)), 10, 10)))

    parts = [b"\x89PNG\r\n\x1a\n"]
    parts.append(_apng_chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 6, 0, 0, 0)))
    parts.append(_apng_chunk(b"acTL", struct.pack(">II", len(frames), 2)))
    parts.append(_apng_chunk(b"IDAT", zlib.compress(default_raw, 9)))
    seq = 0
    for width, height, x, y, dnum, dden, dispose, blend, raw in frames:
        fctl = struct.pack(">IIIIIHHBB", seq, width, height, x, y, dnum, dden, dispose, blend)
        seq += 1
        parts.append(_apng_chunk(b"fcTL", fctl))
        parts.append(_apng_chunk(b"fdAT", struct.pack(">I", seq) + zlib.compress(raw, 9)))
        seq += 1
    parts.append(_apng_chunk(b"IEND", b""))
    return b"".join(parts)

import os
os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, "wb") as f:
    f.write(make_photo())
with open(OUT + ".2", "wb") as f:
    f.write(make_palette())
with open(OUT + ".3", "wb") as f:
    f.write(make_interlaced())
with open(OUT + ".4", "wb") as f:
    f.write(make_apng())
print("PNG samples written")
