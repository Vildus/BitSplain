"""Generate the FLAC sample clips: WAVs by hand, encoded by the flac CLI."""
import os
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "flac-samples")
os.makedirs(OUT, exist_ok=True)

import math
import struct
import subprocess
import wave


def write_wav(path, rate, channels, bps, gen, seconds=0.6):
    n = int(rate * seconds)
    w = wave.open(path, "wb")
    w.setnchannels(channels)
    w.setsampwidth({8: 1, 16: 2, 24: 3, 32: 4}[bps])
    w.setframerate(rate)
    data = bytearray()
    for i in range(n):
        for c in range(channels):
            v = max(-(2 ** (bps - 1)), min(2 ** (bps - 1) - 1, int(gen(i, c))))
            if bps == 8:
                data += struct.pack("<b", v)
            elif bps == 16:
                data += struct.pack("<h", v)
            elif bps == 24:
                data += struct.pack("<i", v)[0:3]
            else:
                data += struct.pack("<i", v)
    w.writeframes(bytes(data))
    w.close()


RATE = 44100

# Music-like: a chord progression with a slow envelope (LPC heaven).
write_wav(
    os.path.join(OUT, "flac-chords.wav"),
    RATE,
    2,
    16,
    lambda i, c: 9000 * math.sin(2 * math.pi * (196 + (c * 2)) * i / RATE)
    + 5000 * math.sin(2 * math.pi * 293.66 * i / RATE)
    + 3000 * math.sin(2 * math.pi * 440 * i / RATE + c),
)

# A frequency sweep — prediction of smooth curves.
write_wav(
    os.path.join(OUT, "flac-sweep.wav"),
    RATE,
    1,
    16,
    lambda i, c: 12000 * math.sin(2 * math.pi * (100 + 600 * i / RATE) * i / RATE),
    seconds=0.5,
)

# Digital silence (constant subframes).
write_wav(os.path.join(OUT, "flac-silence.wav"), RATE, 2, 16, lambda i, c: 0, seconds=0.3)

# Noise (verbatim subframes).
write_wav(
    os.path.join(OUT, "flac-noise.wav"),
    RATE,
    1,
    16,
    lambda i, c: ((i * 1103515245 + 12345) >> 8) % 65536 - 32768,
    seconds=0.3,
)

for name in ["chords", "sweep", "silence", "noise"]:
    subprocess.run(
        ["flac", "-8", "--force", "--silent", "-o", f"{OUT}/flac-{name}.flac", f"{OUT}/flac-{name}.wav"],
        check=True,
    )
print("flac samples done")
