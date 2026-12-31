#!/usr/bin/env python3
"""The AV1 profile-0 corpus and its independent oracle.

Fixtures are encoded with libaom (aomenc) as IVF, then muxed without
re-encoding into WebM and MP4 so both containers carry the same OBUs.
The PIXEL ORACLE is aomdec's I420 output, one SHA-256 per displayed
frame; ffmpeg/libdav1d is the secondary cross-check for constant-size
fixtures. ffprobe records per-frame metadata (keyframe, picture type,
geometry, color) for the container tests.

aomenc/aomdec/ffmpeg/ffprobe are required; a missing tool fails loudly.
Output lands in .corpus/av1-corpus/ (gitignored).
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

OUT = Path(sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "av1-corpus"))
OUT.mkdir(parents=True, exist_ok=True)


def run(cmd, **kwargs):
    subprocess.run(cmd, check=True, **kwargs)


def require(tool):
    if shutil.which(tool) is None:
        raise SystemExit(f"the AV1 corpus needs '{tool}' on PATH")


for tool in ("ffmpeg", "ffprobe", "aomenc", "aomdec"):
    require(tool)

WIDTH = 160
HEIGHT = 120
FPS = "10/1"
FRAMES = 10

# Keep the first fixtures inside the scoped decoder's subset. Every
# disabled tool is a feature the encoder would otherwise exercise
# before the decoder has a stage for it.
RESTRICTED = [
    "--enable-cdef=0",
    "--enable-restoration=0",
    "--enable-global-motion=0",
    "--enable-warped-motion=0",
    "--enable-interintra-comp=0",
    "--enable-masked-comp=0",
    "--enable-obmc=0",
    "--enable-intrabc=0",
    "--enable-palette=0",
    "--enable-filter-intra=0",
    "--enable-smooth-intra=0",
    "--enable-paeth-intra=0",
    "--enable-cfl-intra=0",
    "--enable-angle-delta=0",
    "--enable-tx64=0",
    "--enable-rect-tx=0",
    "--enable-dual-filter=0",
    "--enable-intra-edge-filter=0",
    "--enable-flip-idtx=0",
    "--enable-rect-partitions=0",
    "--enable-ab-partitions=0",
    "--enable-directional-intra=0",
    "--enable-chroma-deltaq=0",
    "--enable-qm=0",
    "--enable-ref-frame-mvs=0",
    "--use-intra-dct-only=1",
    "--use-inter-dct-only=1",
    "--loopfilter-control=0",
    "--aq-mode=0",
    "--deltaq-mode=0",
    "--tile-columns=0",
    "--tile-rows=0",
]


def raw_source(name, source):
    path = OUT / f"{name}.yuv"
    run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", source,
         "-frames:v", str(FRAMES), "-pix_fmt", "yuv420p", "-f", "rawvideo", str(path)])
    return path


def encode(name, src, extra, keyframe_interval, restricted=None, cpu_used=8, frames=FRAMES, width=WIDTH, height=HEIGHT):
    ivf = OUT / f"{name}.ivf"
    cmd = [
        "aomenc", "--codec=av1", "--profile=0", "--ivf",
        f"--width={width}", f"--height={height}", f"--fps={FPS}",
        f"--limit={frames}", f"--cpu-used={cpu_used}", "--end-usage=q", "--cq-level=32",
        f"--kf-min-dist={keyframe_interval}", f"--kf-max-dist={keyframe_interval}",
        "--lag-in-frames=0", "--auto-alt-ref=0",
        *(RESTRICTED if restricted is None else restricted), *extra,
        "-o", str(ivf), str(src),
    ]
    run(cmd)
    return ivf


def mux(name, ivf):
    for ext in ("webm", "mp4"):
        run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(ivf),
             "-c", "copy", str(OUT / f"{name}.{ext}")])


def frame_hashes(raw_path, dims):
    data = raw_path.read_bytes()
    frames = []
    at = 0
    for width, height in dims:
        y = width * height
        c = ((width + 1) // 2) * ((height + 1) // 2)
        size = y + 2 * c
        chunk = data[at:at + size]
        if len(chunk) != size:
            raise SystemExit(f"{raw_path}: short read for a {width}x{height} frame")
        frames.append({
            "width": width,
            "height": height,
            "sha256": hashlib.sha256(chunk).hexdigest(),
        })
        at += size
    if at != len(data):
        raise SystemExit(f"{raw_path}: {len(data) - at} trailing bytes after {len(frames)} frames")
    return frames


def probe_frames(path):
    doc = json.loads(subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames",
         "-show_entries", "frame=key_frame,pict_type,width,height,pix_fmt,color_range,color_space,color_transfer,color_primaries",
         "-of", "json", str(path)],
        check=True, capture_output=True, text=True).stdout)
    return doc["frames"]


def make_oracle(name, ivf, apply_grain=False):
    raw = OUT / f"{name}.i420"
    grain = [] if apply_grain else ["--skip-film-grain"]
    run(["aomdec", *grain, "--i420", "-o", str(raw), str(ivf)])
    probe = probe_frames(ivf)
    dims = [(int(f["width"],), int(f["height"])) for f in probe]
    frames = frame_hashes(raw, dims)
    raw.unlink()
    oracle = {
        "name": name,
        "frameCount": len(frames),
        "frames": frames,
        "ffprobe": probe,
    }
    (OUT / f"{name}.oracle.json").write_text(json.dumps(oracle, indent=2))


def build(name, source, extra, keyframe_interval, restricted=None, cpu_used=8, frames=FRAMES, apply_grain=False, width=WIDTH, height=HEIGHT):
    src = raw_source(name, source)
    ivf = encode(name, src, extra, keyframe_interval, restricted, cpu_used, frames, width, height)
    mux(name, ivf)
    make_oracle(name, ivf, apply_grain)
    src.unlink()
    print(f"  {name}: {frames} frames, webm + mp4 + ivf + oracle")


print("AV1 corpus:")
build(
    "av1-keyframe",
    "testsrc2=size=160x120:rate=10:duration=1",
    ["--usage=2"],
    0,
)
INTER_EXTRA = [
    # The first inter stage: single-reference/simple-translation
    # blocks with the largest transform per block (no vartx) and no
    # 4x4 partitions (no sub-8x8 chroma prediction).
    "--enable-tx-size-search=0",
    "--min-partition-size=8",
]
build(
    "av1-inter",
    "testsrc2=size=160x120:rate=10:duration=1",
    INTER_EXTRA,
    10,
)
build(
    "av1-inter-motion",
    "mandelbrot=size=160x120:rate=10",
    INTER_EXTRA,
    10,
)
build(
    "av1-inter-bars",
    "smptebars=size=160x120:rate=10:duration=1",
    INTER_EXTRA,
    5,
)
# Post-filter fixtures: the restricted set disables the loop filter and
# delta-Q, so build keyframe variants with those two tools enabled and
# CDEF/restoration still off. These pin the deblocker and the delta-Q
# state machine independently of the inter work.
POSTFILTER_RESTRICTED = [
    flag for flag in RESTRICTED
    if flag not in ("--loopfilter-control=0", "--deltaq-mode=0")
]
build(
    "av1-loopfilter-key",
    "testsrc2=size=160x120:rate=10:duration=1",
    ["--loopfilter-control=1"],
    0,
    POSTFILTER_RESTRICTED,
)
build(
    "av1-deltaq-key",
    "testsrc2=size=160x120:rate=10:duration=1",
    ["--loopfilter-control=1", "--deltaq-mode=2"],
    0,
    POSTFILTER_RESTRICTED,
)
# Modern profile-0 fixtures: enable the tools the decoder now handles
# (CDEF/restoration, loop filter/delta-Q, all intra modes, compound,
# inter-intra, OBMC/warp, global motion, dual filters and ref-frame
# MVs) while keeping the features that are still named rejections off.
MODERN_REMOVE = {
    "--enable-cdef=0",
    "--enable-restoration=0",
    "--enable-global-motion=0",
    "--enable-warped-motion=0",
    "--enable-interintra-comp=0",
    "--enable-masked-comp=0",
    "--enable-obmc=0",
    "--enable-filter-intra=0",
    "--enable-smooth-intra=0",
    "--enable-paeth-intra=0",
    "--enable-cfl-intra=0",
    "--enable-angle-delta=0",
    "--enable-dual-filter=0",
    "--enable-ref-frame-mvs=0",
    "--enable-intra-edge-filter=0",
    "--enable-tx64=0",
    "--enable-rect-tx=0",
    "--enable-rect-partitions=0",
    "--enable-ab-partitions=0",
    "--enable-directional-intra=0",
    "--enable-chroma-deltaq=0",
    "--use-intra-dct-only=1",
    "--use-inter-dct-only=1",
    "--loopfilter-control=0",
    "--deltaq-mode=0",
}
MODERN = [flag for flag in RESTRICTED if flag not in MODERN_REMOVE]
build("av1-modern-key", "testsrc2=size=160x120:rate=10:duration=1", [], 0, MODERN)
build("av1-modern-inter", "mandelbrot=size=160x120:rate=10", [], 5, MODERN)
build("av1-modern-bars", "smptebars=size=160x120:rate=10:duration=1", [], 5, MODERN)
# CPU-used 1 keeps the expensive modern tools in the encode: this fixture
# actually selects inter-intra, wedge/diff-weighted compound, OBMC,
# local warp, global motion and reference-frame MVs, so the tests can
# assert the tool coverage instead of just the oracle hash.
build(
    "av1-modern-tools",
    "testsrc2=size=160x120:rate=10:duration=1",
    [],
    5,
    MODERN,
    cpu_used=1,
)

# Palette prediction: screen content with a small color set exercises
# luma and chroma palettes. CPU-used 1 keeps palette mode in the search.
PALETTE_RESTRICTED = [flag for flag in MODERN if flag != "--enable-palette=0"] + [
    "--enable-palette=1",
]
build(
    "av1-palette",
    "testsrc2=size=160x120:rate=10:duration=1",
    ["--tune-content=screen"],
    5,
    PALETTE_RESTRICTED,
    cpu_used=1,
)

# Intra block copy: the encoder only keeps allow_intrabc when it actually
# selects an IBC block, so the fixture is synthetic screen content with
# repeated complex tiles at legal wavefront distances. The 256-pixel IBC
# delay means the source must be at least four 64-pixel superblock columns
# behind; the 640-wide pattern repeats every five columns. Vertical repeats
# every two rows also exercise copies from earlier superblock rows. The
# deterministic xorshift tiles are random enough that intra prediction
# cannot beat an exact current-frame copy.
IBC_W, IBC_H = 640, 256


def xorshift32(state):
    state ^= (state << 13) & 0xFFFFFFFF
    state ^= state >> 17
    state ^= (state << 5) & 0xFFFFFFFF
    return state & 0xFFFFFFFF


def make_intrabc_source(name):
    path = OUT / f"{name}.yuv"
    state = 0x12345678
    tiles_y = []
    tiles_u = []
    tiles_v = []
    for _ in range(5 * 2):
        y = bytearray(64 * 64)
        u = bytearray(32 * 32)
        v = bytearray(32 * 32)
        for i in range(len(y)):
            state = xorshift32(state)
            y[i] = state & 0xFF
        for i in range(len(u)):
            state = xorshift32(state)
            u[i] = state & 0xFF
            state = xorshift32(state)
            v[i] = state & 0xFF
        tiles_y.append(y)
        tiles_u.append(u)
        tiles_v.append(v)
    y_plane = bytearray(IBC_W * IBC_H)
    u_plane = bytearray((IBC_W // 2) * (IBC_H // 2))
    v_plane = bytearray((IBC_W // 2) * (IBC_H // 2))
    for by in range(0, IBC_H, 64):
        for bx in range(0, IBC_W, 64):
            tile = ((by // 64) % 2) * 5 + ((bx // 64) % 5)
            ty = tiles_y[tile]
            tu = tiles_u[tile]
            tv = tiles_v[tile]
            for row in range(64):
                y_plane[(by + row) * IBC_W + bx:bx + 64] = ty[row * 64:(row + 1) * 64]
            for row in range(32):
                u_plane[(by // 2 + row) * (IBC_W // 2) + bx // 2:bx // 2 + 32] = tu[row * 32:(row + 1) * 32]
                v_plane[(by // 2 + row) * (IBC_W // 2) + bx // 2:bx // 2 + 32] = tv[row * 32:(row + 1) * 32]
    path.write_bytes(y_plane + u_plane + v_plane)
    return path


IBC_RESTRICTED = [flag for flag in MODERN if flag != "--enable-intrabc=0"] + [
    "--enable-intrabc=1",
]
ibc_src = make_intrabc_source("av1-intrabc")
ibc_ivf = encode(
    "av1-intrabc",
    ibc_src,
    ["--tune-content=screen"],
    0,
    IBC_RESTRICTED,
    cpu_used=1,
    frames=1,
    width=IBC_W,
    height=IBC_H,
)
mux("av1-intrabc", ibc_ivf)
make_oracle("av1-intrabc", ibc_ivf)
ibc_src.unlink()
print(f"  av1-intrabc: 1 frame, webm + mp4 + ivf + oracle")

# Feature-complete profile-0 fixtures. These are generated by the same
# committed script as the base corpus; no ad hoc file is a test
# dependency. The flags replace (rather than duplicate) the restricted
# defaults they enable.
def replace_flags(flags, removed=(), added=()):
    removed = set(removed)
    return [flag for flag in flags if flag not in removed] + list(added)


SEGMENTATION = replace_flags(MODERN, added=["--rt", "--aq-mode=3"])
build(
    "av1-segmentation",
    "testsrc2=size=160x120:rate=10:duration=1",
    [],
    5,
    SEGMENTATION,
    cpu_used=4,
    frames=5,
)

QMATRIX = replace_flags(MODERN, removed=["--enable-qm=0"], added=[
    "--enable-qm=1", "--qm-min=0", "--qm-max=15",
])
build(
    "av1-qmatrix",
    "testsrc2=size=160x120:rate=10:duration=1",
    [],
    5,
    QMATRIX,
    cpu_used=1,
    frames=5,
)

LOSSLESS = replace_flags(MODERN, added=["--lossless=1"])
build(
    "av1-lossless",
    "testsrc2=size=160x120:rate=10:duration=1",
    [],
    5,
    LOSSLESS,
    cpu_used=4,
    frames=5,
)

TILED = replace_flags(
    MODERN,
    removed=["--tile-columns=0", "--tile-rows=0"],
    added=["--tile-columns=1", "--tile-rows=1"],
)
build(
    "av1-tiles",
    "testsrc2=size=160x120:rate=10:duration=1",
    [],
    5,
    TILED,
    cpu_used=4,
    frames=5,
)
build(
    "av1-tile-groups",
    "testsrc2=size=160x120:rate=10:duration=1",
    ["--num-tile-groups=2"],
    5,
    TILED,
    cpu_used=4,
    frames=5,
)

SUPERRES = replace_flags(MODERN, added=[
    "--superres-mode=1",
    "--superres-denominator=12",
    "--superres-kf-denominator=12",
])
build(
    "av1-superres",
    "testsrc2=size=160x120:rate=10:duration=1",
    [],
    5,
    SUPERRES,
    cpu_used=4,
    frames=5,
)

FILM_GRAIN = replace_flags(MODERN, added=["--film-grain-test=2"])
build(
    "av1-film-grain",
    "testsrc2=size=160x120:rate=10:duration=1",
    [],
    5,
    FILM_GRAIN,
    cpu_used=4,
    frames=5,
    apply_grain=True,
)
build(
    "av1-film-grain-odd",
    "testsrc2=size=158x118:rate=10:duration=1",
    [],
    5,
    FILM_GRAIN,
    cpu_used=4,
    frames=5,
    apply_grain=True,
    width=158,
    height=118,
)

SUPERRES_GRAIN = replace_flags(SUPERRES, added=["--film-grain-test=2"])
build(
    "av1-superres-grain",
    "testsrc2=size=160x120:rate=10:duration=1",
    [],
    5,
    SUPERRES_GRAIN,
    cpu_used=4,
    frames=5,
    apply_grain=True,
)

# Profile 1 (High) / 8-bit 4:4:4. The source and the oracle are native
# yuv444p: `aomdec --i420` would downconvert chroma, and `frame_hashes`
# assumes 4:2:0, so this build path is separate.
def raw_source_444(name, source, frames):
    path = OUT / f"{name}.yuv"
    run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", source,
         "-frames:v", str(frames), "-pix_fmt", "yuv444p", "-f", "rawvideo", str(path)])
    return path


def make_noise_444_source(name, seed, frames, width=64, height=64):
    path = OUT / f"{name}.yuv"
    state = seed
    payload = bytearray()
    for _ in range(frames):
        for _plane in range(3):
            for _ in range(width * height):
                state = xorshift32(state)
                payload.append(state & 0xFF)
    path.write_bytes(payload)
    return path


def encode_444(name, src, frames, keyframe_interval, cq, extra=(), width=64, height=64):
    ivf = OUT / f"{name}.ivf"
    run([
        "aomenc", "--codec=av1", "--profile=1", "--i444", "--ivf",
        f"--width={width}", f"--height={height}", f"--fps={FPS}",
        f"--limit={frames}", "--cpu-used=4", "--end-usage=q", f"--cq-level={cq}",
        f"--kf-min-dist={keyframe_interval}", f"--kf-max-dist={keyframe_interval}",
        "--lag-in-frames=0", "--auto-alt-ref=0",
        # Small partitions at MI row/column 1 exercise the chroma
        # edge-availability rule: a 4:4:4 MI owns a chroma sample, so
        # row 1 has a real above neighbour even for a 4-pixel block.
        "--min-partition-size=4", "--max-partition-size=4",
        *extra,
        "-o", str(ivf), str(src),
    ])
    return ivf


def make_oracle_444(name, ivf, frames, width=64, height=64):
    raw = OUT / f"{name}.yuv444"
    run(["aomdec", "--rawvideo", "-o", str(raw), str(ivf)])
    data = raw.read_bytes()
    frame_size = width * height * 3
    if len(data) != frame_size * frames:
        raise SystemExit(f"{raw}: expected {frames} 4:4:4 frames, got {len(data)} bytes")
    hashes = []
    for i in range(frames):
        chunk = data[i * frame_size:(i + 1) * frame_size]
        hashes.append({
            "width": width,
            "height": height,
            "sha256": hashlib.sha256(chunk).hexdigest(),
        })
    raw.unlink()
    (OUT / f"{name}.oracle.json").write_text(json.dumps({
        "name": name,
        "frameCount": len(hashes),
        "frames": hashes,
    }, indent=2))


def build_444(name, src, frames, keyframe_interval, cq, width=64, height=64):
    ivf = encode_444(name, src, frames, keyframe_interval, cq, width=width, height=height)
    mux(name, ivf)
    make_oracle_444(name, ivf, frames, width=width, height=height)
    src.unlink()
    print(f"  {name}: {frames} frames, webm + mp4 + ivf + 4:4:4 oracle")


noise_src = make_noise_444_source("av1-high444-edge", seed=0x12345678, frames=1)
build_444("av1-high444-edge", noise_src, frames=1, keyframe_interval=0, cq=60)

inter444_src = raw_source_444(
    "av1-high444-inter",
    "testsrc2=size=64x64:rate=10:duration=1",
    frames=5,
)
build_444("av1-high444-inter", inter444_src, frames=5, keyframe_interval=5, cq=45)

# The 4:4:4 combinations deliberately left as named rejections. The
# oracle is still generated so a future port can prove byte-exactness.
reject_src = make_noise_444_source("av1-high444-reject-src", seed=0x12345678, frames=1)
for name, extra in [
    ("av1-high444-superres", ["--superres-mode=1", "--superres-denominator=12", "--superres-kf-denominator=12"]),
    ("av1-high444-grain", ["--film-grain-test=2"]),
]:
    ivf = encode_444(name, reject_src, frames=1, keyframe_interval=0, cq=45, extra=extra)
    mux(name, ivf)
    make_oracle_444(name, ivf, frames=1)
    print(f"  {name}: 1 frame, webm + mp4 + ivf + 4:4:4 oracle")

odd_src = make_noise_444_source("av1-high444-grain-odd", seed=0x12345678, frames=1, width=63, height=63)
ivf = encode_444(
    "av1-high444-grain-odd", odd_src, frames=1, keyframe_interval=0, cq=45,
    extra=["--film-grain-test=2"], width=63, height=63,
)
mux("av1-high444-grain-odd", ivf)
make_oracle_444("av1-high444-grain-odd", ivf, frames=1, width=63, height=63)
odd_src.unlink()
print("  av1-high444-grain-odd: 1 frame, webm + mp4 + ivf + 4:4:4 oracle")

combo_src = make_noise_444_source("av1-high444-superres-grain", seed=0x12345678, frames=1, width=63, height=63)
ivf = encode_444(
    "av1-high444-superres-grain", combo_src, frames=1, keyframe_interval=0, cq=45,
    extra=[
        "--superres-mode=1", "--superres-denominator=12", "--superres-kf-denominator=12",
        "--film-grain-test=2",
    ],
    width=63, height=63,
)
mux("av1-high444-superres-grain", ivf)
make_oracle_444("av1-high444-superres-grain", ivf, frames=1, width=63, height=63)
combo_src.unlink()
print("  av1-high444-superres-grain: 1 frame, webm + mp4 + ivf + 4:4:4 oracle")
reject_src.unlink()
print("done")
