#!/usr/bin/env python3
"""Generates the mixed zip sample (independent implementation: Python stdlib)."""
import sys
import zipfile

path = sys.argv[1]

FIXED_DATE = (2024, 11, 13, 12, 0, 0)


def info(name, compress_type=zipfile.ZIP_DEFLATED):
    """Deterministic ZipInfo: writestr without one stamps the current time."""
    entry = zipfile.ZipInfo(name, date_time=FIXED_DATE)
    entry.compress_type = compress_type
    return entry


with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr(
        info("readme.txt"),
        "This zip sample was created with Python's zipfile module — a fully\n"
        "independent implementation — so the visualizer parses a real-world\n"
        "archive, not a hand-crafted one.\n",
    )
    # Directory entry.
    z.writestr(info("docs/"), "")
    z.writestr(
        info("docs/nested-file.txt"),
        "Nested files keep their path in the entry name — the zip stores a flat\n"
        "list and the slash is just a naming convention.\n",
    )
    # Stored (uncompressed) entry with a fixed date.
    z.writestr(info("binary blob.bin", zipfile.ZIP_STORED), bytes(range(256)))
    # UTF-8 file name (sets the UTF-8 flag).
    z.writestr(
        info("ünïcode-fïle.txt"),
        "A file whose name needs the UTF-8 flag (bit 11).\n",
    )
    # Entry with a comment.
    commented = info("commented.txt")
    commented.comment = b"per-entry comment, stored in the central directory"
    z.writestr(commented, "This entry carries a comment.\n")

with zipfile.ZipFile(path, "a") as z:
    z.comment = b"archive-level comment, stored after the EOCD"
