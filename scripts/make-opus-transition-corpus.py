#!/usr/bin/env python3
"""Opus mode-transition packets with the reference libopus encoder.

The encoder is forced through CELT-only → hybrid → CELT-only →
SILK-only → CELT-only, which makes it emit BOTH redundancy directions
(the celt_to_silk bit at each transition). The packets are written in
a tiny length-prefixed container plus a reference PCM decode made by
libopus itself, so the app's packet decoder can be checked against the
reference for the transition fades. No Ogg wrapper: this corpus tests
the packet layer, not the container.

Requires the system libopus (ctypes); a missing library fails loudly.
"""
from pathlib import Path
import array
import ctypes
import ctypes.util
import math
import struct
import sys

OUT = Path(__file__).resolve().parent.parent / ".corpus" / "opus-transition-corpus"
RATE = 48000
CHANNELS = 2
FRAME = 960  # 20 ms

OPUS_APPLICATION_AUDIO = 2049
OPUS_SET_FORCE_MODE_REQUEST = 11002  # private libopus request
MODE_SILK_ONLY = 1000
MODE_HYBRID = 1001
MODE_CELT_ONLY = 1002


def main() -> None:
    name = ctypes.util.find_library("opus")
    if not name:
        raise SystemExit("libopus is required for the Opus transition corpus")
    lib = ctypes.CDLL(name)
    err = ctypes.c_int()
    lib.opus_encoder_create.argtypes = [
        ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int)
    ]
    lib.opus_encoder_create.restype = ctypes.c_void_p
    enc = lib.opus_encoder_create(RATE, CHANNELS, OPUS_APPLICATION_AUDIO, ctypes.byref(err))
    if err.value != 0 or not enc:
        raise SystemExit(f"opus_encoder_create failed: {err.value}")
    lib.opus_encoder_ctl.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.opus_encoder_ctl.restype = ctypes.c_int
    lib.opus_encode.argtypes = [
        ctypes.c_void_p, ctypes.POINTER(ctypes.c_int16), ctypes.c_int,
        ctypes.POINTER(ctypes.c_ubyte), ctypes.c_int32,
    ]
    lib.opus_encode.restype = ctypes.c_int32

    lib.opus_decoder_create.argtypes = [
        ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int)
    ]
    lib.opus_decoder_create.restype = ctypes.c_void_p
    dec = lib.opus_decoder_create(RATE, CHANNELS, ctypes.byref(err))
    if err.value != 0 or not dec:
        raise SystemExit(f"opus_decoder_create failed: {err.value}")
    lib.opus_decode.argtypes = [
        ctypes.c_void_p, ctypes.POINTER(ctypes.c_ubyte), ctypes.c_int32,
        ctypes.POINTER(ctypes.c_int16), ctypes.c_int, ctypes.c_int,
    ]
    lib.opus_decode.restype = ctypes.c_int32

    # A deterministic, non-silent stereo signal (different frequencies
    # per channel and a slow amplitude envelope) so every packet has
    # real coded content.
    pcm = array.array("h")
    for i in range(FRAME * 50):
        t = i / RATE
        env = 0.55 + 0.35 * math.sin(2 * math.pi * 0.7 * t)
        left = int(18000 * env * math.sin(2 * math.pi * 220 * t))
        right = int(18000 * env * math.sin(2 * math.pi * 330 * t + 0.4))
        pcm.append(left)
        pcm.append(right)

    modes = (
        [MODE_CELT_ONLY] * 10
        + [MODE_HYBRID] * 10
        + [MODE_CELT_ONLY] * 10
        + [MODE_SILK_ONLY] * 10
        + [MODE_CELT_ONLY] * 10
    )
    packets: list[bytes] = []
    packet_buf = (ctypes.c_ubyte * 4000)()
    pcm_buf = (ctypes.c_int16 * (FRAME * CHANNELS))()
    for frame_index, mode in enumerate(modes):
        if lib.opus_encoder_ctl(enc, OPUS_SET_FORCE_MODE_REQUEST, mode) != 0:
            raise SystemExit(f"OPUS_SET_FORCE_MODE({mode}) failed at frame {frame_index}")
        start = frame_index * FRAME * CHANNELS
        for i in range(FRAME * CHANNELS):
            pcm_buf[i] = pcm[start + i]
        n = lib.opus_encode(enc, pcm_buf, FRAME, packet_buf, len(packet_buf))
        if n < 0:
            raise SystemExit(f"opus_encode failed at frame {frame_index}: {n}")
        packets.append(bytes(packet_buf[:n]))

    # Reference decode with libopus itself (the same library the
    # project's instrumented oracle uses).
    out_pcm = array.array("h")
    out_buf = (ctypes.c_int16 * (5760 * CHANNELS))()
    for i, packet in enumerate(packets):
        buf = (ctypes.c_ubyte * len(packet)).from_buffer_copy(packet)
        n = lib.opus_decode(dec, buf, len(packet), out_buf, 5760, 0)
        if n < 0:
            raise SystemExit(f"opus_decode failed at packet {i}: {n}")
        out_pcm.extend(out_buf[: n * CHANNELS])

    OUT.mkdir(parents=True, exist_ok=True)
    with open(OUT / "packets.bin", "wb") as f:
        for packet in packets:
            f.write(struct.pack(">I", len(packet)))
            f.write(packet)
    with open(OUT / "reference.s16le", "wb") as f:
        f.write(out_pcm.tobytes())
    with open(OUT / "meta.txt", "w") as f:
        f.write(f"frames={len(packets)}\nsamples={len(out_pcm) // CHANNELS}\n")
    print("opus transition corpus done")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"opus transition corpus failed: {e}", file=sys.stderr)
        raise
