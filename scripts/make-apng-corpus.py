#!/usr/bin/env python3
"""Generate the APNG corpus under .corpus/apng-corpus.

The files are hand-crafted (chunk order, frame rectangles, fdAT splitting,
interlacing and delays are all explicit) so every APNG feature is exercised.
ffmpeg is the independent composited-frame oracle; Pillow is a secondary
raw/default-image oracle. Nothing here is a user media file.
"""
import os
import struct
import zlib

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '.corpus', 'apng-corpus')
os.makedirs(OUT, exist_ok=True)

PASSES = [
    (0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8),
    (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2),
]


def chunk(kind, data):
    return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xFFFFFFFF)


def encode_sample(value, depth):
    if depth == 8:
        return bytes([value])
    if depth == 16:
        return struct.pack('>H', value)
    raise ValueError(depth)


def encode_pixel(px, color_type, depth):
    if color_type == 6:
        return b''.join(encode_sample(v, depth) for v in px)
    if color_type == 2:
        return b''.join(encode_sample(v, depth) for v in px[:3])
    if color_type == 4:
        return b''.join(encode_sample(v, depth) for v in px)
    if color_type == 0:
        return encode_sample(px[0] if isinstance(px, tuple) else px, depth)
    if color_type == 3:
        return bytes([px])
    raise ValueError(color_type)


def raw_scanlines(pixels, width, height, color_type, depth, interlace):
    """Filter-0 scanlines for a frame rectangle. `pixels` is a row-major
    sequence of tuples (or palette indices)."""
    if not interlace:
        rows = []
        for y in range(height):
            row = b''.join(
                encode_pixel(pixels[y * width + x], color_type, depth)
                for x in range(width)
            )
            rows.append(b'\x00' + row)
        return b''.join(rows)

    out = bytearray()
    for xs, ys, xstep, ystep in PASSES:
        pw = (width - xs + xstep - 1) // xstep
        ph = (height - ys + ystep - 1) // ystep
        if pw <= 0 or ph <= 0:
            continue
        for py in range(ph):
            y = ys + py * ystep
            row = bytearray()
            for px in range(pw):
                x = xs + px * xstep
                row += encode_pixel(pixels[y * width + x], color_type, depth)
            out.append(0)
            out += row
    return bytes(out)


def frame_pixels(base, width, height, painter):
    pixels = list(base)
    for y in range(height):
        for x in range(width):
            value = painter(x, y)
            if value is not None:
                pixels[y * width + x] = value
    return pixels


def write_apng(name, canvas, frames, *, color_type=6, depth=8, interlace=False,
               default=None, num_plays=0, split_fdat=False, palette=None, trns=None):
    """frames: dicts with width/height/x/y/delay_num/delay_den/dispose/blend
    and `pixels` (frame-rectangle row-major). `default` is the separate IDAT
    image's full-canvas pixels, or None when frame 0 is the IDAT image."""
    width, height = canvas
    ihdr = struct.pack('>IIBBBBB', width, height, depth, color_type, 0, 0, 1 if interlace else 0)
    parts = [b'\x89PNG\r\n\x1a\n', chunk(b'IHDR', ihdr)]
    if palette is not None:
        parts.append(chunk(b'PLTE', bytes(palette)))
    if trns is not None:
        parts.append(chunk(b'tRNS', bytes(trns)))
    parts.append(chunk(b'acTL', struct.pack('>II', len(frames), num_plays)))

    seq = 0
    default_is_frame0 = default is None

    def fctl_data(frame, sequence):
        return struct.pack(
            '>IIIIIHHBB',
            sequence,
            frame['width'], frame['height'], frame['x'], frame['y'],
            frame.get('delay_num', 1), frame.get('delay_den', 10),
            frame.get('dispose', 0), frame.get('blend', 0),
        )

    def frame_zlib(frame):
        raw = raw_scanlines(frame['pixels'], frame['width'], frame['height'],
                            color_type, depth, interlace)
        return zlib.compress(raw, 9)

    def append_fdat(zdata):
        nonlocal seq
        if not split_fdat or len(zdata) < 8:
            parts.append(chunk(b'fdAT', struct.pack('>I', seq) + zdata))
            seq += 1
            return
        cut = len(zdata) // 2
        for piece in (zdata[:cut], zdata[cut:]):
            parts.append(chunk(b'fdAT', struct.pack('>I', seq) + piece))
            seq += 1

    if default_is_frame0:
        first = frames[0]
        parts.append(chunk(b'fcTL', fctl_data(first, seq)))
        seq += 1
        parts.append(chunk(b'IDAT', frame_zlib(first)))
        rest = frames[1:]
    else:
        default_frame = {
            'width': width, 'height': height, 'pixels': default,
        }
        parts.append(chunk(b'IDAT', frame_zlib(default_frame)))
        rest = frames

    for frame in rest:
        parts.append(chunk(b'fcTL', fctl_data(frame, seq)))
        seq += 1
        append_fdat(frame_zlib(frame))

    parts.append(chunk(b'IEND', b''))
    with open(os.path.join(OUT, name), 'wb') as f:
        f.write(b''.join(parts))


def rgba(width, height, fill=(0, 0, 0, 0)):
    return [fill for _ in range(width * height)]


def rect_frame(canvas, box, color, **kw):
    cw, ch = canvas
    x0, y0, x1, y1 = box
    pixels = rgba(x1 - x0, y1 - y0)
    for y in range(y1 - y0):
        for x in range(x1 - x0):
            pixels[y * (x1 - x0) + x] = color
    return dict(width=x1 - x0, height=y1 - y0, x=x0, y=y0, pixels=pixels, **kw)


# 1. Full-canvas source/none frames.
frames = []
for i, color in enumerate([(255, 0, 0, 255), (0, 255, 0, 255), (0, 0, 255, 255)]):
    pixels = rgba(16, 12)
    for y in range(2, 10):
        for x in range(2, 14):
            pixels[y * 16 + x] = color
    frames.append(dict(width=16, height=12, x=0, y=0, pixels=pixels,
                       delay_num=1, delay_den=10, dispose=0, blend=0))
write_apng('rgba-source-none.png', (16, 12), frames)

# 2. Subrectangles with alpha-over/none.
frames = [
    rect_frame((20, 16), (0, 0, 20, 16), (200, 30, 30, 255), delay_num=2, delay_den=10, dispose=0, blend=0),
    rect_frame((20, 16), (3, 2, 15, 12), (0, 255, 0, 128), delay_num=3, delay_den=10, dispose=0, blend=1),
    rect_frame((20, 16), (6, 4, 18, 14), (0, 0, 255, 180), delay_num=1, delay_den=10, dispose=0, blend=1),
]
write_apng('rgba-over-none.png', (20, 16), frames)

# 3. Dispose to background.
frames = [
    rect_frame((18, 14), (0, 0, 18, 14), (240, 240, 240, 255), delay_num=1, delay_den=10, dispose=0, blend=0),
    rect_frame((18, 14), (2, 2, 10, 10), (255, 0, 0, 255), delay_num=1, delay_den=10, dispose=1, blend=0),
    rect_frame((18, 14), (8, 4, 16, 12), (0, 0, 255, 255), delay_num=1, delay_den=10, dispose=1, blend=1),
]
write_apng('rgba-background.png', (18, 14), frames)

# 4. Dispose to previous (restore the canvas before the frame).
frames = [
    rect_frame((18, 14), (0, 0, 18, 14), (20, 40, 60, 255), delay_num=1, delay_den=10, dispose=0, blend=0),
    rect_frame((18, 14), (2, 2, 12, 12), (255, 128, 0, 255), delay_num=1, delay_den=10, dispose=2, blend=0),
    rect_frame((18, 14), (6, 1, 16, 11), (0, 255, 128, 200), delay_num=1, delay_den=10, dispose=2, blend=1),
]
write_apng('rgba-previous.png', (18, 14), frames)

# 5. A separate default image (IDAT is not frame 0).
default = rgba(14, 10, (9, 8, 7, 255))
frames = [
    rect_frame((14, 10), (0, 0, 14, 10), (0, 0, 0, 0), delay_num=1, delay_den=10, dispose=0, blend=0),
    rect_frame((14, 10), (2, 2, 8, 8), (255, 0, 255, 180), delay_num=2, delay_den=10, dispose=0, blend=1),
]
write_apng('default-separate.png', (14, 10), frames, default=default, num_plays=3)

# 6. A frame split across two fdAT chunks.
frames = [
    rect_frame((16, 16), (0, 0, 16, 16), (1, 2, 3, 255), delay_num=1, delay_den=10, dispose=0, blend=0),
    rect_frame((16, 16), (2, 2, 14, 14), (200, 100, 50, 255), delay_num=1, delay_den=10, dispose=0, blend=0),
]
write_apng('multi-fdat.png', (16, 16), frames, split_fdat=True)

# 7. RGB, grayscale, grayscale+alpha, palette and 16-bit RGBA.
rgb_frames = []
for color in [(255, 0, 0), (0, 255, 0)]:
    pixels = [color for _ in range(12 * 9)]
    rgb_frames.append(dict(width=12, height=9, x=0, y=0, pixels=pixels,
                           delay_num=1, delay_den=10, dispose=0, blend=0))
write_apng('rgb.png', (12, 9), rgb_frames, color_type=2)

gray_frames = []
for value in [0, 255]:
    pixels = [(value,) for _ in range(11 * 7)]
    gray_frames.append(dict(width=11, height=7, x=0, y=0, pixels=pixels,
                            delay_num=1, delay_den=10, dispose=0, blend=0))
write_apng('gray.png', (11, 7), gray_frames, color_type=0)

ga_frames = []
for i, value in enumerate([(0, 255), (255, 128)]):
    pixels = [value for _ in range(11 * 7)]
    ga_frames.append(dict(width=11, height=7, x=0, y=0, pixels=pixels,
                          delay_num=1, delay_den=10, dispose=0, blend=1 if i else 0))
write_apng('gray-alpha.png', (11, 7), ga_frames, color_type=4)

palette = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]
trns = [255, 128, 255, 0]
pal_frames = []
for index in [0, 1, 2, 3]:
    pixels = [index for _ in range(10 * 8)]
    pal_frames.append(dict(width=10, height=8, x=0, y=0, pixels=pixels,
                           delay_num=1, delay_den=10, dispose=0,
                           blend=1 if index >= 2 else 0))
write_apng('palette.png', (10, 8), pal_frames, color_type=3, palette=palette, trns=trns)

rgba16_frames = []
for color in [(65535, 0, 0, 65535), (0, 65535, 0, 32768)]:
    pixels = [color for _ in range(9 * 6)]
    rgba16_frames.append(dict(width=9, height=6, x=0, y=0, pixels=pixels,
                              delay_num=1, delay_den=10, dispose=0, blend=0))
write_apng('rgba16.png', (9, 6), rgba16_frames, color_type=6, depth=16)

# 8. Adam7-interlaced frames.
interlaced_frames = []
for color in [(255, 0, 0, 255), (0, 0, 255, 255)]:
    pixels = rgba(13, 11)
    for y in range(1, 10):
        for x in range(1, 12):
            pixels[y * 13 + x] = color
    interlaced_frames.append(dict(width=13, height=11, x=0, y=0, pixels=pixels,
                                  delay_num=1, delay_den=10, dispose=0, blend=0))
write_apng('interlaced.png', (13, 11), interlaced_frames, interlace=True)

# 9. Zero-delay and finite-loop metadata.
frames = [
    rect_frame((10, 10), (0, 0, 10, 10), (255, 0, 0, 255), delay_num=0, delay_den=0, dispose=0, blend=0),
    rect_frame((10, 10), (0, 0, 10, 10), (0, 255, 0, 255), delay_num=0, delay_den=0, dispose=0, blend=0),
]
write_apng('zero-delay.png', (10, 10), frames, num_plays=1)

names = sorted(f for f in os.listdir(OUT) if f.endswith('.png'))
print(f'{len(names)} APNG files in {OUT}')