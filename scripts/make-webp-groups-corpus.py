#!/usr/bin/env python3
"""The meta-prefix (entropy-group) WebP corpus: a photo-like,
spatially-variant lossless image whose four regions force cwebp into
multiple prefix-code groups with FULL code-length codes (not simple
codes) — and enough pixel data after the last group's code reads to
expose per-step scans over "the last group's range" (which extends
over the whole pixel data). The Blocks & Codes tab's cl-stage reads
this fixture's webp:cl-length steps.

PIL and the cwebp CLI (libwebp) are required — a missing tool fails
loudly. Files land in .corpus/webp-groups-corpus/ (gitignored).
"""
import os
import random
import subprocess
import sys

from PIL import Image, ImageFilter

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "webp-groups-corpus")
os.makedirs(OUT, exist_ok=True)


def main():
    # Photo-like: per-channel smooth random fields (blurred noise) in
    # four differently-behaving regions — a wide symbol distribution
    # per region forces normal (code-length) codes, the spatial
    # variance forces meta-prefix groups.
    w, h = 640, 480
    random.seed(42)
    img = Image.new("RGB", (w, h))
    px = img.load()
    for y in range(h):
        for x in range(w):
            region = (y < h // 2) * 2 + (x < w // 2)
            if region == 0:
                px[x, y] = (random.randint(0, 255), random.randint(0, 255), random.randint(0, 255))
            elif region == 1:
                px[x, y] = ((x * 2 + y) % 256, (x // 3 + y // 2) % 256, (y * 3 // 2) % 256)
            elif region == 2:
                px[x, y] = ((x + y * 2) % 256, (y // 4) % 256, (x // 5) % 256)
            else:
                px[x, y] = (random.randint(60, 200), random.randint(60, 200), random.randint(60, 200))
    img = img.filter(ImageFilter.GaussianBlur(1.2))
    img.save(f"{OUT}/groups-big-src.png")

    subprocess.run(
        [
            "cwebp", "-quiet", "-lossless", "-exact",
            f"{OUT}/groups-big-src.png", "-o", f"{OUT}/groups-big.webp",
        ],
        check=True,
    )
    print("webp groups corpus done")


if __name__ == "__main__":
    main()
