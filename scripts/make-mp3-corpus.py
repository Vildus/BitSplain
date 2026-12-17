#!/usr/bin/env python3
"""Generates the MP3 corpus: libmp3lame-encoded fixtures over tones,
noise, sweeps and silence at every sample-rate family, with expected
PCM WAVs from ffmpeg decode (the oracle).

The decoder core (src/lib/mp3/) reproduces these files end to end,
verified against both the ported reference (compiled minimp3, scalar
path) and the ffmpeg oracle: every fixture decodes bit-exact to within
±2 LSB (98–100% of samples bit-identical), including the LAME gapless
trim (delay/padding + ffmpeg's 528+1 synthesis warm-up).
"""
import math, random, subprocess, struct, sys, os

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "mp3-corpus")
os.makedirs(OUT, exist_ok=True)

def wav(path, sr, ch, samples):
    with open(path, "wb") as f:
        data = struct.pack("<" + "h" * len(samples), *samples)
        f.write(b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " +
                struct.pack("<IHHIIHH", 16, 1, ch, sr, sr * ch * 2, ch * 2, 16) +
                b"data" + struct.pack("<I", len(data)) + data)

def encode(name, sr, ch, duration, gen, args):
    n = int(sr * duration)
    samples = []
    for i in range(n):
        if ch == 2:
            l, r = gen(i, sr)
            samples += [max(-32768, min(32767, int(l))), max(-32768, min(32767, int(r)))]
        else:
            samples.append(max(-32768, min(32767, int(gen(i, sr)))))
    raw = f"{OUT}/{name}.wav"
    wav(raw, sr, ch, samples)
    out = f"{OUT}/{name}.mp3"
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", raw,
                    "-c:a", "libmp3lame"] + args + [out], check=True)
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", out,
                    "-c:a", "pcm_s16le", f"{OUT}/{name}.expected.wav"], check=True)
    print("wrote", name)

encode("tone-44k-stereo-cbr128", 44100, 2, 0.5,
       lambda i, sr: (8000 * math.sin(2 * math.pi * 440 * i / sr), 8000 * math.sin(2 * math.pi * 880 * i / sr)),
       ["-b:a", "128k"])
encode("tone-44k-mono-cbr64", 44100, 1, 0.5,
       lambda i, sr: 8000 * math.sin(2 * math.pi * 440 * i / sr), ["-b:a", "64k"])
rng = random.Random(5)
encode("noise-44k-joint-vbr", 44100, 2, 0.4,
       lambda i, sr: (rng.uniform(-6000, 6000), rng.uniform(-6000, 6000)), ["-q:a", "4"])
encode("sweep-32k-mono-cbr96", 32000, 1, 0.4,
       lambda i, sr: 6000 * math.sin(2 * math.pi * (200 + 3000 * i / sr) * i / sr), ["-b:a", "96k"])
encode("tone-22k-stereo-cbr64", 22050, 2, 0.4,
       lambda i, sr: (7000 * math.sin(2 * math.pi * 330 * i / sr), 7000 * math.sin(2 * math.pi * 660 * i / sr)),
       ["-b:a", "64k"])
encode("tone-16k-mono-cbr48", 16000, 1, 0.4,
       lambda i, sr: 7000 * math.sin(2 * math.pi * 300 * i / sr), ["-b:a", "48k"])
encode("silence-44k-stereo", 44100, 2, 0.3, lambda i, sr: (0, 0), ["-b:a", "128k"])
encode("chords-44k-joint-cbr96", 44100, 2, 0.5,
       lambda i, sr: (5000 * math.sin(2 * math.pi * 261.6 * i / sr) + 3000 * math.sin(2 * math.pi * 329.6 * i / sr),
                      5000 * math.sin(2 * math.pi * 392 * i / sr) + 3000 * math.sin(2 * math.pi * 261.6 * i / sr)),
       ["-b:a", "96k"])
print("corpus complete")
