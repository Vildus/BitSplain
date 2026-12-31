#!/usr/bin/env python3
"""Generate the AVIF feature corpus and independent libavif/ffmpeg oracles.

Fixtures cover color still items, cropped grids, transforms, metadata,
the deferred alpha/clap rejections, and avis image sequences. Color
oracles are raw yuv420p/yuv444p bytes from ffmpeg's independent AVIF
demux/decode, with autorotation disabled so they describe the coded
picture; presentation transforms are tested separately.
"""
import glob
import hashlib
import json
import os
import shutil
import subprocess
import sys

from PIL import Image

out_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "avif-corpus"
)
os.makedirs(out_dir, exist_ok=True)


def require(tool):
    if shutil.which(tool) is None:
        raise SystemExit(f"the AVIF corpus needs '{tool}' on PATH")


require("avifenc")
require("avifdec")
require("ffmpeg")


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


def encode_444(name, source_path, *extra):
    subprocess.run(
        ["avifenc", "--speed", "10", "-y", "444", "--qcolor", "90", *extra,
         source_path, os.path.join(out_dir, name + ".avif")],
        check=True,
        stdout=subprocess.DEVNULL,
    )


def oracle_pixels(name, width, height, pix_fmt):
    raw = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-noautorotate", "-i",
         os.path.join(out_dir, name + ".avif"), "-f", "rawvideo", "-pix_fmt", pix_fmt, "-"]
    )
    return {
        "width": width,
        "height": height,
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


def decoded_rgba_frames(name):
    """Independent libavif composite decode: straight RGBA plus the alpha
    channel, for still images, grids and image sequences."""
    pattern = os.path.join(out_dir, name + "-decoded-*.png")
    for stale in glob.glob(pattern):
        os.remove(stale)
    subprocess.run(
        ["avifdec", "--index", "all", os.path.join(out_dir, name + ".avif"),
         os.path.join(out_dir, name + "-decoded.png")],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    frames = []
    for path in sorted(glob.glob(pattern)):
        image = Image.open(path).convert("RGBA")
        raw = image.tobytes()
        frames.append({
            "width": image.width,
            "height": image.height,
            "rgbaSha256": hashlib.sha256(raw).hexdigest(),
            "alphaSha256": hashlib.sha256(raw[3::4]).hexdigest(),
        })
        os.remove(path)
    if not frames:
        raise SystemExit(f"{name}: avifdec produced no frames")
    return frames


def oracle_frames(name, width, height, pix_fmt):
    # An avis file also carries the still primary item as a one-frame
    # video stream; the image-sequence track is stream 1.
    raw = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-noautorotate", "-i",
         os.path.join(out_dir, name + ".avif"), "-map", "0:1",
         "-f", "rawvideo", "-pix_fmt", pix_fmt, "-"]
    )
    frame_size = (
        width * height * 3
        if pix_fmt == "yuv444p"
        else width * height + 2 * ((width + 1) // 2) * ((height + 1) // 2)
    )
    frames = []
    for at in range(0, len(raw), frame_size):
        chunk = raw[at:at + frame_size]
        if len(chunk) != frame_size:
            raise SystemExit(f"{name}: short {pix_fmt} frame")
        frames.append({"width": width, "height": height, "sha256": hashlib.sha256(chunk).hexdigest()})
    return frames


def oracle(name, width, height):
    return oracle_pixels(name, width, height, "yuv420p")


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
# High profile: 8-bit 4:4:4 still and grid. The 130×90 source makes
# 65×45 grid tiles, which are legal only because 4:4:4 has no chroma
# subsampling parity restriction.
encode_444("avif-still-444", rgb)
encode_444("avif-grid-444", rgb, "-g", "2x2")
# A grid whose tiles are color + alpha auxiliary pairs. avifenc writes
# one alpha auxiliary item per color tile; the app's alpha grid path
# composes them with the same tile geometry.
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "444", "--qcolor", "90", "--qalpha", "90",
     "-g", "2x2", rgba, os.path.join(out_dir, "avif-grid-alpha.avif")],
    check=True,
    stdout=subprocess.DEVNULL,
)
# Premultiplied alpha: the color item carries a `prem` reference, so
# the display path must unpremultiply RGB after YUV conversion.
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "444", "--qcolor", "90", "--qalpha", "90",
     "--premultiply", rgba, os.path.join(out_dir, "avif-alpha-premul.avif")],
    check=True,
    stdout=subprocess.DEVNULL,
)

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

# AVIF image sequences (avis): a 4:2:0 baseline and a 4:4:4 High-profile
# track. The alpha sequence has an auxv alpha track and is a named
# rejection, not a silently opaque color track.
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "420", "--qcolor", "90", "--fps", "2",
     rgb, rgb, os.path.join(out_dir, "avif-sequence.avif")],
    check=True,
    stdout=subprocess.DEVNULL,
)
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "444", "--qcolor", "90", "--fps", "2",
     rgb, rgb, rgb, os.path.join(out_dir, "avif-sequence-444.avif")],
    check=True,
    stdout=subprocess.DEVNULL,
)
subprocess.run(
    ["avifenc", "--speed", "10", "-y", "444", "--qcolor", "90", "--qalpha", "90",
     "--fps", "2", rgba, rgba, os.path.join(out_dir, "avif-sequence-alpha.avif")],
    check=True,
    stdout=subprocess.DEVNULL,
)

manifest = {
    "still": oracle("avif-still", 130, 90),
    "grid": oracle("avif-grid", 130, 90),
    "irot": oracle("avif-irot", 130, 90),
    "imir": oracle("avif-imir", 130, 90),
    "still444": oracle_pixels("avif-still-444", 130, 90, "yuv444p"),
    "grid444": oracle_pixels("avif-grid-444", 130, 90, "yuv444p"),
    "sequence444": {
        "width": 130,
        "height": 90,
        "frames": oracle_frames("avif-sequence-444", 130, 90, "yuv444p"),
    },
    "alpha": {
        "width": 130,
        "height": 90,
        "frames": decoded_rgba_frames("avif-alpha"),
    },
    "alphaPremul": {
        "width": 130,
        "height": 90,
        "frames": decoded_rgba_frames("avif-alpha-premul"),
    },
    "alphaGrid": {
        "width": 130,
        "height": 90,
        "frames": decoded_rgba_frames("avif-grid-alpha"),
    },
    "sequenceAlpha": {
        "width": 130,
        "height": 90,
        "frames": decoded_rgba_frames("avif-sequence-alpha"),
    },
}
with open(os.path.join(out_dir, "oracle.json"), "w", encoding="utf-8") as handle:
    json.dump(manifest, handle, indent=2)
    handle.write("\n")
print("avif corpus done")