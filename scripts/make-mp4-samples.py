#!/usr/bin/env python3
"""Generates the MP4 built-in sample with the reference ffmpeg CLI —
deterministic (same input, same version). Files land in
.corpus/mp4-samples/.
"""
import os
import subprocess
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "mp4-samples")
os.makedirs(OUT, exist_ok=True)


def main():
    # A small baseline-profile video with a few frames and one I-frame —
    # the S1 container sample (the AVC decode arrives in later stages).
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=1",
            "-t", "4",
            "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p",
            "-qp", "22",
            f"{OUT}/mp4-sample.mp4",
        ],
        check=True,
    )

    # A high-profile CABAC video (the S5 sample: clicking its I-frame
    # walks the arithmetic decode — the same testsrc2 so the two are
    # visually comparable).
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=1",
            "-t", "4",
            "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
            "-crf", "22",
            f"{OUT}/mp4-cabac-sample.mp4",
        ],
        check=True,
    )
    # FLAC in MP4 (the fLaC sample entry: dfLa metadata + the sample
    # table's frames — the CodecPrivate gold for the container).
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=5",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
            "-t", "4",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "flac", "-sample_fmt", "s16",
            f"{OUT}/mp4-flac-sample.mp4",
        ],
        check=True,
    )
    print("mp4 samples done")


if __name__ == "__main__":
    main()
