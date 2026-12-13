#!/usr/bin/env python3
"""
Oracle fixtures for the Ogg Opus container.

Everything is generated with ffmpeg's libopus — the reference
implementation — from deterministic lavfi sources. CELT-only packets
are forced with -application restricted_lowdelay (later stages decode
the CELT machinery; this guarantees no SILK/hybrid packets).

Output: /tmp/opencode/opus-corpus/*.opus
"""

import os
import subprocess

CORPUS = '/tmp/opencode/opus-corpus'


def ffmpeg(args):
    subprocess.run(
        ['ffmpeg', '-y', '-hide_banner', '-loglevel', 'error'] + args,
        check=True,
    )


def make(name, source, extra=()):
    path = os.path.join(CORPUS, name)
    ffmpeg([
        '-f', 'lavfi', '-i', source,
        '-c:a', 'libopus',
        '-application', 'lowdelay',  # OPUS_APPLICATION_RESTRICTED_LOWDELAY → CELT-only
        *extra,
        path,
    ])
    return path


def main():
    os.makedirs(CORPUS, exist_ok=True)

    # A pure tone — the classic.
    make('tone-mono.opus', 'sine=frequency=440:duration=2:sample_rate=48000')
    # Two tones, stereo.
    make(
        'tones-stereo.opus',
        'aevalsrc=0.4*sin(2*PI*440*t)|0.4*sin(2*PI*660*t):d=2:s=48000',
    )
    # Noise (wideband energy everywhere).
    make('noise-mono.opus', 'anoisesrc=d=2:c=pink:r=48000:a=0.3')
    # Percussive transients (clicks every 100 ms — exercises transient
    # CELT frames).
    make(
        'clicks-mono.opus',
        'aevalsrc=0.8*exp(-mod(t\\,0.1)*120)*sin(2*PI*2000*t):d=2:s=48000',
    )
    # Silence (DTX-adjacent, tiny packets).
    make('silence-mono.opus', 'anullsrc=d=1:r=48000:cl=mono')

    # A long file — many pages, packets spanning page boundaries.
    make(
        'long-mono.opus',
        'sine=frequency=220:duration=30:sample_rate=48000',
        ['-b:a', '32k'],
    )
    # A high-bitrate one — bigger packets, more pages.
    make(
        'hifi-stereo.opus',
        'aevalsrc=0.3*sin(2*PI*440*t)|0.3*sin(2*PI*554.37*t):d=5:s=48000',
        ['-b:a', '256k'],
    )
    # A long stereo music-like stream (chords + tremolo + a quiet bridge)
    # at ~120 kbps — the reproduction case for the audio view: many
    # segments, stereo lanes, real navigation distance.
    make(
        'music-stereo.opus',
        'aevalsrc=0.25*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*0.5*t))+0.15*sin(2*PI*277.18*t)+0.1*sin(2*PI*329.63*t)|0.25*sin(2*PI*110*t)*(0.6+0.4*sin(2*PI*0.5*t+1))+0.15*sin(2*PI*164.81*t)+0.1*sin(2*PI*246.94*t):d=30:s=48000',
        ['-b:a', '120k', '-frame_duration', '20'],
    )
    # 20 ms frames (the default frame duration; others come later).
    make(
        'frame20-mono.opus',
        'sine=frequency=880:duration=2:sample_rate=48000',
        ['-frame_duration', '20'],
    )

    # PCM references (s16le, native endian) — the oracle for the
    # CELT synthesis stage: our in-browser decode must match within
    # ±1 LSB / ≥99.8% exact.
    for name in [
        'tone-mono.opus', 'tones-stereo.opus', 'noise-mono.opus',
        'clicks-mono.opus', 'silence-mono.opus', 'long-mono.opus',
        'hifi-stereo.opus', 'frame20-mono.opus', 'music-stereo.opus',
    ]:
        ffmpeg([
            '-i', os.path.join(CORPUS, name),
            '-f', 's16le', '-ac', '1' if 'mono' in name else '2',
            os.path.join(CORPUS, name.replace('.opus', '.pcm')),
        ])

    # A corrupted copy: flip one payload byte in the first audio page —
    # the page CRC must catch it.
    good = open(os.path.join(CORPUS, 'tone-mono.opus'), 'rb').read()
    # First page = OpusHead; flip a byte well inside the third page's payload.
    corrupted = bytearray(good)
    corrupted[len(corrupted) // 2] ^= 0x55
    with open(os.path.join(CORPUS, 'corrupt-crc.opus'), 'wb') as f:
        f.write(corrupted)

    # A truncated copy: cut mid-page.
    with open(os.path.join(CORPUS, 'truncated.opus'), 'wb') as f:
        f.write(good[: int(len(good) * 0.7)])

    print(f'wrote fixtures to {CORPUS}')


if __name__ == '__main__':
    main()
