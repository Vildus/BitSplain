#!/usr/bin/env python3
"""The animated WebP corpus: webpmux-assembled animations exercising
the compositor's every rule — keep/dispose, blend/no-blend, offsets,
lossy/lossless/alpha frames, the loop count and the background
color — with `anim_dump` (libwebp) per-frame PNG references as the
bit-exact oracle.

PIL, the cwebp/webpmux/anim_dump CLIs (libwebp) are required — a
missing tool fails loudly. Files land in
.corpus/webp-anim-corpus/ (gitignored).
"""
import os
import subprocess
import sys

from PIL import Image

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "webp-anim-corpus")
os.makedirs(OUT, exist_ok=True)


def still(name: str, img: Image.Image, lossless: bool) -> str:
    img.save(f"{OUT}/{name}.png")
    webp = f"{OUT}/{name}.webp"
    cmd = ["cwebp", "-quiet"] + (["-lossless", "-exact"] if lossless else ["-q", "80"])
    subprocess.run(cmd + [f"{OUT}/{name}.png", "-o", webp], check=True)
    return webp


def make_anim(name: str, frames: list, loop: int, bgcolor: str) -> None:
    cmd = ["webpmux"]
    for path, duration, x, y, dispose, blend in frames:
        spec = f"+{duration}+{x}+{y}+{dispose}" + ("+b" if blend else "-b")
        cmd += ["-frame", path, spec]
    cmd += ["-loop", str(loop), "-bgcolor", bgcolor, "-o", f"{OUT}/{name}.webp"]
    subprocess.run(cmd, check=True)
    # The oracle: every composited frame, as PNGs.
    dump = f"{OUT}/{name}-dump"
    os.makedirs(dump, exist_ok=True)
    subprocess.run(["anim_dump", "-folder", dump, f"{OUT}/{name}.webp"], check=True)


def main():
    W, H = 32, 24

    # --- anim-basic: the three-frame walk through every rule. ---
    f0 = Image.new("RGB", (W, H), (200, 40, 40))
    a = Image.new("RGBA", (W, H))
    for y in range(H):
        for x in range(W):
            a.putpixel((x, y), (30, 90, 240, 128 if x < 16 else 30))
    f2 = Image.new("RGB", (8, 6), (20, 220, 60))
    w0 = still("basic-f0", f0, lossless=False)
    w1 = still("basic-f1", a, lossless=False)
    w2 = still("basic-f2", f2, lossless=True)
    make_anim(
        "anim-basic",
        [
            (w0, 100, 0, 0, 0, True),   # lossy full, keep, blend (opaque → no-op)
            (w1, 120, 0, 0, 1, True),   # lossy alpha full, blend, dispose-to-bg
            (w2, 80, 8, 6, 0, False),   # lossless partial offset, no-blend, keep
        ],
        loop=3,
        bgcolor="10,20,30,255",
    )

    # --- anim-dispose-chain: partial frames + disposals driving the
    #     key-frame rule (a frame after a dispose-to-background
    #     partial prev is a KEY FRAME — it must clear the dirty rects). ---
    def ball(color: str) -> Image.Image:
        img = Image.new("RGBA", (10, 10), (0, 0, 0, 0))
        for y in range(10):
            for x in range(10):
                d = (x - 4.5) ** 2 + (y - 4.5) ** 2
                if d <= 20:
                    img.putpixel((x, y), tuple(int(c) for c in
                        color.replace("(", "").replace(")", "").split(",")) + (255,))
        return img

    b0 = still("chain-b0", ball("(200,30,30)"), lossless=True)
    b1 = still("chain-b1", ball("(240,200,20)"), lossless=True)
    b2 = still("chain-b2", ball("(30,90,240)"), lossless=True)
    b3 = still("chain-b3", ball("(20,220,60)"), lossless=True)
    make_anim(
        "anim-dispose-chain",
        [
            (b0, 60, 2, 3, 1, False),   # ball at (2,3), disposed after
            (b1, 60, 18, 11, 1, False),  # prev disposed → partial KEY frame
            (b2, 60, 10, 5, 0, False),   # kept
            (b3, 60, 14, 13, 1, False),  # prev kept → not key; blends over b2
        ],
        loop=0,
        bgcolor="0,0,0,0",
    )

    print("webp anim corpus done")


if __name__ == "__main__":
    main()
