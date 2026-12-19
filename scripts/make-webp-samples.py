#!/usr/bin/env python3
"""Generates the WebP built-in samples with the reference cwebp CLI
(libwebp). cwebp is deterministic (no timestamps), so regeneration is
byte-stable. Files land in .corpus/webp-samples/.
"""
import os
import sys

from PIL import Image

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "webp-samples")
os.makedirs(OUT, exist_ok=True)


def main():
    # A gradient photo: predictors + cross-color decorrelation.
    img = Image.new("RGB", (96, 72))
    px = img.load()
    for y in range(72):
        for x in range(96):
            px[x, y] = ((x * 3) % 256, (y * 4) % 256, ((x * y) // 6) % 256)
    img.save(f"{OUT}/webp-photo-src.png")

    # A palette image: 5 colors, bundled 2 pixels per green byte.
    pal = [(230, 57, 70), (29, 53, 87), (42, 157, 143), (244, 162, 97), (46, 46, 46)]
    img = Image.new("RGB", (64, 48))
    px = img.load()
    for y in range(48):
        for x in range(64):
            px[x, y] = pal[(x // 8 + y // 6) % 5]
    img.save(f"{OUT}/webp-palette-src.png")

    # A tiny image: single-leaf codes, near-empty bitstream.
    img = Image.new("RGB", (2, 2))
    px = img.load()
    px[0, 0] = (255, 0, 0)
    px[1, 0] = (0, 255, 0)
    px[0, 1] = (0, 0, 255)
    px[1, 1] = (255, 255, 0)
    img.save(f"{OUT}/webp-tiny-src.png")

    # Two very different halves: spatially variant prefix codes — the
    # entropy image carves the picture into per-block code groups.
    import math

    img = Image.new("RGB", (320, 240))
    px = img.load()
    for y in range(240):
        for x in range(320):
            if x < 160:
                px[x, y] = (int(120 + 110 * math.sin(x / 9.0)), int(120 + 110 * math.sin(y / 7.0)), (x + y) % 256)
            else:
                px[x, y] = ((x * 29 + y * 13) % 256, int(90 + 80 * math.sin((x + y) / 11.0)), (y * 3) % 256)
    img.save(f"{OUT}/webp-groups-src.png")

    # An RGBA image with a real alpha gradient (the lossy-alpha
    # sample: the color decodes as a VP8 keyframe, the alpha through
    # the ALPH chunk — a whole second VP8L-coded image).
    import math

    img = Image.new("RGBA", (96, 72))
    px = img.load()
    for y in range(72):
        for x in range(96):
            a = int(255 * (0.5 + 0.5 * math.sin(x / 8.0) * math.cos(y / 10.0)))
            inside = 24 <= x < 72 and 16 <= y < 56
            px[x, y] = (200, 90, 40, 255 if not inside else a)
    img.save(f"{OUT}/webp-alpha-src.png")

    import subprocess

    for name in ("photo", "palette", "tiny", "groups"):
        subprocess.run(
            [
                "cwebp", "-quiet", "-lossless", "-exact",
                f"{OUT}/webp-{name}-src.png", "-o", f"{OUT}/webp-{name}.webp",
            ],
            check=True,
            capture_output=True,
        )
    # The same photo, lossy: a VP8 keyframe — the boolean decoder,
    # macroblock modes, DCT tokens, the loop filter.
    subprocess.run(
        [
            "cwebp", "-quiet", "-q", "75",
            f"{OUT}/webp-photo-src.png", "-o", f"{OUT}/webp-lossy.webp",
        ],
        check=True,
        capture_output=True,
    )
    # The same source, lossy with alpha: the ALPH chunk's own VP8L
    # sub-image codes the alpha plane.
    subprocess.run(
        [
            "cwebp", "-quiet", "-q", "75", "-alpha_q", "100", "-exact",
            f"{OUT}/webp-alpha-src.png", "-o", f"{OUT}/webp-lossy-alpha.webp",
        ],
        check=True,
        capture_output=True,
    )
    # An animation: three frames through the compositor's rules —
    # lossy full keep, lossy-alpha blend dispose-to-background, and a
    # lossless partial offset no-blend.
    img = Image.new("RGB", (32, 24), (200, 40, 40))
    img.save(f"{OUT}/anim-f0-src.png")
    a = Image.new("RGBA", (32, 24))
    for y in range(24):
        for x in range(32):
            a.putpixel((x, y), (30, 90, 240, 128 if x < 16 else 30))
    a.save(f"{OUT}/anim-f1-src.png")
    img = Image.new("RGB", (8, 6), (20, 220, 60))
    img.save(f"{OUT}/anim-f2-src.png")
    for name, lossless in (("anim-f0", False), ("anim-f1", False), ("anim-f2", True)):
        subprocess.run(
            ["cwebp", "-quiet"] + (["-lossless", "-exact"] if lossless else ["-q", "80"]) +
            [f"{OUT}/{name}-src.png", "-o", f"{OUT}/{name}.webp"],
            check=True, capture_output=True,
        )
    subprocess.run(
        [
            "webpmux",
            "-frame", f"{OUT}/anim-f0.webp", "+100+0+0+0",
            "-frame", f"{OUT}/anim-f1.webp", "+120+0+0+1",
            "-frame", f"{OUT}/anim-f2.webp", "+80+8+6+0-b",
            "-loop", "3", "-bgcolor", "10,20,30,255",
            "-o", f"{OUT}/webp-anim.webp",
        ],
        check=True, capture_output=True,
    )
    print("webp samples done")


if __name__ == "__main__":
    main()
