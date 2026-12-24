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
    # The VP8 sample (stage A of the VP8 epic): the keyframes decode
    # through the same frame decoder the WebP lossy image uses; the
    # inter frames are the next stage (their strip rows open with the
    # named stage error).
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
    print("mkv samples done")


if __name__ == "__main__":
    main()
