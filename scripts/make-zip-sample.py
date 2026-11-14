#!/usr/bin/env python3
"""Generates the mixed zip sample (independent implementation: Python stdlib)."""
import sys
import zipfile

path = sys.argv[1]

with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr(
        "readme.txt",
        "This zip sample was created with Python's zipfile module — a fully\n"
        "independent implementation — so the visualizer parses a real-world\n"
        "archive, not a hand-crafted one.\n",
    )
    # Directory entry.
    z.writestr("docs/", "")
    z.writestr(
        "docs/nested-file.txt",
        "Nested files keep their path in the entry name — the zip stores a flat\n"
        "list and the slash is just a naming convention.\n",
    )
    # Stored (uncompressed) entry with a fixed date.
    info = zipfile.ZipInfo("binary blob.bin", date_time=(2024, 11, 13, 12, 0, 0))
    info.compress_type = zipfile.ZIP_STORED
    z.writestr(info, bytes(range(256)))
    # UTF-8 file name (sets the UTF-8 flag).
    z.writestr("ünïcode-fïle.txt", "A file whose name needs the UTF-8 flag (bit 11).\n")
    # Entry with a comment.
    commented = zipfile.ZipInfo("commented.txt", date_time=(2024, 11, 13, 12, 0, 0))
    commented.compress_type = zipfile.ZIP_DEFLATED
    commented.comment = b"per-entry comment, stored in the central directory"
    z.writestr(commented, "This entry carries a comment.\n")

with zipfile.ZipFile(path, "a") as z:
    z.comment = b"archive-level comment, stored after the EOCD"
