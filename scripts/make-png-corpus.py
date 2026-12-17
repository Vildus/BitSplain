#!/usr/bin/env python3
"""Regenerate the PNG corpus at .corpus/png-corpus with PIL.

The corpus (30+ files) covers every color type, bit depth, interlacing,
tRNS/palette transparency, filter-friendly content shapes, multi-IDAT
files, and compression levels. PIL is the pixel oracle the tests compare
against, so generating the corpus with PIL keeps the oracle independent
of our decoder. Run after a reboot (/tmp is wiped):

    python3 scripts/make-png-corpus.py
"""
import os
import random

from PIL import Image
from PIL.PngImagePlugin import PngInfo
import PIL.ImageFile

d = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '.corpus', 'png-corpus')
os.makedirs(d, exist_ok=True)
random.seed(7)


def save(img, name, **kw):
    img.save(os.path.join(d, name), 'PNG', **kw)


# Greyscale (color type 0) at all bit depths.
for depth in (1, 2, 4, 8):
    w, h = 33, 17
    img = Image.new('L', (w, h))
    img.putdata([((x * 255) // max(1, w - 1)) & (2**depth - 1) for y in range(h) for x in range(w)])
    save(img, f'grey{depth}.png')
img = Image.new('I;16', (40, 20))
img.putdata([(x * 400) // 39 + y * 700 for y in range(20) for x in range(40)])
save(img, 'grey16-i.png')

# Truecolour (2).
img = Image.new('RGB', (48, 24))
img.putdata([(x * 5 % 256, y * 11 % 256, (x + y) * 3 % 256) for y in range(24) for x in range(48)])
save(img, 'rgb8.png')

# Indexed (3).
pal_img = Image.new('P', (32, 32))
pal_img.putpalette([i * 3 % 256 for i in range(768)])
pal_img.putdata([random.randrange(256) for _ in range(32 * 32)])
save(pal_img, 'palette8.png')
small_pal = Image.new('P', (16, 16))
small_pal.putpalette([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 128, 128, 0])
small_pal.putdata([random.randrange(5) for _ in range(256)])
save(small_pal, 'palette-small.png')

# Greyscale+alpha (4) and RGBA (6).
ga = Image.new('LA', (24, 24))
ga.putdata([((x * 10) % 256, (y * 10) % 256) for y in range(24) for x in range(24)])
save(ga, 'la8.png')
rgba = Image.new('RGBA', (24, 24))
rgba.putdata([((x * 10) % 256, (y * 10) % 256, 128, (x * 7 + y) % 256) for y in range(24) for x in range(24)])
save(rgba, 'rgba8.png')

# Interlaced (Adam7) variants.
for src, name in [('rgb8.png', 'rgb8-interlaced.png'), ('grey8.png', 'grey8-interlaced.png'),
                  ('palette8.png', 'palette8-interlaced.png'), ('rgba8.png', 'rgba8-interlaced.png')]:
    Image.open(os.path.join(d, src)).convert({'rgb8.png': 'RGB', 'grey8.png': 'L',
                                               'palette8.png': 'P', 'rgba8.png': 'RGBA'}[src]
                                              ).save(os.path.join(d, name), 'PNG', interlace=True)

# Compression levels (filter variety).
for level in (0, 1, 6, 9):
    Image.open(os.path.join(d, 'rgb8.png')).convert('RGB').save(
        os.path.join(d, f'rgb8-c{level}.png'), 'PNG', compress_level=level)
    Image.open(os.path.join(d, 'grey8.png')).convert('L').save(
        os.path.join(d, f'grey8-c{level}.png'), 'PNG', compress_level=level)

# Content shapes: gradient (Sub-friendly), flat (Up-friendly), noise.
grad = Image.new('RGB', (64, 32))
grad.putdata([((x * 4) % 256, 0, 0) for y in range(32) for x in range(64)])
save(grad, 'gradient.png')
save(Image.new('RGB', (64, 32), (10, 200, 30)), 'flat.png')
noise = Image.new('RGB', (50, 50))
noise.putdata([(random.randrange(256), random.randrange(256), random.randrange(256)) for _ in range(2500)])
save(noise, 'noise.png')

# Tiny and odd sizes.
save(Image.new('RGB', (1, 1), (5, 6, 7)), 'one.png')
save(Image.new('L', (1, 5), 3), 'tall.png')
save(Image.new('RGBA', (3, 1)), 'wide.png')

# Transparency: palette tRNS and greyscale tRNS.
p = Image.new('P', (8, 8))
p.putpalette([255, 0, 0, 0, 255, 0, 0, 0, 255])
p.putdata([0, 1, 2] * 21 + [0])
save(p, 'palette-trns.png', transparency=1)
g = Image.new('L', (10, 10))
g.putdata([random.randrange(256) for _ in range(100)])
save(g, 'grey-trns.png', transparency=42)

# tEXt metadata.
meta = PngInfo()
meta.add_text('Title', 'corpus sample')
meta.add_text('Comment', 'filter variety')
Image.open(os.path.join(d, 'rgb8.png')).convert('RGB').save(
    os.path.join(d, 'rgb8-text.png'), 'PNG', pnginfo=meta)

# Multi-IDAT (force PIL to split with a small encoder buffer).
old = PIL.ImageFile.MAXBLOCK
PIL.ImageFile.MAXBLOCK = 8192
big = Image.new('RGB', (128, 128))
big.putdata([((x * y) % 256, x % 256, y % 256) for y in range(128) for x in range(128)])
big.save(os.path.join(d, 'multi-idat.png'), 'PNG')
PIL.ImageFile.MAXBLOCK = old

names = sorted(f for f in os.listdir(d) if f.endswith('.png'))
print(f'{len(names)} files in {d}')
