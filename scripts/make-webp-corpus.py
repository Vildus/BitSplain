#!/usr/bin/env python3
"""Generates the WebP lossless corpus: images encoded by the reference
cwebp CLI (libwebp), with the expected RGBA pixels extracted by PIL
(libwebp's own decoder) as the oracle.

Each fixture lands in .corpus/webp-corpus/ as two files:
  <name>.webp   — the encoded bitstream
  <name>.rgba   — the expected RGBA pixel bytes (PIL, -exact streams)

The images are chosen to exercise every VP8L feature: all four
transforms, pixel bundling (1/2/4/8-bit indices), the color cache,
spatially-variant prefix codes (meta-huffman), simple codes (solid
colors), all predictor modes, zero-bit single-leaf codes, and LZ77
copies that span rows (2D distance codes).
"""
import os
import subprocess
import sys

from PIL import Image

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "webp-corpus")


def make_images():
    imgs = {}

    # A gradient photo with structure (smooth ramps → predictors).
    img = Image.new("RGB", (96, 72))
    px = img.load()
    for y in range(72):
        for x in range(96):
            px[x, y] = ((x * 3) % 256, (y * 4) % 256, ((x * y) // 6) % 256)
    imgs["photo-gradient"] = img

    # Two very different halves → spatially variant prefix codes.
    img = Image.new("RGB", (128, 64))
    px = img.load()
    for y in range(64):
        for x in range(128):
            if x < 64:
                px[x, y] = (x * 2 % 256, 40 + y % 200, (x + y) % 256)
            else:
                px[x, y] = ((x * 37 + y * 11) % 256, (x * 5) % 256, (y * 3) % 256)
    imgs["meta-halves"] = img

    # Colorful ramps: decorrelating R/G/B (cross-color territory).
    img = Image.new("RGB", (80, 60))
    px = img.load()
    for y in range(60):
        for x in range(80):
            px[x, y] = ((2 * x + y) % 256, (x + 2 * y) % 256, (x - y) % 256)
    imgs["colorful-ramps"] = img

    # Palette images: 1, 2, 3, 5, 17 and 200 colors (bundling 1/2/4-bit
    # and unbundled), patterns that also force long LZ77 copies.
    def palette_image(name, colors, w, h, pattern):
        pal = [(i * 67 % 256, i * 41 % 256, (i * 97 + 60) % 256) for i in range(colors)]
        img = Image.new("RGB", (w, h))
        px = img.load()
        for y in range(h):
            for x in range(w):
                px[x, y] = pal[pattern(x, y) % colors]
        imgs[name] = img

    palette_image("palette-1", 1, 32, 24, lambda x, y: 0)                     # solid
    palette_image("palette-2", 2, 33, 25, lambda x, y: (x + y) % 2)           # checker
    palette_image("palette-3", 3, 40, 30, lambda x, y: (x // 3 + y) % 3)
    palette_image("palette-5", 5, 47, 31, lambda x, y: (x * 2 + y * 3) % 5)
    palette_image("palette-17", 17, 64, 48, lambda x, y: (x + y // 2) % 17)
    palette_image("palette-200", 200, 100, 80, lambda x, y: (x * 3 + y * 7) % 200)
    # Palette + long horizontal runs (copies over bundled pixels).
    palette_image("palette-runs", 4, 120, 40, lambda x, y: x // 30)

    # Two very different halves → spatially variant prefix codes
    # (meta-huffman): the entropy image picks per-block code groups.
    import math

    img = Image.new("RGB", (320, 240))
    px = img.load()
    for y in range(240):
        for x in range(320):
            if x < 160:
                px[x, y] = (int(120 + 110 * math.sin(x / 9.0)), int(120 + 110 * math.sin(y / 7.0)), (x + y) % 256)
            else:
                px[x, y] = ((x * 29 + y * 13) % 256, int(90 + 80 * math.sin((x + y) / 11.0)), (y * 3) % 256)
    imgs["meta-sinusoids"] = img

    # Random noise (incompressible, but lossless round-trips).
    import random

    rng = random.Random(42)
    img = Image.new("RGB", (64, 48))
    px = img.load()
    for y in range(48):
        for x in range(64):
            px[x, y] = (rng.randrange(256), rng.randrange(256), rng.randrange(256))
    imgs["noise"] = img

    # Alpha gradients.
    img = Image.new("RGBA", (70, 50))
    px = img.load()
    for y in range(50):
        for x in range(70):
            px[x, y] = (x * 3 % 256, y * 5 % 256, (x + y) % 256, (x * 3 + y * 4) % 256)
    imgs["alpha-gradient"] = img

    # Fully transparent regions that still carry meaningful RGB (the
    # lossless format preserves it — displayed opaque it would "bleed").
    img = Image.new("RGBA", (80, 60))
    px = img.load()
    for y in range(60):
        for x in range(80):
            a = 0 if y < 30 else (255 if y > 40 else 128)
            px[x, y] = ((x * 5) % 256, (y * 7) % 256, (x + 2 * y) % 256, a)
    imgs["transparent-rgb"] = img

    # Repeating texture (long backward references, overlapping copies).
    img = Image.new("RGB", (90, 70))
    px = img.load()
    for y in range(70):
        for x in range(90):
            px[x, y] = ((x % 9) * 20, (y % 7) * 30, ((x + y) % 5) * 40)
    imgs["texture"] = img

    # Tiny and extreme aspect ratios.
    imgs["tiny-1x1"] = Image.new("RGB", (1, 1), (17, 200, 130))
    imgs["tiny-2x2"] = Image.new("RGB", (2, 2))
    px = imgs["tiny-2x2"].load()
    px[0, 0] = (255, 0, 0)
    px[1, 0] = (0, 255, 0)
    px[0, 1] = (0, 0, 255)
    px[1, 1] = (255, 255, 0)
    img = Image.new("RGB", (1, 41))
    px = img.load()
    for y in range(41):
        px[0, y] = (y * 6 % 256, 30, 200)
    imgs["thin-1x41"] = img
    img = Image.new("RGB", (41, 1))
    px = img.load()
    for x in range(41):
        px[x, 0] = (x * 6 % 256, 30, 200)
    imgs["thin-41x1"] = img

    # Odd sizes (bundling with a ragged final bundle).
    img = Image.new("RGB", (13, 11))
    px = img.load()
    for y in range(11):
        for x in range(13):
            px[x, y] = ((x * 19) % 256, (y * 23) % 256, (x * y) % 256)
    imgs["odd-13x11"] = img

    return imgs


def cwebp(png_path, out_path, extra=()):
    subprocess.run(
        ["cwebp", "-quiet", "-lossless", "-exact", *extra, png_path, "-o", out_path],
        check=True,
        capture_output=True,
    )


def main():
    os.makedirs(OUT, exist_ok=True)
    images = make_images()

    # Encoding-effort variants: different -z levels pick different
    # transform combinations and code constructions.
    effort_variants = {"photo-gradient": [0, 6, 9], "meta-halves": [0, 9], "texture": [0, 9]}

    count = 0
    for name, img in sorted(images.items()):
        png_path = os.path.join(OUT, f"{name}.png")
        img.save(png_path)
        levels = effort_variants.get(name, [6])
        for level in levels:
            suffix = "" if level == 6 else f"-z{level}"
            webp_path = os.path.join(OUT, f"{name}{suffix}.webp")
            cwebp(png_path, webp_path, ("-z", str(level)) if level != 6 else ())
            expected = Image.open(webp_path).convert("RGBA").tobytes()
            with open(os.path.join(OUT, f"{name}{suffix}.rgba"), "wb") as f:
                f.write(expected)
            count += 1
        os.remove(png_path)

    print(f"wrote {count} webp corpus fixtures to {OUT}")
    if count < 20:
        print("warning: suspiciously few fixtures", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
