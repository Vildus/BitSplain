#!/usr/bin/env bash
# Regenerate the zstd corpus at .corpus/zstd-corpus with the
# reference zstd CLI (the tests' oracle). Run after a reboot (/tmp is
# wiped):   bash scripts/make-zstd-corpus.sh
set -euo pipefail

d="$(cd "$(dirname "$0")/.." && pwd)/.corpus/zstd-corpus"
mkdir -p "$d"
cd "$d"

# Deterministic originals.
python3 - <<'EOF'
import random
random.seed(42)
with open('text.txt', 'w') as f:
    for i in range(300):
        f.write(f'The lazy ocean softly sleeps, line {i} of the repeated text sample. ' * 3 + '\n')
with open('big-text.txt', 'w') as f:
    for i in range(5000):
        f.write(f'compression compresses compressed compressing {i % 97} ' * 4 + '\n')
with open('random.bin', 'wb') as f:
    f.write(bytes(random.randrange(256) for _ in range(65536)))
with open('rle.bin', 'wb') as f:
    f.write(b'A' * 30000 + b'B' + b'A' * 5000)
open('empty.txt', 'wb').close()
open('tiny.txt', 'wb').write(b'z')
EOF

# Compressed variants (lowercase .lN naming matches the test fixtures).
for level in 0 1 3 9 19; do
  for f in text.txt random.bin rle.bin big-text.txt empty.txt tiny.txt; do
    base="${f%.*}"
    zstd -q -f -"$level" -o "${base}.l${level}.zst" "$f"
  done
done
for f in text.txt big-text.txt; do
  base="${f%.*}"
  zstd -q -f --ultra -22 -o "${base}.l22.zst" "$f"
  zstd -q -f --long=27 -o "${base}.long.zst" "$f"
  zstd -q -f --no-check -o "${base}.nocheck.zst" "$f"
done

# Concatenated frames.
cat text.l1.zst random.l1.zst > multi.zst

# A frame followed by a skippable frame.
python3 - <<'EOF'
import struct
frame = open('text.l1.zst', 'rb').read()
payload = b'SKIP ME!'
skip = (0x184D2A50).to_bytes(4, 'little') + len(payload).to_bytes(4, 'little') + payload
open('withskip.zst', 'wb').write(frame + skip)
EOF

ls "$d"/*.zst | wc -l
