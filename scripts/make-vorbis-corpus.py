#!/usr/bin/env python3
"""Generated Ogg Vorbis corpus + exact libvorbisfile PCM references.

The encoder is ffmpeg's libvorbis. The PCM oracle is Xiph's
libvorbisfile via ctypes (ov_read): unlike ffmpeg's CLI, it honors the
first/last granule trimming, so the reference sample count is the one a
real player presents. A missing library or ffmpeg fails loudly.

Output: .corpus/vorbis-corpus/*.ogg plus matching *.pcm (interleaved
little-endian s16) and corrupt/truncated variants.
"""

import ctypes
import ctypes.util
import os
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
CORPUS = os.path.join(HERE, '..', '.corpus', 'vorbis-corpus')


def ffmpeg(args):
    subprocess.run(
        ['ffmpeg', '-y', '-hide_banner', '-loglevel', 'error'] + args,
        check=True,
    )


def make(name, source, extra=()):
    path = os.path.join(CORPUS, name)
    ffmpeg(['-f', 'lavfi', '-i', source, '-c:a', 'libvorbis', *extra, path])
    return path


class VorbisInfo(ctypes.Structure):
    _fields_ = [
        ('version', ctypes.c_int),
        ('channels', ctypes.c_int),
        ('rate', ctypes.c_long),
        ('bitrate_upper', ctypes.c_long),
        ('bitrate_nominal', ctypes.c_long),
        ('bitrate_lower', ctypes.c_long),
        ('codec_setup', ctypes.c_void_p),
    ]


def load_vorbisfile():
    name = ctypes.util.find_library('vorbisfile')
    if not name:
        raise RuntimeError('libvorbisfile is required for the Vorbis PCM oracle')
    lib = ctypes.CDLL(name)
    lib.ov_fopen.argtypes = [ctypes.c_char_p, ctypes.c_void_p]
    lib.ov_fopen.restype = ctypes.c_int
    lib.ov_info.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.ov_info.restype = ctypes.POINTER(VorbisInfo)
    lib.ov_pcm_total.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.ov_pcm_total.restype = ctypes.c_longlong
    lib.ov_read.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_int),
    ]
    lib.ov_read.restype = ctypes.c_long
    lib.ov_clear.argtypes = [ctypes.c_void_p]
    lib.ov_clear.restype = ctypes.c_int
    return lib


def decode_reference(lib, path):
    # OggVorbis_File is large and private; libvorbisfile only needs an
    # opaque writable block of memory for it.
    vf = ctypes.create_string_buffer(8192)
    if lib.ov_fopen(os.fsencode(path), vf) != 0:
        raise RuntimeError(f'libvorbisfile could not open {path}')
    try:
        info = lib.ov_info(vf, -1).contents
        channels = info.channels
        sample_rate = info.rate
        expected = lib.ov_pcm_total(vf, -1)
        buf = ctypes.create_string_buffer(8192)
        section = ctypes.c_int()
        chunks = []
        total = 0
        while True:
            n = lib.ov_read(vf, buf, len(buf), 0, 2, 1, ctypes.byref(section))
            if n == 0:
                break
            if n < 0:
                raise RuntimeError(f'libvorbisfile decode error {n} in {path}')
            chunks.append(buf.raw[:n])
            total += n
        pcm = b''.join(chunks)
        expected_bytes = expected * channels * 2
        if len(pcm) != expected_bytes:
            raise RuntimeError(
                f'{path}: libvorbisfile returned {len(pcm)} bytes, '
                f'ov_pcm_total says {expected_bytes}'
            )
        return sample_rate, channels, pcm
    finally:
        lib.ov_clear(vf)


def main():
    os.makedirs(CORPUS, exist_ok=True)
    lib = load_vorbisfile()

    fixtures = [
        ('tiny-8k-mono.ogg', 'sine=frequency=440:duration=0.25:sample_rate=8000', ['-ac', '1', '-b:a', '32k']),
        ('tone-44k-mono.ogg', 'sine=frequency=440:duration=1:sample_rate=44100', ['-ac', '1', '-q:a', '5']),
        ('stereo-44k.ogg', 'aevalsrc=0.4*sin(2*PI*440*t)|0.4*sin(2*PI*660*t):d=1:s=44100', ['-ac', '2', '-q:a', '4']),
        ('clicks-8k.ogg', 'aevalsrc=0.8*exp(-mod(t\\,0.1)*120)*sin(2*PI*2000*t):d=1:s=8000', ['-ac', '1', '-b:a', '32k', '-iblock', '-15']),
        ('music-44k-stereo.ogg', 'aevalsrc=0.25*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*0.5*t))+0.15*sin(2*PI*277.18*t)+0.1*sin(2*PI*329.63*t)|0.25*sin(2*PI*110*t)*(0.6+0.4*sin(2*PI*0.5*t+1))+0.15*sin(2*PI*164.81*t)+0.1*sin(2*PI*246.94*t):d=2:s=44100', ['-ac', '2', '-q:a', '3']),
        ('noise-48k-stereo.ogg', 'anoisesrc=d=1:c=pink:r=48000:a=0.3', ['-ac', '2', '-q:a', '2']),
        ('mkv-source.ogg', 'aevalsrc=0.35*sin(2*PI*330*t)|0.35*sin(2*PI*495*t):d=1:s=48000', ['-ac', '2', '-q:a', '3']),
        # Six channels exercises multi-submap mappings and four coupling
        # pairs (front L/R, rear L/R, centre and LFE).
        ('surround-51-48k.ogg', 'sine=frequency=440:duration=0.5:sample_rate=48000', [
            '-af', 'pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0',
            '-ac', '6', '-q:a', '2',
        ]),
        ('video-source.ogg', 'sine=frequency=440:duration=4:sample_rate=48000', ['-ac', '1', '-q:a', '3']),
    ]
    for name, source, extra in fixtures:
        make(name, source, extra)

    # The same source in Matroska (audio-only): CodecPrivate carries the
    # three Xiph-laced headers, so the packet bytes should match the Ogg
    # encode exactly while the container supplies presentation timing.
    ffmpeg([
        '-f', 'lavfi', '-i',
        'aevalsrc=0.35*sin(2*PI*330*t)|0.35*sin(2*PI*495*t):d=1:s=48000',
        '-ac', '2', '-c:a', 'libvorbis', '-q:a', '3',
        os.path.join(CORPUS, 'mkv-vorbis.mkv'),
    ])
    # A video-bearing Matroska (VP8 + Vorbis) with the same audio source
    # as video-source.ogg — its last block carries DiscardPadding.
    ffmpeg([
        '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4:sample_rate=48000',
        '-t', '4',
        '-c:v', 'libvpx', '-b:v', '120k',
        '-c:a', 'libvorbis', '-q:a', '3',
        os.path.join(CORPUS, 'video-vorbis.mkv'),
    ])

    # The reference PCM for each fixture.
    for name, _source, _extra in fixtures:
        path = os.path.join(CORPUS, name)
        sample_rate, channels, pcm = decode_reference(lib, path)
        with open(os.path.join(CORPUS, name.replace('.ogg', '.pcm')), 'wb') as f:
            f.write(pcm)
        with open(os.path.join(CORPUS, name.replace('.ogg', '.json')), 'w') as f:
            f.write(
                '{"sampleRate": %d, "channels": %d, "samples": %d}\n'
                % (sample_rate, channels, len(pcm) // (channels * 2))
            )

    # Corrupt one payload byte (CRC must catch it) and truncate mid-page.
    good = open(os.path.join(CORPUS, 'tone-44k-mono.ogg'), 'rb').read()
    corrupted = bytearray(good)
    corrupted[len(corrupted) // 2] ^= 0x55
    with open(os.path.join(CORPUS, 'corrupt-crc.ogg'), 'wb') as f:
        f.write(corrupted)
    with open(os.path.join(CORPUS, 'truncated.ogg'), 'wb') as f:
        f.write(good[: int(len(good) * 0.7)])

    print(f'wrote fixtures to {CORPUS}')


if __name__ == '__main__':
    main()