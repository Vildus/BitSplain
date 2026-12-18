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

    # An RGBA image with a real alpha gradient + a soft shape (the
    # ALPH fixtures: lossy color + a coded alpha channel).
    rgba = Image.new("RGBA", (64, 48))
    for y in range(48):
        for x in range(64):
            import math as _m
            a = int(255 * (0.5 + 0.5 * _m.sin(x / 9.0) * _m.cos(y / 11.0)))
            inside = 18 <= x <= 44 and 10 <= y <= 36
            rgba.putpixel((x, y), (200, 90, 40, max(a, 255) if not inside else a))
    images["alphachan"] = rgba

    for name, img in images.items():
        img.save(f"{OUT}/{name}.png")
    return images


def vp8_keyframe_as_webp(png_path, out_path, token_parts):
    """A multi-DCT-partition VP8 keyframe as WebP.

    cwebp has no partition knob, but vpxenc does (--token-parts).
    A VP8 keyframe frame is EXACTLY what a WebP VP8 chunk holds, so
    we take vpxenc's first frame out of its IVF container and wrap
    it in a RIFF/WEBP container ourselves. (vpxenc wants raw I420 —
    the YUV conversion is ours, but that only changes the picture,
    not the bitstream structure; dwebp decodes the WRAPPED file.)
    """
    import struct

    from PIL import Image

    img = Image.open(png_path).convert("RGB")
    w, h = img.size
    yuv = bytearray()
    y = bytearray()
    u = bytearray()
    v = bytearray()

    def clamp(x):
        return max(0, min(255, x))

    for py in range(0, h, 2):
        for px in range(0, w, 2):
            rs = gs = bs = 0
            for dy in range(2):
                for dx in range(2):
                    r, g, b = img.getpixel((px + dx, py + dy))
                    y.append(clamp((r * 54 + g * 183 + b * 19) >> 8))
                    rs += r
                    gs += g
                    bs += b
            r, g, b = rs // 4, gs // 4, bs // 4
            lum = (r * 54 + g * 183 + b * 19) >> 8
            u.append(clamp(((b - lum) * 224 // 255) + 128))
            v.append(clamp(((r - lum) * 224 // 255) + 128))
    yuv += bytes(y) + bytes(u) + bytes(v)

    raw = f"{out_path}.i420"
    open(raw, "wb").write(yuv)
    ivf = f"{out_path}.ivf"
    subprocess.run(
        [
            "vpxenc", "--codec=vp8", "--ivf", f"--token-parts={token_parts}",
            "--passes=1", "--good", "--cpu-used=1", "--end-usage=q",
            "--cq-level=40", "--limit=1", "-w", str(w), "-h", str(h),
            "-o", ivf, raw,
        ],
        check=True,
        capture_output=True,
    )
    data = open(ivf, "rb").read()
    # IVF: 32-byte header, then a 12-byte frame header (LE frame size
    # + timestamp) preceding each frame.
    frame_size = struct.unpack("<I", data[32:36])[0]
    frame = data[44:44 + frame_size]
    # RIFF/WEBP with one VP8 chunk (padded to even size).
    payload = frame if len(frame) % 2 == 0 else frame + b"\x00"
    riff = b"RIFF" + struct.pack("<I", 4 + 8 + len(payload)) + b"WEBP" + b"VP8 " + struct.pack(
        "<I", frame_size
    ) + payload
    open(out_path, "wb").write(riff)
    os.remove(ivf)
    os.remove(raw)


def main():
    images = make_images()
    count = 0
    for name, img in images.items():
        for q in (10, 50, 90):
            webp = f"{OUT}/{name}-q{q}.webp"
            subprocess.run(
                ["cwebp", "-quiet", "-q", str(q), f"{OUT}/{name}.png", "-o", webp],
                check=True,
            )
            # The reference decode (bit-exact oracle for S4+).
            subprocess.run(
                ["dwebp", "-quiet", webp, "-pam", "-o", webp[:-5] + ".pam"],
                check=True,
            )
            # The raw YUV planes (isolates reconstruction from the
            # RGB conversion + upsampling).
            subprocess.run(
                ["dwebp", "-quiet", webp, "-yuv", "-o", webp[:-5] + ".yuv"],
                check=True,
            )
            count += 1
        # Mode-decode exercise: segmentation via cwebp's own -segments
        # (the map + per-segment quant). Multi-DCT-partition streams
        # come from vpxenc below (cwebp has no partition knob).
        for extra, suffix in ((("-segments", "4"), "-seg4"), (("-segments", "1"), "-seg1")):
            webp = f"{OUT}/{name}{suffix}.webp"
            subprocess.run(
                ["cwebp", "-quiet", "-q", "50", *extra, f"{OUT}/{name}.png", "-o", webp],
                check=True,
            )
            subprocess.run(
                ["dwebp", "-quiet", webp, "-pam", "-o", webp[:-5] + ".pam"],
                check=True,
            )
            subprocess.run(
                ["dwebp", "-quiet", webp, "-yuv", "-o", webp[:-5] + ".yuv"],
                check=True,
            )
            count += 1
        if name == "photo":
            parts4 = f"{OUT}/{name}-parts4.webp"
            vp8_keyframe_as_webp(
                f"{OUT}/{name}.png", parts4, token_parts=2
            )
            # The reference decode of the wrapped file (valid WebP —
            # dwebp decodes it like any other).
            subprocess.run(
                ["dwebp", "-quiet", parts4, "-pam", "-o", parts4[:-5] + ".pam"],
                check=True,
            )
            subprocess.run(
                ["dwebp", "-quiet", parts4, "-yuv", "-o", parts4[:-5] + ".yuv"],
                check=True,
            )
            count += 1
    # ALPH fixtures: lossy color with the RGBA source's alpha — the
    # alpha coded through the ALPH chunk. Variants: the quality of
    # the color, the alpha's own quality, its method (0 = fast/no
    # prediction... 1 = compressed) and its predictive filter.
    for q, extra, suffix in (
        (10, (), "-alpha"),
        (75, ("-alpha_q", "100"), "-alpha-q100"),
        (90, ("-alpha_method", "0"), "-alpha-m0"),
        (50, ("-alpha_filter", "best"), "-alpha-fbest"),
        (50, ("-alpha_filter", "none"), "-alpha-fnone"),
    ):
        webp = f"{OUT}/alphachan{suffix}.webp"
        subprocess.run(
            ["cwebp", "-quiet", "-q", str(q), *extra, f"{OUT}/alphachan.png", "-o", webp],
            check=True,
        )
        subprocess.run(
            ["dwebp", "-quiet", webp, "-pam", "-o", webp[:-5] + ".pam"],
            check=True,
        )
        subprocess.run(
            ["dwebp", "-quiet", webp, "-yuv", "-o", webp[:-5] + ".yuv"],
            check=True,
        )
        count += 1
    print(f"wrote {count} lossy webp corpus fixtures to {OUT}")


if __name__ == "__main__":
    main()
