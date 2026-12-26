#!/usr/bin/env python3
"""QuickTime (.mov) fixture: ffmpeg's MOV muxer writes the QuickTime
layout (brand `qt  `, a data handler in minf, and a version-1 sound
sample entry whose codec config sits inside a `wave` wrapper). Those
are exactly the spots where the ISO-MP4 assumptions used to break:
the data handler clobbered the media handler and the AAC config was
never found.

The fixture is generated locally from lavfi sources — no user media.
Output: .corpus/quicktime-corpus/quicktime.mov (+ the ffmpeg PCM
oracle for its AAC track).
"""
import os
import subprocess
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), '..', '.corpus', 'quicktime-corpus')
os.makedirs(OUT, exist_ok=True)

mov = os.path.join(OUT, 'quicktime.mov')
subprocess.run(
    ['ffmpeg', '-y', '-hide_banner', '-loglevel', 'error',
     '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=10:duration=1',
     '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=44100',
     '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
     '-shortest', '-f', 'mov', mov],
    check=True,
)
subprocess.run(
    ['ffmpeg', '-y', '-hide_banner', '-loglevel', 'error',
     '-i', mov, '-map', '0:a:0', '-f', 's16le', '-acodec', 'pcm_s16le',
     os.path.join(OUT, 'quicktime.pcm')],
    check=True,
)
print(f'wrote QuickTime fixture to {OUT}')