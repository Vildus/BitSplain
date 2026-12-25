#!/usr/bin/env python3
"""MP3-in-MP4 and MP3-in-MKV fixtures (the container revolution's
MP3 scope). One native MP3 is muxed into both containers with stream
copy, so the container's frames must reconstruct the SAME byte stream
the native decoder reads — including the bit reservoir's backward
references into earlier frames. ffmpeg with libmp3lame is required;
a missing encoder fails loudly (no silent skips).
"""
from pathlib import Path
import shutil
import subprocess
import sys

OUT = Path(__file__).resolve().parent.parent / ".corpus" / "audio-container-corpus"


def run(args: list[str]) -> None:
    subprocess.run(args, check=True)


def main() -> None:
    if shutil.which("ffmpeg") is None:
        raise SystemExit("ffmpeg is required for the audio-container corpus")
    OUT.mkdir(parents=True, exist_ok=True)
    source = OUT / "source.mp3"
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
        "-c:a", "libmp3lame", "-b:a", "128k",
        "-y", str(source),
    ])
    for name, fmt in (("mp3-in.mp4", "mp4"), ("mp3-in.mkv", "matroska")):
        run([
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-i", str(source), "-c", "copy", "-f", fmt,
            "-y", str(OUT / name),
        ])
    # Opus in MP4: the dOps box carries the OpusHead fields (big-
    # endian, no magic) — the adapter must reconstruct the head.
    opus = OUT / "source.opus"
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
        "-c:a", "libopus", "-b:a", "64k",
        "-y", str(opus),
    ])
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-i", str(opus), "-c", "copy", "-f", "mp4",
        "-y", str(OUT / "opus-in.mp4"),
    ])
    print("audio-container corpus done")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as e:
        sys.exit(e.returncode)
