#!/usr/bin/env python3
"""Generate the AVIF feature corpus and independent libavif/ffmpeg oracles.

Fixtures cover color still items, cropped grids, transforms, metadata,
the deferred alpha/clap rejections, and an avis image sequence (named
unsupported for now). Color oracles are raw yuv420p bytes from ffmpeg's
independent AVIF demux/decode, with autorotation disabled so they describe
the coded picture; presentation transforms are tested separately.
"""
import hashlib
import json
import os
import subprocess
import sys

from PIL import Image

out_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "avif-corpus"
)
os.makedirs(out_dir, exist_ok=True)


def source(path, width, height, alpha=False):
    image = Image.new("RGBA" if alpha else "RGB", (width, height))
    pixels = image.load()
    for y in range(height):
        for x in range(width):
            if alpha:
                pixels[x, y] = ((x * 2) % 256, (y * 3) % 256, (x + y) % 256, (x * 255) // max(1, width - 1))
            else:
                pixels[x, y] = ((x * 2) % 256, (y * 3) % 256, (x + y) % 256)
    image.save(path)


def encode(name, source_path, *extra):
    subprocess.run(
        ["avifenc", "--speed", "10", "-y", "420", "--qcolor", "90", *extra,
         source_path, os.path.join(out_dir, name + ".avif")],
        check=True,
        stdout=subprocess.DEVNULL,
    )


def oracle(name, width, height):
    raw = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-noautorotate", "-i",
         os.path.join(out_dir, name + ".avif"), "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"]
    )
    return {
        "width": width,
        "height": height,
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


rgb = os.path.join(out_dir, "source-rgb.png")
rgba = os.path.join(out_dir, "source-rgba.png")
source(rgb, 130, 90)
source(rgba, 130, 90, alpha=True)

encode("avif-still", rgb)
encode("avif-grid", rgb, "-g", "2x2")
encode("avif-irot", rgb, "--irot", "1")
encode("avif-imir", rgb, "--imir", "1")
encode("avif-alpha", rgba)
encode("avif-clap", rgb, "--crop", "0,0,100,80")

# Exif from a JPEG source plus an explicit XMP packet.
meta_jpg = os.path.join(out_dir, "source-meta.jpg")
image = Image.open(rgb)
exif = Image.Exif()
exif[0x010F] = "BitSplain"
exif[0x0110] = "AVIF Corpus"
exif[0x0132] = "2026:12:30 12:00:00"
image.save(meta_jpg, quality=90, exif=exif)
xmp_path = os.path.join(out_dir, "metadata.xmp")
with open(xmp_path, "w", encoding="utf-8") as handle:
    handle.write(
        '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n'
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">'
        '<dc:title>BitSplain AVIF Corpus</dc:title>'
        '</rdf:Description></rdf:RDF></x:xmpmeta>\n'
        '<?xpacket end="w">\n'
    )
encode("avif-metadata", meta_jpg, "--xmp", xmp_path)

# An AVIF image sequence (avis) for the named-unsupported path.
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "420", "--qcolor", "90", "--fps", "2",
     rgb, rgb, os.path.join(out_dir, "avif-sequence.avif")],
    check=True,
    stdout=subprocess.DEVNULL,
)

manifest = {
    "still": oracle("avif-still", 130, 90),
    "grid": oracle("avif-grid", 130, 90),
    "irot": oracle("avif-irot", 130, 90),
    "imir": oracle("avif-imir", 130, 90),
}
with open(os.path.join(out_dir, "oracle.json"), "w", encoding="utf-8") as handle:
    json.dump(manifest, handle, indent=2)
    handle.write("\n")
print("avif corpus done")