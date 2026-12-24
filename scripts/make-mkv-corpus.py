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

print("mkv corpus written to", OUT)
