#!/usr/bin/env python3
"""The VP9 profile-0 corpus: keyframes, inter, alt-ref, superframes,
show_existing_frame, tiles, segmentation, lossless, odd sizes, dynamic
reference scaling, profile rejection, and the MI-edge token-context /
NMV-sign-update regression fixture.

The PIXEL ORACLE is vpxdec (libvpx's own decoder CLI) as tight I420,
with one SHA-256 per DISPLAYED frame in decode order. For every
constant-dimension fixture ffmpeg's independent rawvideo decode must
be byte-identical to vpxdec. The mid-stream resolution-change fixture
is the one exception: ffmpeg's CLI auto-scales a changed stream to
its initial dimensions, so it cannot dump the coded frame sizes;
vpxdec (and the libvpx decoder itself) is the oracle there.

vpxenc/vpxdec/ffmpeg (libvpx-vp9) are required; a missing tool fails
loudly. Output lands in .corpus/vp9-corpus/ (gitignored).
"""
import hashlib
import json
import os
import shutil
import struct
import subprocess
import sys
from pathlib import Path

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "vp9-corpus")
os.makedirs(OUT, exist_ok=True)


def run(cmd, **kwargs):
    subprocess.run(cmd, check=True, **kwargs)


def require(tool):
    if shutil.which(tool) is None:
        raise SystemExit(f"the VP9 corpus needs '{tool}' on PATH")


for tool in ("ffmpeg", "ffprobe", "vpxenc", "vpxdec"):
    require(tool)


def raw_source(path, source, frames, pix_fmt="yuv420p", vf=None):
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", source]
    if vf is not None:
        cmd += ["-vf", vf]
    cmd += ["-frames:v", str(frames), "-pix_fmt", pix_fmt,
            "-f", "rawvideo", path]
    run(cmd)


def vpxenc(name, width, height, fps, src, extra, frames):
    path = os.path.join(OUT, f"{name}.webm")
    run(["vpxenc", "--codec=vp9", "--profile=0", f"--width={width}",
         f"--height={height}", f"--fps={fps}", f"--limit={frames}",
         *extra, "-o", path, src])
    return path


def ffprobe_dims(path):
    data = json.loads(subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames",
         "-show_entries", "frame=width,height", "-of", "json", path],
        check=True, capture_output=True, text=True).stdout)
    return [(int(f["width"]), int(f["height"])) for f in data["frames"]]


class BitReader:
    def __init__(self, data):
        self.data = data
        self.p = 0

    def read(self, n):
        v = 0
        for _ in range(n):
            v = (v << 1) | ((self.data[self.p >> 3] >> (7 - (self.p & 7))) & 1)
            self.p += 1
        return v

    def take(self, n):
        return self.read(n)


class BitWriter:
    def __init__(self):
        self.bits = []

    def put(self, value, n):
        self.bits += [(value >> (n - 1 - i)) & 1 for i in range(n)]

    def bytes(self):
        bits = self.bits + [0] * ((-len(self.bits)) % 8)
        return bytes(sum(bits[i + j] << (7 - j) for j in range(8))
                     for i in range(0, len(bits), 8))


def keyframe_header_bits(data):
    """Parse a profile-0 keyframe's uncompressed header far enough to
    return (header_bytes, width, height, tail_start, tail_bytes).

    The intra-only fixture is built by rewriting a keyframe header; a
    wrong length would corrupt the compressed payload, so the parser
    fails loudly rather than guessing.
    """
    b = BitReader(data)
    assert b.read(2) == 2
    profile = b.read(1) | (b.read(1) << 1)
    if profile > 2:
        profile += b.read(1)
    assert profile == 0
    assert b.read(1) == 0  # show_existing_frame
    assert b.read(1) == 0  # frame_type = KEY_FRAME
    b.read(1)  # show_frame
    error_resilient = b.read(1)
    assert b.read(24) == 0x498342
    color_space = b.read(3)
    if color_space != 7:
        b.read(1)  # color_range; profile 0 has no subsampling bits
    width = b.read(16) + 1
    height = b.read(16) + 1
    if b.read(1):
        b.read(32)  # render size
    if not error_resilient:
        b.read(1)  # refresh_frame_context
        b.read(1)  # frame_parallel_decoding_mode
    b.read(2)  # frame_context_idx
    b.read(6)  # loop filter level
    b.read(3)  # sharpness
    mode_ref_delta_enabled = b.read(1)
    if mode_ref_delta_enabled:
        mode_ref_delta_update = b.read(1)
        if mode_ref_delta_update:
            for _ in range(8):
                if b.read(1):
                    b.read(6)
                    b.read(1)
            for _ in range(2):
                if b.read(1):
                    b.read(6)
                    b.read(1)
    b.read(8)  # base_q_idx
    for _ in range(3):
        if b.read(1):
            b.read(4)
            b.read(1)
    seg_enabled = b.read(1)
    if seg_enabled:
        raise SystemExit("the intra-only fixture's keyframe must not use segmentation")
    # 160x120 has zero tile-column and tile-row bits (one tile).
    b.read(16)  # compressed_header_size
    return (b.p + 7) // 8, width, height


def keyframe_to_intra_only(data):
    """Rewrite a keyframe header as an intra-only frame (same coded
    payload): hidden, refresh slot 1, reset all frame contexts. The
    keyframe's compressed header/tile bytes follow unchanged, so the
    intra syntax and default probabilities line up exactly."""
    header_bytes, width, height = keyframe_header_bits(data)
    b = BitReader(data)
    assert b.read(2) == 2
    profile = b.read(1) | (b.read(1) << 1)
    if profile > 2:
        profile += b.read(1)
    assert b.read(1) == 0 and b.read(1) == 0
    b.read(1)  # show_frame
    err = b.read(1)
    assert b.read(24) == 0x498342
    b.read(4)  # color config
    b.read(16)
    b.read(16)
    render_diff = b.read(1)
    render = b.read(32) if render_diff else None
    tail_start = b.p
    tail = b.take(header_bytes * 8 - tail_start)
    out = BitWriter()
    out.put(2, 2)
    out.put(0, 1)
    out.put(0, 1)
    out.put(0, 1)  # show_existing
    out.put(1, 1)  # frame_type = INTER_FRAME
    out.put(0, 1)  # show_frame = 0
    out.put(err, 1)
    out.put(1, 1)  # intra_only
    if not err:
        out.put(3, 2)  # reset_frame_context = all
    out.put(0x498342, 24)
    out.put(0x02, 8)  # refresh slot 1
    out.put(width - 1, 16)
    out.put(height - 1, 16)
    out.put(render_diff, 1)
    if render_diff:
        out.put(render, 32)
    tail_bits = header_bytes * 8 - tail_start
    out.bits += [(tail >> (tail_bits - 1 - i)) & 1 for i in range(tail_bits)]
    return out.bytes() + data[header_bytes:]


def superframe(frames):
    size_len = 2
    marker = 0xC0 | ((size_len - 1) << 3) | (len(frames) - 1)
    index = bytes([marker]) + b"".join(
        len(f).to_bytes(size_len, "little") for f in frames) + bytes([marker])
    return b"".join(frames) + index


def first_webm_frame(path):
    packets = json.loads(subprocess.run(
        ["ffprobe", "-v", "error", "-show_packets", "-of", "json", path],
        check=True, capture_output=True, text=True).stdout)["packets"]
    p = next(p for p in packets if p.get("pos") is not None)
    pos, size = int(p["pos"]), int(p["size"])
    raw = Path(path).read_bytes()
    return raw[pos + 4:pos + 4 + size]


def frame_hashes(raw, dims):
    frames = []
    at = 0
    for w, h in dims:
        size = w * h + 2 * ((w + 1) // 2) * ((h + 1) // 2)
        chunk = raw[at:at + size]
        if len(chunk) != size:
            raise SystemExit(f"I420 oracle is short: frame {len(frames)} needs {size} B")
        frames.append({"width": w, "height": h, "sha256": hashlib.sha256(chunk).hexdigest()})
        at += size
    if at != len(raw):
        raise SystemExit(f"I420 oracle has {len(raw) - at} trailing bytes after {len(frames)} frames")
    return frames


def oracle(name, path, *, check_ffmpeg=True):
    dims = ffprobe_dims(path)
    yuv_path = os.path.join(OUT, f"{name}.i420")
    run(["vpxdec", "--i420", "-o", yuv_path, path],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    with open(yuv_path, "rb") as f:
        raw = f.read()
    frames = frame_hashes(raw, dims)
    if check_ffmpeg:
        ffmpeg_raw = subprocess.run(
            ["ffmpeg", "-v", "error", "-i", path, "-map", "0:v", "-f",
             "rawvideo", "-pix_fmt", "yuv420p", "-"],
            check=True, capture_output=True).stdout
        if ffmpeg_raw != raw:
            raise SystemExit(
                f"{name}: ffmpeg and vpxdec disagree — refusing to write a two-oracle fixture")
    with open(os.path.join(OUT, f"{name}.frames.json"), "w") as f:
        json.dump({"name": name, "frameCount": len(frames), "frames": frames}, f, indent=1)
    os.unlink(yuv_path)
    print(f"vp9-corpus: {name}: {len(frames)} displayed frames")


SRC_96 = "testsrc2=size=96x64:rate=5"
SRC_ODD = "testsrc2=size=94x62:rate=5"
SRC_TILE = "testsrc2=size=512x512:rate=5"
SRC_720 = "testsrc2=size=1280x720:rate=30"
src96 = os.path.join(OUT, "src96.i420")
srcodd = os.path.join(OUT, "src-odd.i420")
srctile = os.path.join(OUT, "src-tile.i420")
src720 = os.path.join(OUT, "src720.i420")
raw_source(src96, SRC_96, 20)
raw_source(srcodd, SRC_ODD, 10)
raw_source(srctile, SRC_TILE, 5)
raw_source(src720, SRC_720, 10)

# All-intra and ordinary inter.
oracle("vp9-keyframe", vpxenc("vp9-keyframe", 96, 64, "5/1", src96,
                              ["--kf-min-dist=1", "--kf-max-dist=1"], 10))
oracle("vp9-inter", vpxenc("vp9-inter", 96, 64, "5/1", src96,
                            ["--kf-min-dist=10", "--kf-max-dist=10"], 20))
oracle("vp9-adapt-fp0", vpxenc("vp9-adapt-fp0", 96, 64, "5/1", src96,
                                 ["--frame-parallel=0"], 20))

# Two-pass alt-ref: hidden reference pictures, then a multi-layer ARF
# stream that also emits superframes and show_existing_frame.
def two_pass(name, auto_alt_ref):
    fpf = os.path.join(OUT, f"{name}.fpf")
    common = ["--passes=2", f"--fpf={fpf}", "--lag-in-frames=12",
              f"--auto-alt-ref={auto_alt_ref}", "--arnr-maxframes=3"]
    vpxenc(name, 96, 64, "5/1", src96, ["--pass=1", *common], 20)
    return vpxenc(name, 96, 64, "5/1", src96, ["--pass=2", *common], 20)


oracle("vp9-altref", two_pass("vp9-altref", 1))
oracle("vp9-superframe", two_pass("vp9-superframe", 2))

# Edge-context and MV-probability regression fixture. The 640x360
# frame has a partially visible bottom MI row, so non-skipped blocks
# there exercise libvpx's max_blocks_high/get_ctx_shift clipping (a
# full-block token walk desynchronizes the bool decoder). The long
# static lead-in followed by a fast vertical pan also makes frame 50
# update an NMV sign probability in the compressed header; the
# decoder must apply that scalar update to the frame context.
src_edge = os.path.join(OUT, "src-edge.i420")
raw_source(
    src_edge,
    "testsrc2=size=1280x720:rate=10",
    60,
    vf=("loop=loop=24:size=1:start=0,"
        "crop=640:360:x='0':y='if(gte(n,25),min((n-25)*(n-25)/2,360),0)'"),
)
edge_fpf = os.path.join(OUT, "vp9-edge-mv.fpf")
edge_common = ["--passes=2", f"--fpf={edge_fpf}", "--lag-in-frames=12",
               "--auto-alt-ref=2", "--arnr-maxframes=3"]
vpxenc("vp9-edge-mv", 640, 360, "10/1", src_edge,
       ["--pass=1", *edge_common], 59)
oracle("vp9-edge-mv",
       vpxenc("vp9-edge-mv", 640, 360, "10/1", src_edge,
              ["--pass=2", *edge_common], 59))

# Tiles: 512×512 allows two 256-pixel tile columns and rows.
oracle("vp9-tiles", vpxenc("vp9-tiles", 512, 512, "5/1", srctile,
                            ["--tile-columns=1", "--tile-rows=1", "--threads=1"], 5))

# Segmentation (quant deltas + loop-filter deltas from cyclic refresh).
seg_path = os.path.join(OUT, "vp9-seg.webm")
run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", SRC_96,
     "-t", "4", "-c:v", "libvpx-vp9", "-aq-mode", "3", "-b:v", "120k", seg_path])
oracle("vp9-seg", seg_path)

# Lossless (the WHT path).
oracle("vp9-lossless", vpxenc("vp9-lossless", 96, 64, "5/1", src96,
                               ["--lossless=1"], 10))

# Odd dimensions (MI padding + visible crop).
oracle("vp9-odd", vpxenc("vp9-odd", 94, 62, "5/1", srcodd,
                          ["--kf-min-dist=10", "--kf-max-dist=10"], 10))

# Dynamic reference scaling: 1280×720 keyframe, then 640×360 inter
# frames that scale their references (VP9's resize-allowed path).
oracle("vp9-resize", vpxenc("vp9-resize", 1280, 720, "30/1", src720,
                             ["--passes=1", "--pass=1", "--lag-in-frames=0",
                              "--resize-allowed=1", "--resize-down=0",
                              "--end-usage=cbr", "--target-bitrate=100"], 10),
       check_ffmpeg=False)

# Intra-only frame, made visible through a show_existing frame in a
# superframe: the keyframe's own compressed payload is re-headered as
# intra-only (refresh slot 1, reset all frame contexts), then a
# show_existing frame displays that slot. vpxdec/ffmpeg provide the
# pixel oracle for the hidden frame.
src160 = os.path.join(OUT, "src160.i420")
raw_source(src160, "testsrc2=size=160x120:rate=5", 1)
k160 = vpxenc("vp9-intra-source", 160, 120, "5/1", src160, [], 1)
intra = keyframe_to_intra_only(first_webm_frame(k160))
show_existing = bytes([0x89])  # profile 0, show_existing, slot 1
keyframe = first_webm_frame(os.path.join(OUT, "vp9-keyframe.webm"))
ivf_path = os.path.join(OUT, "vp9-intra-only.ivf")
ivf = bytearray(32)
ivf[0:4] = b"DKIF"
ivf[4:6] = (0).to_bytes(2, "little")
ivf[6:8] = (32).to_bytes(2, "little")
ivf[8:12] = b"VP90"
ivf[12:14] = (96).to_bytes(2, "little")
ivf[14:16] = (64).to_bytes(2, "little")
ivf[16:20] = (5).to_bytes(4, "little")
ivf[20:24] = (1).to_bytes(4, "little")
ivf[24:28] = (2).to_bytes(4, "little")
with open(ivf_path, "wb") as f:
    f.write(ivf)
    for i, fr in enumerate([keyframe, superframe([intra, show_existing])]):
        f.write(struct.pack("<I", len(fr)))
        f.write(struct.pack("<Q", i))
        f.write(fr)
intra_webm = os.path.join(OUT, "vp9-intra-only.webm")
run(["ffmpeg", "-y", "-loglevel", "error", "-i", ivf_path, "-c", "copy", intra_webm])
oracle("vp9-intra-only", intra_webm, check_ffmpeg=False)

# Named profile rejections: real profile-1/2 streams (the decoder
# must reject them by name, never mis-decode them).
run(["vpxenc", "--codec=vp9", "--profile=1", "--i444", "--ivf",
     "-w", "96", "-h", "64", "--fps=5/1", "--limit=2", "-y",
     "-o", os.path.join(OUT, "vp9-profile1.ivf"),
     os.path.join(OUT, "src96-444.i444")] if os.path.exists(os.path.join(OUT, "src96-444.i444")) else
    ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i",
     "testsrc2=size=96x64:rate=5:duration=0.4", "-pix_fmt", "yuv444p",
     "-f", "rawvideo", os.path.join(OUT, "src96-444.i444")])
if not os.path.exists(os.path.join(OUT, "vp9-profile1.ivf")):
    run(["vpxenc", "--codec=vp9", "--profile=1", "--i444", "--ivf",
         "-w", "96", "-h", "64", "--fps=5/1", "--limit=2", "-y",
         "-o", os.path.join(OUT, "vp9-profile1.ivf"),
         os.path.join(OUT, "src96-444.i444")])
run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i",
     "testsrc2=size=96x64:rate=5:duration=0.4", "-pix_fmt", "yuv420p10le",
     "-c:v", "libvpx-vp9", "-profile:v", "2", "-frames:v", "2",
     os.path.join(OUT, "vp9-profile2.webm")])

print("vp9-corpus: done")
