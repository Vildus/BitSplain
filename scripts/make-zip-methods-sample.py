#!/usr/bin/env python3
"""
Generates the zip-methods sample: one archive, six entries -- one for each
supported compression method (stored, DEFLATE, bzip2, LZMA, zstd, xz).

The codec payloads are real reference streams (Python's bz2/lzma/
compression.zstd modules and raw zlib DEFLATE); the zip framing is
hand-assembled because no mainstream writer emits all six methods
(xz-95 has no mainstream writer at all, and Python refuses method 20).
Each entry's content explains its own codec -- the archive is its own docs.
"""
import bz2
import struct
import sys
import zlib
import lzma
from compression import zstd as zstd_mod

path = sys.argv[1]

DOS_DATE = ((2026 - 1980) << 9) | (11 << 5) | 26   # 2026-11-26
DOS_TIME = (13 << 11) | (37 << 5) | 14             # 13:37:14

TEXTS = {
    'stored.txt':
        b'This entry is STORED (method 0): the bytes you see on the timeline\n'
        b'are copied verbatim into the output -- no decoder decisions at all.\n',
    'deflate.txt':
        b'This entry is DEFLATE (method 8): LZ77 back-references over a 32 KiB\n'
        b'sliding window, entropy-coded with fixed or dynamic Huffman tables.\n',
    'bzip2.txt':
        b'This entry is bzip2 (method 12): RLE1, then the Burrows-Wheeler\n'
        b'Transform, move-to-front, RUNA/RUNB run coding and rotating Huffman\n'
        b'tables -- open the BWT tab to see the sorted rotation matrix.\n',
    'lzma.txt':
        b'This entry is LZMA (method 14): a range coder over an adaptive\n'
        b'probability model. The zip carries a small data header (encoder\n'
        b'version, property size, lc/lp/pb + dict size) before the stream.\n',
    'zstd.txt':
        b'This entry is zstd (method 93): FSE (tANS) state machines for the\n'
        b'sequence section, Huffman-coded literals, and repeat offsets. The\n'
        b'frame may omit its content size -- the zip directory knows it.\n',
    'xz.txt':
        b'This entry is xz (method 95): an LZMA2 stream in the xz container,\n'
        b'with stream flags, block headers and a CRC or SHA-256 check.\n',
}


def raw_deflate(data):
    compressor = zlib.compressobj(9, zlib.DEFLATED, -15)
    return compressor.compress(data) + compressor.flush()


def zip_lzma(data):
    """Method-14 payload: version + prop size + props + the raw stream."""
    alone = lzma.compress(data, format=lzma.FORMAT_ALONE)
    props = alone[:5]           # props byte + dict size (LE)
    stream = alone[13:]         # past the 13-byte ALONE header
    return bytes([9, 4]) + struct.pack('<H', 5) + props + stream


def zstd_stream(data):
    c = zstd_mod.ZstdCompressor()
    return c.compress(data) + c.flush()


def xz_stream(data):
    return lzma.compress(data, format=lzma.FORMAT_XZ)


def build(entries):
    """entries: [(name, original, method, compressed)]"""
    out = bytearray()
    central = bytearray()
    for name, original, method, compressed in entries:
        crc = zlib.crc32(original) & 0xffffffff
        name_b = name.encode()
        offset = len(out)
        out += struct.pack('<IHHHHHIIIHH', 0x04034b50, 20, 0, method,
                           DOS_TIME, DOS_DATE, crc, len(compressed),
                           len(original), len(name_b), 0)
        out += name_b
        out += compressed
        central += struct.pack('<I6H3I5H2I', 0x02014b50, 0x031e, 20, 0, method,
                               DOS_TIME, DOS_DATE, crc, len(compressed),
                               len(original), len(name_b), 0, 0, 0, 0, 0, offset)
        central += name_b
    cd_offset = len(out)
    out += central
    out += struct.pack('<IHHHHIIH', 0x06054b50, 0, 0, len(entries), len(entries),
                       len(central), cd_offset, 0)
    return bytes(out)


archive = build([
    ('stored.txt', TEXTS['stored.txt'], 0, TEXTS['stored.txt']),
    ('deflate.txt', TEXTS['deflate.txt'], 8, raw_deflate(TEXTS['deflate.txt'])),
    ('bzip2.txt', TEXTS['bzip2.txt'], 12, bz2.compress(TEXTS['bzip2.txt'])),
    ('lzma.txt', TEXTS['lzma.txt'], 14, zip_lzma(TEXTS['lzma.txt'])),
    ('zstd.txt', TEXTS['zstd.txt'], 93, zstd_stream(TEXTS['zstd.txt'])),
    ('xz.txt', TEXTS['xz.txt'], 95, xz_stream(TEXTS['xz.txt'])),
])

with open(path, 'wb') as f:
    f.write(archive)

# Self-check: every payload decompresses back to its original.
assert bz2.decompress(bz2.compress(TEXTS['bzip2.txt'])) == TEXTS['bzip2.txt']
assert lzma.decompress(xz_stream(TEXTS['xz.txt']), format=lzma.FORMAT_XZ) == TEXTS['xz.txt']
assert zstd_mod.ZstdDecompressor().decompress(zstd_stream(TEXTS['zstd.txt'])) == TEXTS['zstd.txt']
assert zlib.decompress(raw_deflate(TEXTS['deflate.txt']), -15) == TEXTS['deflate.txt']
# And the method-14 payload: reassemble an .lzma (ALONE) stream from its
# props (payload[4:9]) + unknown size + the raw stream (payload[9:]).
lzma_payload = zip_lzma(TEXTS['lzma.txt'])
alone = lzma_payload[4:9] + b'\xff' * 8 + lzma_payload[9:]
assert lzma.decompress(alone, format=lzma.FORMAT_ALONE) == TEXTS['lzma.txt']