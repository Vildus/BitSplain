#!/usr/bin/env python3
"""AAC-LC oracle corpus. Deterministic WAVs are encoded with ffmpeg's
native AAC encoder and FAAC (which can force short blocks, joint-stereo
modes, PNS and TNS), then every file is decoded by ffmpeg to raw s16le
PCM as the oracle. The decoder must match the syntax and stay within the
project's lossy-codec PCM tolerance.

Tools are required; a missing encoder/decoder fails loudly (no silent
skips). Output: .corpus/aac-corpus/.
"""
from pathlib import Path
import math
import shutil
import struct
import subprocess
import sys

OUT = Path(__file__).resolve().parent.parent / ".corpus" / "aac-corpus"


def run(args: list[str]) -> None:
    subprocess.run(args, check=True)


def write_wav(path: Path, rate: int, channels: int, samples: list[list[int]]) -> None:
    frames = len(samples)
    data = bytearray()
    for frame in samples:
        for c in range(channels):
            v = max(-32768, min(32767, int(round(frame[c]))))
            data += struct.pack("<h", v)
    header = bytearray()
    header += b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVE"
    header += b"fmt " + struct.pack("<IHHIIHH", 16, 1, channels, rate, rate * channels * 2, channels * 2, 16)
    header += b"data" + struct.pack("<I", len(data))
    path.write_bytes(header + data)


def tone(rate: int, seconds: float, freqs: list[float], gain: float = 7000.0) -> list[list[int]]:
    n = int(rate * seconds)
    out: list[list[int]] = []
    for i in range(n):
        frame = []
        for c, hz in enumerate(freqs):
            # A little second harmonic keeps the spectrum from being a
            # single trivial line while staying deterministic.
            v = gain * (math.sin(2 * math.pi * hz * i / rate) + 0.25 * math.sin(2 * math.pi * hz * 2 * i / rate))
            frame.append(v)
        out.append(frame)
    return out


def chirp(rate: int, seconds: float, channels: int) -> list[list[int]]:
    # A rising chirp that restarts every 100 ms: strong tonal content
    # with sharp onsets — the shape TNS filters are designed for.
    n = int(rate * seconds)
    out: list[list[int]] = []
    for i in range(n):
        phase = (i % (rate // 10)) / rate
        v = 12000 * math.sin(2 * math.pi * (200 + 8000 * phase) * i / rate)
        out.append([v] * channels)
    return out


def noise(rate: int, seconds: float, channels: int, seed: int = 1) -> list[list[int]]:
    n = int(rate * seconds)
    out: list[list[int]] = []
    state = seed
    for i in range(n):
        frame = []
        for c in range(channels):
            state = (1664525 * state + 1013904223) & 0xFFFFFFFF
            # A transient every 4096 samples plus low-level noise: enough
            # to trigger short windows, PNS and TNS decisions.
            v = ((state / 0xFFFFFFFF) * 2 - 1) * (6500 if (i % 4096) < 128 else 700)
            frame.append(v)
        out.append(frame)
    return out


def encode_ffmpeg(src: Path, dst: Path, bitrate: str, extra: list[str] | None = None) -> None:
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(src), "-c:a", "aac", "-b:a", bitrate,
        *(extra or []), str(dst),
    ])


def encode_faac(src: Path, dst: Path, extra: list[str]) -> None:
    run(["faac", *extra, "-o", str(dst), str(src)])


def oracle(src: Path, name: str) -> None:
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(src), "-f", "s16le", "-acodec", "pcm_s16le",
        str(OUT / f"{name}.pcm"),
    ])


def main() -> None:
    for tool in ("ffmpeg", "faac"):
        if shutil.which(tool) is None:
            raise SystemExit(f"{tool} is required for the AAC corpus")
    OUT.mkdir(parents=True, exist_ok=True)

    mono = OUT / "tone-mono.wav"
    stereo = OUT / "tone-stereo.wav"
    noisy = OUT / "noise-stereo.wav"
    surround = OUT / "surround-5_1.wav"
    surround3 = OUT / "surround-3_0.wav"
    surround4 = OUT / "surround-4_0.wav"
    surround5 = OUT / "surround-5_0.wav"
    surround71 = OUT / "surround-7_1.wav"
    chirp_wav = OUT / "chirp-tns.wav"
    write_wav(mono, 44100, 1, tone(44100, 0.5, [440]))
    write_wav(stereo, 48000, 2, tone(48000, 0.5, [440, 660], 6500))
    write_wav(noisy, 48000, 2, noise(48000, 0.5, 2))
    write_wav(surround, 48000, 6, tone(48000, 0.5, [220, 330, 440, 110, 550, 660], 5000))
    write_wav(surround3, 48000, 3, tone(48000, 0.35, [220, 330, 440], 5000))
    write_wav(surround4, 48000, 4, tone(48000, 0.35, [220, 330, 440, 550], 5000))
    write_wav(surround5, 48000, 5, tone(48000, 0.35, [220, 330, 440, 550, 660], 5000))
    write_wav(surround71, 48000, 8, tone(48000, 0.35, [220, 330, 440, 110, 550, 660, 770, 880], 4500))
    write_wav(chirp_wav, 48000, 1, chirp(48000, 0.5, 1))

    fixtures: list[tuple[str, Path]] = []
    encode_ffmpeg(mono, OUT / "tone-mono.aac", "96k")
    fixtures.append(("tone-mono", OUT / "tone-mono.aac"))
    encode_ffmpeg(stereo, OUT / "tone-stereo.aac", "128k")
    fixtures.append(("tone-stereo", OUT / "tone-stereo.aac"))
    encode_ffmpeg(stereo, OUT / "tone-stereo-48k.aac", "192k", ["-ar", "48000"])
    fixtures.append(("tone-stereo-48k", OUT / "tone-stereo-48k.aac"))
    encode_ffmpeg(surround, OUT / "surround-5_1.aac", "256k")
    fixtures.append(("surround-5_1", OUT / "surround-5_1.aac"))
    encode_ffmpeg(surround3, OUT / "surround-3_0.aac", "192k", ["-channel_layout", "3.0"])
    fixtures.append(("surround-3_0", OUT / "surround-3_0.aac"))
    encode_ffmpeg(surround4, OUT / "surround-4_0.aac", "192k", ["-channel_layout", "4.0"])
    fixtures.append(("surround-4_0", OUT / "surround-4_0.aac"))
    encode_ffmpeg(surround5, OUT / "surround-5_0.aac", "256k", ["-channel_layout", "5.0"])
    fixtures.append(("surround-5_0", OUT / "surround-5_0.aac"))

    # FAAC exposes the tool switches needed to force each AAC-LC feature
    # through the decoder (ffmpeg's native encoder chooses them itself).
    encode_faac(noisy, OUT / "short-forced.aac", ["--shortctl", "2", "--joint", "0", "--no-tns", "--pns", "0", "-b", "96"])
    fixtures.append(("short-forced", OUT / "short-forced.aac"))
    encode_faac(stereo, OUT / "ms-stereo.aac", ["--joint", "1", "--no-tns", "--pns", "0", "-b", "128"])
    fixtures.append(("ms-stereo", OUT / "ms-stereo.aac"))
    encode_faac(stereo, OUT / "is-stereo.aac", ["--joint", "2", "--no-tns", "--pns", "0", "-b", "96"])
    fixtures.append(("is-stereo", OUT / "is-stereo.aac"))
    encode_faac(noisy, OUT / "pns-stereo.aac", ["--joint", "0", "--no-tns", "--pns", "10", "-b", "96"])
    fixtures.append(("pns-stereo", OUT / "pns-stereo.aac"))
    encode_faac(noisy, OUT / "tns-stereo.aac", ["--joint", "0", "--tns", "--pns", "0", "-b", "96"])
    fixtures.append(("tns-stereo", OUT / "tns-stereo.aac"))
    encode_faac(chirp_wav, OUT / "chirp-tns.aac", ["--joint", "0", "--tns", "--pns", "0", "-b", "96"])
    fixtures.append(("chirp-tns", OUT / "chirp-tns.aac"))
    encode_faac(mono, OUT / "he-aac.aac", ["--object-type", "he-aac-v1", "-b", "64"])
    fixtures.append(("he-aac", OUT / "he-aac.aac"))

    for name, path in fixtures:
        oracle(path, name)

    # 7.1 is a valid AAC channel configuration, but ffmpeg's ADTS muxer
    # refuses channelConfiguration > 7's sibling layouts; MP4 carries it.
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(surround71),
         "-channel_layout", "7.1", "-c:a", "aac", "-b:a", "384k", str(OUT / "surround-7_1.mp4")])
    oracle(OUT / "surround-7_1.mp4", "surround-7_1-mp4")
    # Container scopes: the same AAC access units in MP4 and Matroska.
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(OUT / "tone-stereo.aac"),
         "-c", "copy", str(OUT / "tone-stereo.mp4")])
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(OUT / "tone-stereo.aac"),
         "-c", "copy", str(OUT / "tone-stereo.mkv")])
    # The container oracles: the same access units after each muxer's
    # timing/edit handling.
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(OUT / "tone-stereo.mp4"),
         "-f", "s16le", "-acodec", "pcm_s16le", str(OUT / "tone-stereo-mp4.pcm")])
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(OUT / "tone-stereo.mkv"),
         "-f", "s16le", "-acodec", "pcm_s16le", str(OUT / "tone-stereo-mkv.pcm")])
    print(f"aac corpus done: {len(fixtures)} elementary streams + MP4/MKV")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as e:
        sys.exit(e.returncode)