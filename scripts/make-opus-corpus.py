#!/usr/bin/env python3
"""
Oracle fixtures for the Ogg Opus container.

Everything is generated with ffmpeg's libopus — the reference
implementation — from deterministic lavfi sources. CELT-only packets
are forced with -application restricted_lowdelay (later stages decode
the CELT machinery; this guarantees no SILK/hybrid packets).

Output: .corpus/opus-corpus/*.opus (plus the .expected.pcm refs and
the SILK/hybrid mode-forced fixtures, which need the instrumented
libopus oracle — built automatically by ensure-opus-oracle.py on the
first run).
"""

import os
import subprocess

CORPUS = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), '..', '.corpus', 'opus-corpus')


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
    # A stereo stream of MONO packets with MODE SWITCHES (hybrid →
    # silk → celt — the encoder's own transitions at a low bitrate,
    # carrying in-band redundancy frames at each switch). Exercises
    # the channel up-mix, the state resets and the transition fades.
    make(
        'mode-switch-mono-in-stereo-16.opus',
        'aevalsrc=0.3*sin(2*PI*220*t)+0.1*sin(2*PI*660*t)|0.3*sin(2*PI*330*t)+0.1*sin(2*PI*990*t):d=3:s=48000',
        ['-b:a', '16k'],
    )

    # ---- SILK fixtures: synthetic speech, encoded by the instrumented
    # libopus clone's opus_demo (mode-forced — ffmpeg can't guarantee
    # SILK), wrapped into Ogg so the app's parser just works. ----
    make_silk_corpus()

    # PCM references (s16le, native endian) — the oracle for the
    # CELT synthesis stage: our in-browser decode must match within
    # ±1 LSB / ≥99.8% exact.
    for name in [
        'tone-mono.opus', 'tones-stereo.opus', 'noise-mono.opus',
        'clicks-mono.opus', 'silence-mono.opus', 'long-mono.opus',
        'hifi-stereo.opus', 'frame20-mono.opus', 'music-stereo.opus',
        'mode-switch-mono-in-stereo-16.opus',
        'silk-nb-mono-10.opus', 'silk-nb-mono-20.opus', 'silk-nb-mono-40.opus',
        'silk-nb-mono-60.opus', 'silk-mb-mono-20.opus', 'silk-wb-mono-20.opus',
        'silk-wb-mono-fec-20.opus', 'silk-mb-stereo-20.opus',
        'silk-wb-stereo-20.opus', 'silk-wb-stereo-60.opus',
        'silk-mono-in-stereo-20.opus',
        'hybrid-swb-mono-10.opus', 'hybrid-swb-mono-20.opus', 'hybrid-fb-mono-20.opus',
        'hybrid-swb-stereo-20.opus', 'hybrid-fb-stereo-20.opus',
    ]:
    # The SILK references decode with libopus itself (ffmpeg's native
    # Opus decoder has its own resampler — a different signal).
        ffmpeg([
            *(['-c:a', 'libopus'] if name.startswith('silk-') or name.startswith('hybrid-') or name.startswith('mode-switch-') else []),
            '-i', os.path.join(CORPUS, name),
            '-f', 's16le', '-ac', '2' if 'in-stereo' in name else ('1' if 'mono' in name else '2'),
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

    # A valid stream whose OpusTags carries a large comment (a
    # METADATA_BLOCK_PICTURE-sized payload). Decoding the tags must not
    # spread the whole comment into String.fromCharCode.
    with open(os.path.join(CORPUS, 'tags-large-comment.opus'), 'wb') as f:
        f.write(wrap_ogg([b'\x00'], 1, 312, 48000, comment_bytes=300000))

    print(f'wrote fixtures to {CORPUS}')


# --------------------------------------------------------------------------
# SILK corpus
# --------------------------------------------------------------------------

def opus_demo():
    """The instrumented oracle's demo binary — built on demand."""
    demo = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..',
                        '.corpus', 'opus-src', 'build', 'opus_demo')
    if not os.path.exists(demo):
        subprocess.run(
            ['python3', os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                     'ensure-opus-oracle.py')],
            check=True)
    return demo


OPUS_DEMO = opus_demo()


def make_speech(path, rate, seconds, stereo):
    """Synthetic 'speech': alternating voiced segments (a glottal pulse
    train through three formant resonators — the vowel /a/) and unvoiced
    segments (noise through a bandpass — /sh/). Deterministic."""
    import math
    import struct

    def resonator(f, bw, r):
        # A Klatt-style 2-pole resonator at rate r.
        rr = math.exp(-math.pi * bw / r)
        theta = 2 * math.pi * f / r
        b1 = 2 * rr * math.cos(theta)
        b2 = -(rr * rr)
        a = 1 - b1 - b2
        y1 = [0.0, 0.0]
        def filt(x):
            y = a * x + b1 * y1[0] + b2 * y1[1]
            y1[1] = y1[0]
            y1[0] = y
            return y
        return filt

    total = int(seconds * rate)
    out = [[0.0] * total, [0.0] * total]
    rng = 12345
    def rand():
        nonlocal rng
        rng = (1103515245 * rng + 12345) & 0x7fffffff
        return rng / 0x7fffffff - 0.5

    for ch in (0, 1):
        shift = 1.06 if ch == 1 else 1.0  # stereo: slightly different voice
        f1 = resonator(500 * shift, 80, rate)
        f2 = resonator(1500 * shift, 110, rate)
        f3 = resonator(2500 * shift, 170, rate)
        n1 = resonator(1200, 600, rate)
        period = rate / (115 * (1.02 if ch else 1.0))  # ~115 Hz
        t = 0.0
        voiced = True
        seg_t = 0.0
        seg_len = 0.32
        phase = period
        for i in range(total):
            t += 1 / rate
            seg_t += 1 / rate
            if seg_t >= seg_len:
                seg_t = 0.0
                voiced = not voiced
                seg_len = 0.32 if voiced else 0.22
                phase = period
            if voiced:
                phase += 1
                exc = 0.0
                if phase >= period * (1 + 0.04 * rand()):
                    phase = 0.0
                    exc = 1.0
                out[ch][i] = 0.9 * f1(exc) + 0.5 * f2(exc) + 0.25 * f3(exc)
            else:
                out[ch][i] = 0.5 * n1(rand())
    peak = max(1e-9, max(abs(v) for ch in out[: 2 if stereo else 1] for v in ch))
    scale = 0.55 / peak
    with open(path, 'wb') as f:
        for i in range(total):
            f.write(struct.pack('<h', int(max(-1, min(1, out[0][i] * scale)) * 32767)))
            if stereo:
                f.write(struct.pack('<h', int(max(-1, min(1, out[1][i] * scale)) * 32767)))


def opus_frame_duration(config):
    """The TOC config → frame duration in ms (RFC 6716 Table 2)."""
    if config <= 11:  # SILK NB/MB/WB
        return [10, 20, 40, 60][config % 4]
    if config <= 13:
        return [10, 20][config - 12]
    if config <= 15:
        return [10, 20][config - 14]
    return [2.5, 5, 10, 20][config % 4]


def wrap_ogg(packets, channels, preskip, rate, comment_bytes=0):
    """opus_demo's raw stream (4-byte len + 4-byte final range + packet)
    → Ogg Opus bytes. One page per packet keeps the granules trivial.
    `comment_bytes` adds one large OpusTags comment (the cover-art
    argument-spread regression fixture)."""
    import struct

    def packet_segments(payload):
        segs = []
        off = 0
        while off < len(payload):
            segs.append(payload[off:off + 255])
            off += 255
        if not segs or len(segs[-1]) == 255:
            segs.append(b'')
        return segs

    def page(segments, granule, header_type, pageno):
        body = b''.join(segments)
        lacing = bytes(255 if len(s) == 255 else len(s) for s in segments)
        # OggS(4) + version(1) + type(1) + granule(8) + serial(4) +
        # page(4) + crc(4) + segcount(1) + lacing. The CRC is computed
        # over the page with its field zeroed — so build the header
        # without it and splice it in.
        hdr = (b'OggS' + bytes([0, header_type]) +
               struct.pack('<qiiB', granule, 0x4F707573, pageno, len(lacing)) + lacing)
        zeroed = hdr[:22] + b'\0\0\0\0' + hdr[22:]
        crc = ogg_crc(zeroed + body)
        return hdr[:22] + struct.pack('<I', crc) + hdr[22:] + body

    def packet_pages(payload, granule, pageno):
        # One Ogg page holds at most 255 lacing values; a large comment
        # spans several pages, with the continuation flag on all but the
        # first.
        segs = packet_segments(payload)
        out = b''
        for i in range(0, len(segs), 255):
            chunk = segs[i:i + 255]
            out += page(chunk, granule, 0 if i == 0 else 1, pageno)
            pageno += 1
        return out, pageno

    def ogg_crc(data):
        table = []
        for i in range(256):
            r = i << 24
            for _ in range(8):
                r = ((r << 1) ^ (0x04C11DB7 if (r & 0x80000000) else 0)) & 0xFFFFFFFF
            table.append(r)
        crc = 0
        for b in data:
            crc = ((crc << 8) ^ table[((crc >> 24) ^ b) & 0xFF]) & 0xFFFFFFFF
        return crc

    head = b'OpusHead' + bytes([1, channels]) + struct.pack('<HIhB', preskip, rate, 0, 0)
    tags = b'OpusTags' + struct.pack('<I', 0)
    if comment_bytes:
        tags += struct.pack('<I', 1) + struct.pack('<I', comment_bytes) + b'A' * comment_bytes
    else:
        tags += struct.pack('<I', 0)
    out = page(packet_segments(head), 0, 2, 0)
    tags_pages, pageno = packet_pages(tags, 0, 1)
    out += tags_pages
    granule = preskip
    for p in packets:
        toc = p[0]
        code = toc & 3
        if code == 0:
            frames = 1
        elif code in (1, 2):
            frames = 2
        else:
            frames = p[1] + 1
        granule += int(frames * opus_frame_duration(toc >> 3) * 48)
        segs = []
        off = 0
        while off < len(p):
            segs.append(p[off:off + 255])
            off += 255
        if len(segs[-1]) == 255:
            segs.append(b'')
        out += page(segs, granule, 0, pageno)
        pageno += 1
    return out


def make_silk_corpus():
    import os
    import subprocess

    if not os.path.exists(OPUS_DEMO):
        print('opus_demo not found — skipping the SILK corpus')
        return
    raw_dir = os.path.join(CORPUS, 'silk-raw')
    os.makedirs(raw_dir, exist_ok=True)

    def run_speech(rate, stereo):
        path = os.path.join(raw_dir, f'speech-{rate}k-{2 if stereo else 1}ch.raw')
        if not os.path.exists(path):
            make_speech(path, rate, 4.0, stereo)
        return path

    hybrid_fixtures = [
        # (name, channels, framesize_ms, bandwidth, bitrate)
        ('hybrid-swb-mono-10', 1, 10, 'SWB', 40000),
        ('hybrid-swb-mono-20', 1, 20, 'SWB', 40000),
        ('hybrid-fb-mono-20', 1, 20, 'FB', 48000),
        ('hybrid-swb-stereo-20', 2, 20, 'SWB', 48000),
        ('hybrid-fb-stereo-20', 2, 20, 'FB', 56000),
    ]
    for name, ch, fs, bw, br in hybrid_fixtures:
        raw = run_speech(16000, ch == 2)
        bit = os.path.join(raw_dir, f'{name}.bit')
        env = dict(os.environ, LOOKAHEAD_DBG='1')
        r = subprocess.run(
            [OPUS_DEMO, '-e', 'restricted-hybrid', '48000', str(ch), str(br),
             '-bandwidth', bw, '-framesize', str(fs), raw, bit],
            capture_output=True, text=True, env=env, check=True)
        preskip = 0
        for line in r.stderr.splitlines():
            if line.startswith('LOOKAHEAD '):
                preskip = int(line.split()[1])
        data = open(bit, 'rb').read()
        packets = []
        pos = 0
        while pos < len(data):
            ln = int.from_bytes(data[pos:pos + 4], 'big')
            pos += 8
            packets.append(data[pos:pos + ln])
            pos += ln
        ogg = wrap_ogg(packets, ch, preskip, 48000)
        with open(os.path.join(CORPUS, f'{name}.opus'), 'wb') as f:
            f.write(ogg)
        dump = os.path.join(CORPUS, 'silk-dump.txt')
        if os.path.exists(dump):
            os.remove(dump)
        env = dict(os.environ, SILK_DBG='1', SILK_DUMP_FILE=dump)
        subprocess.run(
            [OPUS_DEMO, '-d', '48000', str(ch), bit, os.path.join(raw_dir, f'{name}-dec.raw')],
            capture_output=True, text=True, env=env, check=True)
        os.rename(dump, os.path.join(CORPUS, f'{name}-flags.txt'))

    fixtures = [
        # (name, rate, channels, framesize_ms, bitrate, extra args)
        ('silk-nb-mono-10', 8000, 1, 10, 16000, []),
        ('silk-nb-mono-20', 8000, 1, 20, 16000, []),
        ('silk-nb-mono-40', 8000, 1, 40, 16000, []),
        ('silk-nb-mono-60', 8000, 1, 60, 16000, []),
        ('silk-mb-mono-20', 12000, 1, 20, 20000, []),
        ('silk-wb-mono-20', 16000, 1, 20, 28000, []),
        ('silk-wb-mono-fec-20', 16000, 1, 20, 28000, ['-inbandfec', '-loss', '30']),
        ('silk-mb-stereo-20', 12000, 2, 20, 24000, []),
        ('silk-wb-stereo-20', 16000, 2, 20, 32000, []),
        ('silk-wb-stereo-60', 16000, 2, 60, 32000, []),
        # Mono packets inside a STEREO stream (the encoder's channel
        # coupling at low bitrates): the SILK decode outputs both
        # channels from one internal channel.
        ('silk-mono-in-stereo-20', 48000, 2, 20, 12000, ['-bandwidth', 'NB']),
    ]
    for name, rate, ch, fs, br, extra in fixtures:
        raw = run_speech(rate, ch == 2)
        bit = os.path.join(raw_dir, f'{name}.bit')
        env = dict(os.environ, LOOKAHEAD_DBG='1')
        r = subprocess.run(
            [OPUS_DEMO, '-e', 'restricted-silk', str(rate), str(ch), str(br),
             '-framesize', str(fs)] + extra + [raw, bit],
            capture_output=True, text=True, env=env, check=True)
        preskip = 0
        for line in r.stderr.splitlines():
            if line.startswith('LOOKAHEAD '):
                preskip = int(line.split()[1])
        # Parse the .bit stream → packets, wrap into Ogg.
        data = open(bit, 'rb').read()
        packets = []
        pos = 0
        while pos < len(data):
            ln = int.from_bytes(data[pos:pos + 4], 'big')
            pos += 8
            packets.append(data[pos:pos + ln])
            pos += ln
        ogg = wrap_ogg(packets, ch, preskip, rate)
        with open(os.path.join(CORPUS, f'{name}.opus'), 'wb') as f:
            f.write(ogg)
        # The flags oracle dump: decode the same stream with SILK_DBG.
        dump = os.path.join(CORPUS, 'silk-dump.txt')
        if os.path.exists(dump):
            os.remove(dump)
        env = dict(os.environ, SILK_DBG='1', SILK_DUMP_FILE=dump)
        subprocess.run(
            [OPUS_DEMO, '-d', str(rate), str(ch), bit, os.path.join(raw_dir, f'{name}-dec.raw')],
            capture_output=True, text=True, env=env, check=True)
        os.rename(dump, os.path.join(CORPUS, f'{name}-flags.txt'))
    print('wrote the SILK fixtures')


if __name__ == '__main__':
    main()
