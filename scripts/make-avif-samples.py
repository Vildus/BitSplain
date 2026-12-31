#!/usr/bin/env python3
"""Generate the built-in AVIF samples with libavif's avifenc.

Deterministic RGB sources (no alpha — alpha is a named rejection in the
first AVIF milestone): a still image, a cropped 2x2 grid, an irot
transform, and an Exif/XMP metadata item pair. The AV1 coded payloads
are produced by the reference encoder; the app's decoder is verified
against libavif/ffmpeg separately in the corpus tests.
"""
import os
import subprocess
import sys

from PIL import Image

out_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "avif-samples"
)
os.makedirs(out_dir, exist_ok=True)


def source(path, width, height):
    image = Image.new("RGB", (width, height))
    pixels = image.load()
    for y in range(height):
        for x in range(width):
            pixels[x, y] = ((x * 2) % 256, (y * 3) % 256, (x + y) % 256)
    image.save(path)


still_png = os.path.join(out_dir, "avif-still-src.png")
grid_png = os.path.join(out_dir, "avif-grid-src.png")
alpha_png = os.path.join(out_dir, "avif-alpha-src.png")
source(still_png, 130, 90)
source(grid_png, 130, 90)
# A straight-alpha gradient for the auxiliary-alpha sample.
alpha_image = Image.new("RGBA", (130, 90))
alpha_pixels = alpha_image.load()
for y in range(90):
    for x in range(130):
        alpha_pixels[x, y] = (
            (x * 2) % 256,
            (y * 3) % 256,
            (x + y) % 256,
            (x * 255) // 129,
        )
alpha_image.save(alpha_png)

subprocess.run(
    ["avifenc", "--speed", "10", "-y", "420", "--qcolor", "90", still_png,
     os.path.join(out_dir, "avif-still.avif")],
    check=True,
)
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "420", "--qcolor", "90", "-g", "2x2", grid_png,
     os.path.join(out_dir, "avif-grid.avif")],
    check=True,
)
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "420", "--qcolor", "90", "--irot", "1", still_png,
     os.path.join(out_dir, "avif-rotated.avif")],
    check=True,
)
# High profile (4:4:4), the same picture with full-resolution chroma.
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "444", "--qcolor", "90", still_png,
     os.path.join(out_dir, "avif-high444.avif")],
    check=True,
)
# Straight alpha: the color item and a monochrome auxiliary alpha item.
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "444", "--qcolor", "90", "--qalpha", "90",
     alpha_png, os.path.join(out_dir, "avif-alpha.avif")],
    check=True,
)
# An avis image sequence: three frames in a pict track (plus the still
# primary item), decodable through the track/sample scope.
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "444", "--qcolor", "90", "--fps", "2",
     still_png, still_png, still_png,
     os.path.join(out_dir, "avif-sequence.avif")],
    check=True,
)
# Exif comes from a JPEG source; XMP is supplied explicitly.
meta_jpg = os.path.join(out_dir, "avif-meta-src.jpg")
image = Image.open(still_png)
exif = Image.Exif()
exif[0x010F] = "BitSplain"
exif[0x0110] = "AVIF Test"
exif[0x0132] = "2026:12:30 12:00:00"
image.save(meta_jpg, quality=90, exif=exif)
xmp_path = os.path.join(out_dir, "avif-xmp.xml")
xmp = (
    '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n'
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    '<dc:title>BitSplain AVIF</dc:title>'
    '</rdf:Description></rdf:RDF></x:xmpmeta>\n'
    '<?xpacket end="w">\n'
)
with open(xmp_path, "w", encoding="utf-8") as handle:
    handle.write(xmp)
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "420", "--qcolor", "90", "--xmp", xmp_path,
     meta_jpg, os.path.join(out_dir, "avif-metadata.avif")],
    check=True,
)
print("avif samples done")