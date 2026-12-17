#!/usr/bin/env python3
"""
The lossy (VP8) WebP corpus: cwebp fixtures at several qualities, with
the expected RGBA extracted by dwebp (the reference decoder — VP8 is
integer-only, so the eventual pixel decode is BIT-EXACT, not a
tolerance story).

S1 uses the header: the partition sizes summing to the chunk payload
is the structural oracle. S4+ uses the RGBA.
"""
import os
import subprocess
import sys

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "webp-lossy-corpus")


def make_images():
    from PIL import Image

    os.makedirs(OUT, exist_ok=True)
    images = {}

    # A gradient photo (predictors have real work).
    w, h = 64, 48
    img = Image.new("RGB", (w, h))
    for y in range(h):
        for x in range(w):
            img.putpixel((x, y), ((x * 4) % 256, (y * 5) % 256, ((x + y) * 3) % 256))
    images["photo"] = img

    # A flat image (mostly-skip macroblocks).
    images["flat"] = Image.new("RGB", (32, 32), (128, 64, 200))

    # A noisy image (every block busy).
    import random

    random.seed(42)
    noise = Image.new("RGB", (48, 32))
    for y in range(32):
        for x in range(48):
            noise.putpixel((x, y), (random.randint(0, 255), random.randint(0, 255), random.randint(0, 255)))
    images["noise"] = noise

    for name, img in images.items():
        img.save(f"{OUT}/{name}.png")
    return images


def main():
    images = make_images()
    count = 0
    for name in images:
        for q in (10, 50, 90):
            webp = f"{OUT}/{name}-q{q}.webp"
            subprocess.run(
                ["cwebp", "-quiet", "-q", str(q), f"{OUT}/{name}.png", "-o", webp],
                check=True,
            )
            # The reference decode (bit-exact oracle for S4+).
            subprocess.run(
                ["dwebp", "-quiet", webp, "-pam"],
                check=True,
                cwd=OUT,
            )
            count += 1
    print(f"wrote {count} lossy webp corpus fixtures to {OUT}")


if __name__ == "__main__":
    main()
