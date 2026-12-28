#!/usr/bin/env python3
"""Generates the WebM built-in sample with the reference ffmpeg CLI —
deterministic (same input, same version). Files land in
.corpus/mkv-samples/.

The sample is the container revolution's WebM shape: a VP9 video
track (its chip honestly reads unsupported) beside an Opus audio
track whose CodecPrivate is an OpusHead — the Audio tab walks its
packets through the same decoder a direct .opus file uses.
"""
import os
import subprocess
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "mkv-samples")
os.makedirs(OUT, exist_ok=True)


def main():
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=5",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
            "-t", "4",
            "-c:v", "libvpx-vp9", "-b:v", "120k",
            "-c:a", "libopus", "-b:a", "48k",
            f"{OUT}/webm-sample.webm",
        ],
        check=True,
    )
    # The VP8 sample: keyframes and inter frames decode (stage B).
    # through the same frame decoder the WebP lossy image uses; the
    # inter frames decode against the threaded stream state.
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=5",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
            "-t", "4",
            "-c:v", "libvpx", "-b:v", "120k",
            "-c:a", "libopus", "-b:a", "48k",
            f"{OUT}/webm-vp8-sample.webm",
        ],
        check=True,
    )
    # The Vorbis-in-MKV sample: CodecPrivate carries the three Xiph-
    # laced header packets, and the blocks are the native packets.
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=5",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
            "-t", "4",
            "-c:v", "libvpx", "-b:v", "120k",
            "-c:a", "libvorbis", "-q:a", "3",
            f"{OUT}/mkv-vorbis-sample.mkv",
        ],
        check=True,
    )
    # The AVC-in-MKV sample (the container revolution's AVC story:
    # the mp4 machinery serves the Matroska track; the codes tab and
    # the player ride along). Default libx264 = CABAC.
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=5",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
            "-t", "4",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-x264-params", "keyint=15:bframes=2",
            "-c:a", "libopus", "-b:a", "48k",
            f"{OUT}/mkv-avc-sample.mkv",
        ],
        check=True,
    )
    # The FLAC-in-MKV sample: the CodecPrivate IS the FLAC metadata
    # blocks — the Audio tab decodes the reconstructed native stream.
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=5",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
            "-t", "4",
            "-c:v", "libvpx", "-b:v", "120k",
            "-c:a", "flac", "-sample_fmt", "s16",
            f"{OUT}/mkv-flac-sample.mkv",
        ],
        check=True,
    )
    print("mkv samples done")


if __name__ == "__main__":
    main()
