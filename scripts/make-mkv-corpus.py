#!/usr/bin/env python3
"""The Matroska corpus: ffmpeg-generated MKV/WebM fixtures with the
demuxer's packet list as the oracle. ffprobe's `-show_packets` dumps
EVERY demuxed frame with its stream, position, size, timestamps and
keyframe flag — the sample tables our EBML walk builds (block byte
ranges incl. laced frames, timestamps, keyframe bits) must match it
packet for packet, and the codec/track layout must match too.

ffmpeg (with libvpx-vp9 / libx264 / libopus) is required — a missing
tool fails loudly. Files land in .corpus/mkv-corpus/ (gitignored).
"""
import hashlib
import json
import os
import subprocess
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "mkv-corpus")
os.makedirs(OUT, exist_ok=True)

SRC = "testsrc2=size=96x64:rate=5"
AUDIO = "sine=frequency=440:sample_rate=48000"


def make(name: str, ext: str, video_args: list, with_audio: bool = True) -> None:
    path = f"{OUT}/{name}.{ext}"
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", SRC]
    if with_audio:
        cmd += ["-f", "lavfi", "-i", f"{AUDIO}:duration=4"]
    cmd += ["-t", "4"] + video_args
    if with_audio:
        cmd += ["-c:a", "libopus", "-b:a", "48k"]
    cmd += [path]
    subprocess.run(cmd, check=True)

    # THE ORACLE: every demuxed frame — stream, position, size, timestamps
    # (in each stream's time_base), the keyframe flag. Laced blocks appear
    # as one packet PER FRAME, each with its own pos/size, which is exactly
    # the granularity our frame ranges must match.
    dump = subprocess.run(
        ["ffprobe", "-v", "error", "-show_packets", "-of", "json", path],
        check=True, capture_output=True, text=True).stdout
    packets = json.loads(dump)["packets"]
    # Only the fields the comparison reads; keep them sorted as emitted.
    oracle = [
        {
            "stream": int(p["stream_index"]),
            "pos": int(p["pos"]),
            "size": int(p["size"]),
            "pts": p.get("pts"),
            "dts": p.get("dts"),
            "flags": p.get("flags", ""),
        }
        for p in packets
        if p.get("pos") is not None
    ]
    with open(f"{OUT}/{name}.packets.json", "w") as f:
        json.dump(oracle, f, indent=1)

    # The stream-layout oracle: codec names per stream.
    streams = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "stream=index,codec_name,codec_type",
         "-of", "csv=p=0", path],
        check=True, capture_output=True, text=True).stdout
    with open(f"{OUT}/{name}.streams.csv", "w") as f:
        f.write(streams)


# WebM: VP9 video + Opus audio — the stage-2 demo shape (the video
# track's chip honestly reads unsupported; the Opus track decodes).
make("webm-vp9-opus", "webm", ["-c:v", "libvpx-vp9", "-b:v", "120k"])

# MKV: AVC video + Opus audio — the CodecPrivate IS an avcC record;
# the frame peeks (I/P/B letters) and the sample opens exercise the
# mp4-model reuse end to end.
make("mkv-avc-opus", "mkv", ["-c:v", "libx264", "-preset", "ultrafast", "-x264-params", "keyint=10:bframes=2", "-pix_fmt", "yuv420p"])

# WebM: VP8 video + Opus audio — stage A of the VP8 epic: the
# keyframes decode (the WebP lossy decoder over the track's frame
# byte ranges), inter frames are the next stage. The PIXEL oracle is
# the reference decoder's own I420 output (ffmpeg's rawvideo and
# vpxdec agree byte for byte): one sha256 per frame, tight-packed
# Y plane then U then V, in DECODE order (VP8 never reorders).
vp8_name = "webm-vp8-opus"
make(vp8_name, "webm", ["-c:v", "libvpx", "-b:v", "120k"])
vp8_path = f"{OUT}/{vp8_name}.webm"
yuv = subprocess.run(
    ["ffmpeg", "-v", "error", "-i", vp8_path, "-map", "0:v",
     "-c:v", "rawvideo", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"],
    check=True, capture_output=True).stdout
dims = subprocess.run(
    ["ffprobe", "-v", "error", "-select_streams", "v:0",
     "-show_entries", "stream=width,height", "-of", "csv=p=0", vp8_path],
    check=True, capture_output=True, text=True).stdout.strip()
w, h = (int(x) for x in dims.split(","))
frame_bytes = w * h + 2 * (w // 2) * (h // 2)
assert len(yuv) % frame_bytes == 0, f"the I420 dump is not a whole number of {w}x{h} frames"
hashes = []
for i in range(len(yuv) // frame_bytes):
    frame = yuv[i * frame_bytes:(i + 1) * frame_bytes]
    hashes.append(hashlib.sha256(frame).hexdigest())
with open(f"{OUT}/{vp8_name}.i420.json", "w") as f:
    json.dump({"width": w, "height": h, "frameSha256": hashes}, f, indent=1)

# MKV: VP8 video + FLAC audio — stage 3's FLAC scope: the CodecPrivate
# IS the FLAC metadata blocks, the frames are the track's block bytes;
# the decoded PCM must match the reference decoder's own output.
flac_name = "mkv-vp8-flac"
flac_path = f"{OUT}/{flac_name}.mkv"
subprocess.run(
    ["ffmpeg", "-y", "-loglevel", "error",
     "-f", "lavfi", "-i", SRC,
     "-f", "lavfi", "-i", f"{AUDIO}:duration=4",
     "-t", "4",
     "-c:v", "libvpx", "-b:v", "120k",
     "-c:a", "flac", "-sample_fmt", "s16",
     flac_path],
    check=True)
dump = subprocess.run(
    ["ffprobe", "-v", "error", "-show_packets", "-of", "json", flac_path],
    check=True, capture_output=True, text=True).stdout
packets = json.loads(dump)["packets"]
oracle = [
    {"stream": int(p["stream_index"]), "pos": int(p["pos"]), "size": int(p["size"]),
     "pts": p.get("pts"), "dts": p.get("dts"), "flags": p.get("flags", "")}
    for p in packets
    if p.get("pos") is not None
]
with open(f"{OUT}/{flac_name}.packets.json", "w") as f:
    json.dump(oracle, f, indent=1)
streams = subprocess.run(
    ["ffprobe", "-v", "error", "-show_entries", "stream=index,codec_name,codec_type",
     "-of", "csv=p=0", flac_path],
    check=True, capture_output=True, text=True).stdout
with open(f"{OUT}/{flac_name}.streams.csv", "w") as f:
    f.write(streams)
# The PCM oracle: the reference decoder's interleaved signed-LE PCM
# for the whole audio stream — the scope's concatenated segments must
# match it byte for byte.
pcm = subprocess.run(
    ["ffmpeg", "-v", "error", "-i", flac_path, "-map", "0:a",
     "-f", "s16le", "-"],
    check=True, capture_output=True).stdout
with open(f"{OUT}/{flac_name}.pcm", "wb") as f:
    f.write(pcm)

# MKV: two video tracks (AVC + VP9) + Opus — the track-first sidebar's
# multi-track shape: two selectable video tracks, distinct sample tables.
subprocess.run(
    ["ffmpeg", "-y", "-loglevel", "error",
     "-f", "lavfi", "-i", SRC, "-f", "lavfi", "-i", SRC,
     "-f", "lavfi", "-i", f"{AUDIO}:duration=4",
     "-t", "4",
     "-map", "0:v", "-c:v:0", "libx264", "-preset:v:0", "ultrafast", "-pix_fmt:0", "yuv420p",
     "-map", "1:v", "-c:v:1", "libvpx-vp9", "-b:v:1", "120k",
     "-map", "2:a", "-c:a", "libopus", "-b:a", "48k",
     f"{OUT}/mkv-two-video.mkv"],
    check=True)
dump = subprocess.run(
    ["ffprobe", "-v", "error", "-show_packets", "-of", "json", f"{OUT}/mkv-two-video.mkv"],
    check=True, capture_output=True, text=True).stdout
packets = json.loads(dump)["packets"]
oracle = [
    {"stream": int(p["stream_index"]), "pos": int(p["pos"]), "size": int(p["size"]),
     "pts": p.get("pts"), "dts": p.get("dts"), "flags": p.get("flags", "")}
    for p in packets
    if p.get("pos") is not None
]
with open(f"{OUT}/mkv-two-video.packets.json", "w") as f:
    json.dump(oracle, f, indent=1)
streams = subprocess.run(
    ["ffprobe", "-v", "error", "-show_entries", "stream=index,codec_name,codec_type",
     "-of", "csv=p=0", f"{OUT}/mkv-two-video.mkv"],
    check=True, capture_output=True, text=True).stdout
with open(f"{OUT}/mkv-two-video.streams.csv", "w") as f:
    f.write(streams)

# MP4: AVC video + FLAC audio (the `fLaC` sample entry: dfLa metadata +
# the sample table's frames — the same CodecPrivate gold as MKV).
mp4_flac = "mp4-avc-flac"
mp4_path = f"{OUT}/{mp4_flac}.mp4"
subprocess.run(
    ["ffmpeg", "-y", "-loglevel", "error",
     "-f", "lavfi", "-i", SRC,
     "-f", "lavfi", "-i", f"{AUDIO}:duration=4",
     "-t", "4",
     "-c:v", "libx264", "-pix_fmt", "yuv420p",
     "-c:a", "flac", "-sample_fmt", "s16",
     mp4_path],
    check=True)
dump = subprocess.run(
    ["ffprobe", "-v", "error", "-show_packets", "-of", "json", mp4_path],
    check=True, capture_output=True, text=True).stdout
packets = json.loads(dump)["packets"]
oracle = [
    {"stream": int(p["stream_index"]), "pos": int(p["pos"]), "size": int(p["size"]),
     "pts": p.get("pts"), "dts": p.get("dts"), "flags": p.get("flags", "")}
    for p in packets
    if p.get("pos") is not None
]
with open(f"{OUT}/{mp4_flac}.packets.json", "w") as f:
    json.dump(oracle, f, indent=1)
streams = subprocess.run(
    ["ffprobe", "-v", "error", "-show_entries", "stream=index,codec_name,codec_type",
     "-of", "csv=p=0", mp4_path],
    check=True, capture_output=True, text=True).stdout
with open(f"{OUT}/{mp4_flac}.streams.csv", "w") as f:
    f.write(streams)
pcm = subprocess.run(
    ["ffmpeg", "-v", "error", "-i", mp4_path, "-map", "0:a",
     "-f", "s16le", "-"],
    check=True, capture_output=True).stdout
with open(f"{OUT}/{mp4_flac}.pcm", "wb") as f:
    f.write(pcm)

print("mkv corpus written to", OUT)
