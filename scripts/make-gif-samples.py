"""Generates the built-in GIF sample files with PIL (the reference
implementation): a static gradient, an interlaced frame, and an
animation with transparency and disposal methods."""

import os
import sys

from PIL import Image

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "gif-samples")
os.makedirs(OUT, exist_ok=True)


def palette(n):
    p = []
    for i in range(n):
        p += [(i * 37) % 256, (i * 89) % 256, (i * 151) % 256]
    return p


def gradient(width, height, colors, seed=1):
    px = []
    state = seed
    for i in range(width * height):
        state = (state * 48271) % 2147483647
        px.append((state >> 8) % colors)
    return px


# 1. Static: 48x32, 32 colors.
img = Image.new('P', (48, 32))
img.putdata(gradient(48, 32, 32))
img.putpalette(palette(32) + [0] * (768 - 96))
img.save(os.path.join(OUT, 'gif-static.gif'))

# 2. Interlaced: 64x48 with long horizontal runs (the passes are obvious).
img = Image.new('P', (64, 48))
px = []
for y in range(48):
    for x in range(64):
        px.append((x // 4) % 8)
img.putdata(px)
img.putpalette(palette(8) + [0] * (768 - 24))
img.save(os.path.join(OUT, 'gif-interlaced.gif'), interlace=1)

# 3. Animated: a ball bouncing over a static background, with
#    transparency + restore-to-background disposal.
frames = []
for f in range(6):
    im = Image.new('P', (48, 32))
    px = []
    cx = 4 + (f * 8) % 36
    for y in range(32):
        for x in range(48):
            # background: horizontal bands
            if 12 <= y <= 18 and cx <= x <= cx + 6:
                px.append(3 if f % 2 else 4)  # the moving ball
            else:
                px.append((y // 4) % 3)
    im.putdata(px)
    im.putpalette(palette(8) + [0] * (768 - 24))
    frames.append(im)

frames[0].save(
    os.path.join(OUT, 'gif-animated.gif'),
    save_all=True,
    append_images=frames[1:],
    duration=120,
    loop=0,
    disposal=1,
)
print('wrote 3 gif samples')
