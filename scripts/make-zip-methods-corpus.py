#!/usr/bin/env python3
"""
Oracle fixtures for ZIP entries compressed with bzip2 (12), LZMA (14),
zstd (93, plus the deprecated 20) and xz (95).

Everything Python can write (bzip2/LZMA/zstd-93) is written by Python's
zipfile — the reference implementation; every fixture is verified by
reading it back. Method 95 (xz) and the deprecated zstd method 20 have
no mainstream writer, so those archives are built byte-by-byte with a
minimal hand-rolled zip writer (the same spirit as the repo's ZipWriter
test helper); their entry payloads are real liblzma / Python-zstd streams.

Output: .corpus/zip-methods/*.zip (+ the original content files).
"""

import io
import os
import struct
import sys
import zlib
import zipfile
import lzma

CORPUS = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '.corpus', 'zip-methods')

TEXT = (b'The quick brown fox jumps over the lazy dog. '
        b'Pack my box with five dozen liquor jugs. ' * 48)
BINARY = bytes(range(256)) * 8
SMALL = b'tiny'
EMPTY = b''

DOS_DATE = ((2026 - 1980) << 9) | (11 << 5) | 26   # 2026-11-26
DOS_TIME = (13 << 11) | (37 << 5) | 14             # 13:37:14


class NoSeek:
    """A non-seekable sink — forces zipfile down the streaming path
    (general purpose bit 3 + data descriptor after the entry data)."""

    def __init__(self):
        self.buf = bytearray()

    def write(self, b):
        self.buf += b
        return len(b)

    def flush(self):
        pass

    def seekable(self):
        return False

    def tell(self):
        return len(self.buf)

    def seek(self, *args):
        raise io.UnsupportedOperation('not seekable')

    def read(self, *args):
        raise io.UnsupportedOperation('not readable')


def write_zipfile_zip(name, entries, streaming=False):
    """entries: [(name, data, compress_type)]"""
    path = os.path.join(CORPUS, name)
    if streaming:
        sink = NoSeek()
        with zipfile.ZipFile(sink, 'w') as z:
            for entry_name, data, method in entries:
                zi = zipfile.ZipInfo(entry_name, date_time=(2026, 11, 26, 13, 37, 14))
                zi.compress_type = method
                with z.open(zi, 'w') as f:
                    f.write(data)
        with open(path, 'wb') as f:
            f.write(sink.buf)
    else:
        with zipfile.ZipFile(path, 'w') as z:
            for entry_name, data, method in entries:
                z.writestr(entry_name, data, compress_type=method)
    # Oracle read-back: Python decodes its own archive.
    with zipfile.ZipFile(path) as z:
        for entry_name, data, _ in entries:
            assert z.read(entry_name) == data, f'read-back mismatch: {name}/{entry_name}'
    return path


def splice_method_20(zip_bytes):
    """Turn a method-93 zstd zip into the deprecated method 20 (same data)."""
    raw = bytearray(zip_bytes)
    import io as _io
    with zipfile.ZipFile(_io.BytesIO(zip_bytes)) as z:
        infos = z.infolist()
    # Local header method fields (offset + 8)...
    for info in infos:
        struct.pack_into('<H', raw, info.header_offset + 8, 20)
    # ...and the central directory's, by walking it like the spec does.
    eocd = zip_bytes.rfind(b'PK\x05\x06')
    cd_offset = struct.unpack_from('<I', zip_bytes, eocd + 16)[0]
    pos = cd_offset
    for _ in infos:
        assert zip_bytes[pos:pos + 4] == b'PK\x01\x02'
        struct.pack_into('<H', raw, pos + 10, 20)
        name_len, extra_len, comment_len = struct.unpack_from('<HHH', zip_bytes, pos + 28)
        pos += 46 + name_len + extra_len + comment_len
    return bytes(raw)


def xz_stream(data):
    return lzma.compress(data, format=lzma.FORMAT_XZ)


def zstd_stream(data):
    """One zstd frame via the compression.zstd module (libzstd)."""
    from compression import zstd as zstd_mod
    c = zstd_mod.ZstdCompressor()
    return c.compress(data) + c.flush()


def build_hand_zip(entries):
    """entries: [(name, original_bytes, method, compressed_bytes)]"""
    out = bytearray()
    central = bytearray()
    for name, original, method, compressed in entries:
        crc = zlib.crc32(original) & 0xffffffff
        name_b = name.encode()
        offset = len(out)
        # local file header
        out += struct.pack('<IHHHHHIIIHH', 0x04034b50, 20, 0, method, DOS_TIME, DOS_DATE,
                           crc, len(compressed), len(original), len(name_b), 0)
        out += name_b
        out += compressed
        # central directory entry
        central += struct.pack('<I6H3I5H2I', 0x02014b50, 0x031e, 20, 0, method,
                                DOS_TIME, DOS_DATE, crc, len(compressed),
                                len(original), len(name_b), 0, 0, 0, 0, 0, offset)
        central += name_b
    cd_offset = len(out)
    out += central
    out += struct.pack('<I4H2IH', 0x06054b50, 0, 0, len(entries), len(entries),
                       len(central), cd_offset, 0)
    return bytes(out)


def main():
    os.makedirs(CORPUS, exist_ok=True)

    # The original content, for byte-exact comparison in tests.
    for name, data in [('text.txt', TEXT), ('binary.bin', BINARY),
                       ('small.txt', SMALL), ('empty.txt', EMPTY)]:
        with open(os.path.join(CORPUS, name), 'wb') as f:
            f.write(data)

    # ---- Python-written archives (the reference oracle) ----
    write_zipfile_zip('mixed.zip', [
        ('stored.txt', SMALL, zipfile.ZIP_STORED),
        ('deflate.txt', TEXT, zipfile.ZIP_DEFLATED),
        ('bzip2.txt', TEXT, zipfile.ZIP_BZIP2),
        ('lzma.txt', TEXT, zipfile.ZIP_LZMA),
        ('zstd.txt', TEXT, zipfile.ZIP_ZSTANDARD),
    ])
    write_zipfile_zip('bzip2.zip', [('text.txt', TEXT, zipfile.ZIP_BZIP2),
                                    ('binary.bin', BINARY, zipfile.ZIP_BZIP2),
                                    ('empty.txt', EMPTY, zipfile.ZIP_BZIP2)])
    write_zipfile_zip('lzma.zip', [('text.txt', TEXT, zipfile.ZIP_LZMA),
                                   ('binary.bin', BINARY, zipfile.ZIP_LZMA),
                                   ('empty.txt', EMPTY, zipfile.ZIP_LZMA)])
    write_zipfile_zip('zstd.zip', [('text.txt', TEXT, zipfile.ZIP_ZSTANDARD),
                                   ('binary.bin', BINARY, zipfile.ZIP_ZSTANDARD),
                                   ('small.txt', SMALL, zipfile.ZIP_ZSTANDARD)])
    write_zipfile_zip('streaming.zip', [
        ('bzip2.txt', TEXT, zipfile.ZIP_BZIP2),
        ('lzma.txt', TEXT, zipfile.ZIP_LZMA),
        ('zstd.txt', TEXT, zipfile.ZIP_ZSTANDARD),
    ], streaming=True)

    # ---- hand-built archives (no mainstream writer exists) ----
    with open(os.path.join(CORPUS, 'xz.zip'), 'wb') as f:
        f.write(build_hand_zip([
            ('text.txt', TEXT, 95, xz_stream(TEXT)),
            ('binary.bin', BINARY, 95, xz_stream(BINARY)),
        ]))
    # The deprecated zstd method 20: a spliced method-93 archive. (No
    # multi-frame fixture: Python's zipfile — like every zip tool —
    # writes and reads exactly one zstd frame per entry.)

    # A corrupted-bzip2 fixture: flip a byte mid-stream (the container
    # stays valid — only the inner stream is garbage from there on).
    raw = bytearray(open(os.path.join(CORPUS, 'bzip2.zip'), 'rb').read())
    with zipfile.ZipFile(os.path.join(CORPUS, 'bzip2.zip')) as z:
        info = z.getinfo('text.txt')
        off = info.header_offset
        nl = struct.unpack_from('<H', raw, off + 26)[0]
        el = struct.unpack_from('<H', raw, off + 28)[0]
        data_off = off + 30 + nl + el
        raw[data_off + info.compress_size // 2] ^= 0xff
    with open(os.path.join(CORPUS, 'corrupt-bzip2.zip'), 'wb') as f:
        f.write(raw)
    zstd_path = os.path.join(CORPUS, 'zstd.zip')
    with open(os.path.join(CORPUS, 'zstd20.zip'), 'wb') as f:
        f.write(splice_method_20(open(zstd_path, 'rb').read()))

    # Oracle read-back for the hand-built and spliced archives. Python's
    # zipfile refuses to READ method 20 (despite APPNOTE), so the payload
    # is verified directly against libzstd; the xz payload likewise via
    # lzma.decompress of the raw entry data.
    from compression import zstd as zstd_mod
    with open(os.path.join(CORPUS, 'zstd20.zip'), 'rb') as f:
        raw20 = f.read()
    with zipfile.ZipFile(os.path.join(CORPUS, 'zstd.zip')) as z:
        for info in z.infolist():
            # the local header of the spliced archive sits at the same
            # offset — recompute the data offset from it.
            name_len = struct.unpack_from('<H', raw20, info.header_offset + 26)[0]
            extra_len = struct.unpack_from('<H', raw20, info.header_offset + 28)[0]
            data_off = info.header_offset + 30 + name_len + extra_len
            payload = raw20[data_off:data_off + info.compress_size]
            original = z.read(info.filename)
            assert zstd_mod.ZstdDecompressor().decompress(payload) == original
            # and the method field really was flipped
            assert struct.unpack_from('<H', raw20, info.header_offset + 8)[0] == 20
    # The xz payload is verified by decompressing the raw entry data with
    # lzma (liblzma) — the same reference the xz CLI uses. Python's
    # zipfile can't read method 95, so walk the hand-built CD manually.
    with open(os.path.join(CORPUS, 'xz.zip'), 'rb') as f:
        raw_xz = f.read()
    eocd = raw_xz.rfind(b'PK\x05\x06')
    cd_offset = struct.unpack_from('<I', raw_xz, eocd + 16)[0]
    pos = cd_offset
    while pos < len(raw_xz) and raw_xz[pos:pos + 4] == b'PK\x01\x02':
        method, mtime, mdate, crc, csize, usize, name_len = struct.unpack_from('<HHHIIIH', raw_xz, pos + 10)
        lho = struct.unpack_from('<I', raw_xz, pos + 42)[0]
        name = raw_xz[pos + 46:pos + 46 + name_len].decode()
        nl = struct.unpack_from('<H', raw_xz, lho + 26)[0]
        el = struct.unpack_from('<H', raw_xz, lho + 28)[0]
        payload = raw_xz[lho + 30 + nl + el:lho + 30 + nl + el + csize]
        original = {'text.txt': TEXT, 'binary.bin': BINARY}[name]
        assert method == 95 and struct.unpack_from('<H', raw_xz, lho + 8)[0] == 95
        assert crc == (zlib.crc32(original) & 0xffffffff) and usize == len(original)
        assert lzma.decompress(payload, format=lzma.FORMAT_XZ) == original
        pos += 46 + name_len

    print(f'wrote {len(os.listdir(CORPUS))} files to {CORPUS}')


if __name__ == '__main__':
    sys.exit(main())
