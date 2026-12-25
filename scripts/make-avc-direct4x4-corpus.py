#!/usr/bin/env python3
"""A temporal-direct B fixture with direct_8x8_inference_flag = 0.

x264 always writes direct_8x8_inference_flag = 1, so the fixture starts
from a Main-profile temporal-direct encode, flips that one SPS bit in
the RBSP (re-escaping emulation-prevention bytes), and muxes the
patched Annex B stream into MP4. ffmpeg decodes the patched stream as
the oracle; the app must match it with per-4x4 direct derivation.

The SPS patch is bit-exact and self-checking: it parses to the flag,
asserts the source value is 1, and verifies the flag is 0 in the muxed
file's avcC through the app's own tests.
"""
from pathlib import Path
import shutil
import subprocess
import sys

OUT = Path(__file__).resolve().parent.parent / ".corpus" / "avc-direct4x4-corpus"


def run(args: list[str]) -> None:
    subprocess.run(args, check=True)


class Bits:
    def __init__(self, data: bytes):
        self.bits = [(b >> (7 - i)) & 1 for b in data for i in range(8)]
        self.at = 0

    def u(self, n: int) -> int:
        v = 0
        for _ in range(n):
            v = (v << 1) | self.bits[self.at]
            self.at += 1
        return v

    def ue(self) -> int:
        zeros = 0
        while self.bits[self.at] == 0:
            zeros += 1
            self.at += 1
        self.at += 1
        return (1 << zeros) - 1 + (self.u(zeros) if zeros else 0)

    def se(self) -> int:
        v = self.ue()
        return -(v // 2) if v % 2 == 0 else (v + 1) // 2


def unescape_rbsp(data: bytes) -> bytes:
    out = bytearray()
    i = 0
    while i < len(data):
        if i + 2 < len(data) and data[i] == 0 and data[i + 1] == 0 and data[i + 2] == 3:
            out.extend((0, 0))
            i += 3
        else:
            out.append(data[i])
            i += 1
    return bytes(out)


def escape_rbsp(data: bytes) -> bytes:
    out = bytearray()
    zeros = 0
    for b in data:
        if zeros >= 2 and b <= 3:
            out.append(3)
            zeros = 0
        out.append(b)
        zeros = zeros + 1 if b == 0 else 0
    return bytes(out)


def skip_scaling_list(bits: Bits, size: int) -> None:
    last = 8
    for _ in range(size):
        if last != 0:
            delta = bits.se()
            last = (last + delta + 256) % 256


def direct_flag_bit_index(rbsp: bytes) -> int:
    """Bit position of direct_8x8_inference_flag in the SPS RBSP."""
    b = Bits(rbsp)
    profile = b.u(8)
    b.u(8)  # constraint flags
    b.u(8)  # level_idc
    b.ue()  # seq_parameter_set_id
    if profile in {100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135}:
        chroma = b.ue()
        if chroma == 3:
            b.u(1)  # separate_colour_plane_flag
        b.ue()  # bit_depth_luma_minus8
        b.ue()  # bit_depth_chroma_minus8
        b.u(1)  # qpprime_y_zero_transform_bypass_flag
        scaling = b.u(1)
        if scaling:
            for i in range(12 if chroma == 3 else 8):
                if b.u(1):
                    skip_scaling_list(b, 16 if i < 6 else 64)
    b.ue()  # log2_max_frame_num_minus4
    poc_type = b.ue()
    if poc_type == 0:
        b.ue()  # log2_max_pic_order_cnt_lsb_minus4
    elif poc_type == 1:
        b.u(1)
        b.se()
        b.se()
        for _ in range(b.ue()):
            b.se()
    b.ue()  # max_num_ref_frames
    b.u(1)  # gaps_in_frame_num_value_allowed_flag
    b.ue()  # pic_width_in_mbs_minus1
    b.ue()  # pic_height_in_map_units_minus1
    frame_mbs_only = b.u(1)
    if not frame_mbs_only:
        b.u(1)  # mb_adaptive_frame_field_flag
    return b.at  # direct_8x8_inference_flag's bit index


def split_annexb(data: bytes) -> list[tuple[bytes, bytes]]:
    """(start code, NAL payload) pairs."""
    starts = []
    i = 0
    while i + 2 < len(data):
        if data[i] == 0 and data[i + 1] == 0 and data[i + 2] == 1:
            starts.append(i)
            i += 3
        else:
            i += 1
    out = []
    for n, at in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(data)
        nal = data[at + 3:end]
        # A 4-byte start code leaves one leading zero in the payload;
        # trim it and use the 4-byte form on rebuild.
        if nal.endswith(b"\x00"):
            nal = nal[:-1]
        out.append((b"\x00\x00\x00\x01", nal))
    return out


def patch_sps_nal(nal: bytes) -> bytes:
    """Flip direct_8x8_inference_flag in one SPS NAL, requiring the
    escaped RBSP length to stay unchanged (an in-place MP4 patch)."""
    rbsp = unescape_rbsp(nal[1:])
    bit_at = direct_flag_bit_index(rbsp)
    bits = [(b >> (7 - i)) & 1 for b in rbsp for i in range(8)]
    if bits[bit_at] != 1:
        raise SystemExit("the source SPS does not carry direct_8x8_inference_flag = 1")
    bits[bit_at] = 0
    out = bytearray()
    for i in range(0, len(bits), 8):
        v = 0
        for bit in bits[i:i + 8]:
            v = (v << 1) | bit
        out.append(v)
    escaped = escape_rbsp(bytes(out))
    if len(escaped) != len(nal) - 1:
        raise SystemExit(
            "the patched SPS changes length (escaping) — regenerate with a "
            "different source/CRF or rebuild the MP4 box offsets"
        )
    return bytes([nal[0]]) + escaped


def main() -> None:
    if shutil.which("ffmpeg") is None:
        raise SystemExit("ffmpeg is required for the AVC direct-4x4 corpus")
    OUT.mkdir(parents=True, exist_ok=True)
    mp4 = OUT / "direct4x4.mp4"
    # Generate the MP4 directly (raw Annex B muxing loses frames with
    # B-pyramid timing); the container stays untouched, only the avcC
    # SPS bit changes.
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=15",
        "-frames:v", "12", "-c:v", "libx264", "-profile:v", "main",
        "-pix_fmt", "yuv420p", "-crf", "22", "-bf", "3",
        "-x264-params", "cabac=0:direct=temporal:keyint=6:min-keyint=6:scenecut=0",
        "-y", str(mp4),
    ])
    data = bytearray(mp4.read_bytes())
    avcc = data.find(b"avcC")
    if avcc < 0:
        raise SystemExit("no avcC box in the generated MP4")
    p = avcc + 4
    num_sps = data[p + 5] & 0x1f
    if num_sps < 1:
        raise SystemExit("the avcC carries no SPS")
    q = p + 6
    for _ in range(num_sps):
        length = (data[q] << 8) | data[q + 1]
        nal = bytes(data[q + 2:q + 2 + length])
        patched = patch_sps_nal(nal)
        data[q + 2:q + 2 + length] = patched
        q += 2 + length
    mp4.write_bytes(data)
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-i", str(mp4),
        "-f", "rawvideo", "-pix_fmt", "yuv420p",
        "-y", str(OUT / "direct4x4.yuv"),
    ])
    print("avc direct-4x4 corpus done")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as e:
        sys.exit(e.returncode)
