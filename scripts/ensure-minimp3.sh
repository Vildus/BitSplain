#!/bin/sh
# Build the minimp3 reference decoder under .corpus/minimp3/ — the
# independent oracle for the fixtures ffmpeg cannot produce a
# reference for: free-format streams (rejected by ffmpeg's demuxer)
# and CRC-protected frames (ffmpeg's mp3float decoder reads the side
# info without skipping the 2 CRC bytes and produces garbage).
#
# The revision is pinned so corpus references are byte-stable; the
# build fails loudly when curl or gcc is missing. Idempotent: an
# existing binary is reused.
set -e

rev=2e3763c6d6b6
dir="$(cd "$(dirname "$0")/.." && pwd)/.corpus/minimp3"

if [ -x "$dir/mp3dec" ]; then
  echo "$dir/mp3dec"
  exit 0
fi

mkdir -p "$dir"
curl -fsSL "https://raw.githubusercontent.com/lieff/minimp3/$rev/minimp3.h" -o "$dir/minimp3.h"

cat > "$dir/mp3dec.c" <<'EOF'
/* A small CLI: decode an mp3 to raw s16le — the independent oracle.
 * (Built by scripts/ensure-minimp3.sh; the .c lives here in .corpus
 * so the pinned minimp3.h and the driver stay together.) */
#define MINIMP3_IMPLEMENTATION
#include "minimp3.h"
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
    if (argc < 2) { fprintf(stderr, "usage: %s in.mp3 [out.raw]\n", argv[0]); return 1; }
    FILE *f = fopen(argv[1], "rb");
    if (!f) { perror("open"); return 1; }
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    fseek(f, 0, SEEK_SET);
    unsigned char *buf = malloc(sz);
    if (fread(buf, 1, sz, f) != (size_t)sz) { perror("read"); return 1; }
    fclose(f);
    FILE *out = argc > 2 ? fopen(argv[2], "wb") : stdout;
    if (!out) { perror("out"); return 1; }

    static mp3dec_t dec;
    mp3dec_init(&dec);
    long pos = 0;
    int frames = 0;
    long total = 0;
    while (pos < sz) {
        short pcm[MINIMP3_MAX_SAMPLES_PER_FRAME];
        mp3dec_frame_info_t info;
        int samples = mp3dec_decode_frame(&dec, buf + pos, sz - pos, pcm, &info);
        if (info.frame_bytes == 0) break;
        pos += info.frame_bytes;
        frames++;
        if (samples > 0 && info.channels > 0) {
            fwrite(pcm, sizeof(short), samples * info.channels, out);
            total += samples * info.channels;
        }
    }
    fprintf(stderr, "frames=%d samples=%ld\n", frames, total);
    if (out != stdout) fclose(out);
    return 0;
}
EOF

gcc -O2 -o "$dir/mp3dec" "$dir/mp3dec.c" -lm
echo "$dir/mp3dec"
